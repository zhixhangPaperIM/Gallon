import path from "node:path";
import type {
  InvocationContext,
  PluginResult,
  TaskRecord,
  TaskStatus,
} from "../types.js";
import { ApprovalService } from "../approval/service.js";
import { EventBus } from "../events/bus.js";
import { CodexCliModelProvider, codexCliPath, listCodexCliModels, listMagpieModels, validateCodexModel,
  OpenAICompatibleProvider, type ModelProvider } from "../model/provider.js";
import { PluginRegistry } from "../plugins/registry.js";
import {
  actionNeedsApproval,
  previewForInvocation,
  registerBuiltinRunners,
  riskForInvocation,
} from "../execution/builtins.js";
import { httpAgentRunner, processAgentRunner } from "../agents/runtime.js";
import { HttpAgentAdapter, ProcessAgentAdapter } from "../agents/adapters.js";
import { StateStore } from "../state/store.js";
import { id, sha256, redact } from "../util.js";
import type { AgentResult, ConversationModelSelection, PersonalAgentConfig } from "../types.js";
import { SkillLoader } from "../skills/loader.js";
import { CollaborationService } from "../collaboration/service.js";

export interface CreateTaskInput {
  instruction: string;
  pluginId?: string;
  action?: string;
  input?: unknown;
}

const GALLON_CONVERSATION_SYSTEM = [
  "You are Gallon, the user's AI conversation model and local Agent coordinator.",
  "Answer ordinary questions directly. When the user asks to delegate work, use Gallon tools to inspect connected Agents, create a worker-only or worker/reviewer workflow, start it, and inspect its status if needed.",
  "Use only connected Agent IDs returned by gallon_list_agents. Never invent an Agent, workflow ID, execution result, or approval.",
  "Starting a workflow with an external Agent may return waiting_approval. A local inbox Agent may return waiting_agent. State the exact workflow ID and next status in your reply.",
  "Only report work, review, and completion facts returned by Gallon's workflow tools. Summarize verified results clearly for the user.",
].join(" ");

const GALLON_CONVERSATION_TOOLS = [
  {
    type: "function",
    function: {
      name: "gallon_list_agents",
      description: "List connected Gallon Agents that can receive work.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "gallon_create_workflow",
      description: "Create a local Agent workflow. A worker-only workflow is valid; reviewers are optional.",
      parameters: {
        type: "object",
        required: ["instruction", "stages"],
        properties: {
          instruction: { type: "string", minLength: 1, maxLength: 30_000 },
          stages: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: {
              type: "object",
              required: ["agentId", "role"],
              properties: {
                agentId: { type: "string" },
                role: { type: "string", enum: ["worker", "reviewer"] },
                instruction: { type: "string", maxLength: 30_000 },
                input: {},
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gallon_start_workflow",
      description: "Start an existing Gallon workflow; remote Agent workflows still stop for Gallon approval.",
      parameters: {
        type: "object",
        required: ["workflowId"],
        properties: {
          workflowId: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gallon_get_workflow",
      description: "Read current stage, Agent result, approval, and status for a Gallon workflow.",
      parameters: {
        type: "object",
        required: ["workflowId"],
        properties: { workflowId: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
];

export class Orchestrator {
  readonly registry: PluginRegistry;
  readonly approvals: ApprovalService;
  readonly events: EventBus;
  readonly collaboration: CollaborationService;
  private readonly controllers = new Map<string, AbortController>();
  private dispatchTimer?: NodeJS.Timeout;
  private dispatchStopped = false;

  constructor(
    private readonly config: PersonalAgentConfig,
    private readonly state: StateStore,
  ) {
    this.registry = new PluginRegistry(config.pluginPaths, state);
    this.approvals = new ApprovalService(state);
    this.events = new EventBus();
    this.collaboration = new CollaborationService(state);
    registerBuiltinRunners(this.registry, state);
    this.registry.registerRunner("builtin.http-agent", httpAgentRunner);
    this.registry.registerRunner("builtin.process-agent", processAgentRunner);
    this.registry.registerRunner("builtin.collaboration", async (input) =>
      this.runCollaborationPlugin(input));
  }

  private async runCollaborationPlugin(input: unknown): Promise<PluginResult> {
    const value = input && typeof input === "object"
      ? input as Record<string, unknown>
      : {};
    const action = String(value.action ?? "");
    try {
      if (action === "collaboration.agent.register") {
        return { ok: true, data: await this.collaboration.registerAgent({
          id: String(value.id ?? ""),
          name: String(value.name ?? ""),
          model: value.model,
          endpoint: typeof value.endpoint === "string" ? value.endpoint : undefined,
          protocol: value.protocol === "http" || value.protocol === "process" || value.protocol === "local" || value.protocol === "codex"
            ? value.protocol
            : "local",
          capabilities: Array.isArray(value.capabilities)
            ? value.capabilities.map(String)
            : undefined,
          metadata: value.metadata && typeof value.metadata === "object"
            ? value.metadata as Record<string, unknown>
            : undefined,
        }) };
      }
      if (action === "collaboration.agent.list") {
        return { ok: true, data: this.collaboration.listAgents() };
      }
      if (action === "collaboration.workflow.create") {
        return { ok: true, data: await this.collaboration.createWorkflow({
          instruction: String(value.instruction ?? ""),
          stages: Array.isArray(value.stages)
            ? value.stages.map((stage) => {
              const item = stage as Record<string, unknown>;
              return {
                agentId: String(item.agentId ?? ""),
                role: item.role === "worker" || item.role === "reviewer" || item.role === "custom"
                  ? item.role
                  : undefined,
                instruction: typeof item.instruction === "string" ? item.instruction : undefined,
                input: item.input,
              };
            })
            : [],
          metadata: value.metadata && typeof value.metadata === "object"
            ? value.metadata as Record<string, unknown>
            : undefined,
        }) };
      }
      if (action === "collaboration.workflow.list") {
        return { ok: true, data: this.collaboration.listWorkflows() };
      }
      if (action === "collaboration.workflow.inspect") {
        return {
          ok: true,
          data: this.collaboration.getWorkflow(String(value.workflowId ?? "")) ?? null,
        };
      }
      if (action === "collaboration.message.send") {
        return { ok: true, data: await this.collaboration.sendMessage(
          String(value.workflowId ?? ""),
          {
            fromAgentId: String(value.fromAgentId ?? ""),
            toAgentId: typeof value.toAgentId === "string" ? value.toAgentId : undefined,
            type: value.type === "handoff" || value.type === "review" ? value.type : "message",
            data: value.data,
          },
        ) };
      }
      if (action === "collaboration.stage.submit") {
        return { ok: true, data: await this.collaboration.submitStage(
          String(value.workflowId ?? ""),
          String(value.stageId ?? ""),
          value.result,
          typeof value.agentId === "string" ? value.agentId : undefined,
          typeof value.revision === "number" ? value.revision : undefined,
        ) };
      }
      if (action === "collaboration.stage.approve") {
        return { ok: true, data: await this.collaboration.approveStage(
          String(value.workflowId ?? ""),
          String(value.stageId ?? ""),
          value.review,
          typeof value.agentId === "string" ? value.agentId : undefined,
          typeof value.revision === "number" ? value.revision : undefined,
        ) };
      }
      if (action === "collaboration.stage.reject") {
        return { ok: true, data: await this.collaboration.rejectStage(
          String(value.workflowId ?? ""),
          String(value.stageId ?? ""),
          value.review,
          typeof value.agentId === "string" ? value.agentId : undefined,
          typeof value.revision === "number" ? value.revision : undefined,
        ) };
      }
      return { ok: false, error: `Unknown collaboration action: ${action}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async startCollaboration(workflowId: string, approvalId?: string, task?: {form:boolean}) {
    const workflow = this.collaboration.prepare(workflowId, this.config.workspace, approvalId, task);
    if (workflow.dispatch === "queued") {
      this.resumeQueuedCollaborations();
      return this.collaboration.getWorkflow(workflowId)!;
    }
    return workflow;
  }

  startScheduler() {
    this.dispatchStopped = false;
    this.collaboration.recover(this.config.workspace);
    this.resumeQueuedCollaborations();
    this.dispatchTimer ??= setInterval(() => {
      try {
        const jobs = this.collaboration.listWorkflows();
        if (jobs.some(w => w.dispatchId && (!w.lease || Date.parse(w.lease.expiresAt) <= Date.now()))) {
          this.collaboration.recover(this.config.workspace);
        }
        if (jobs.some(w => w.dispatch === "queued")) this.resumeQueuedCollaborations();
      } catch (error) { console.error("Scheduler reconciliation failed", error); }
    }, 3000).unref();
  }

  stopScheduler() {
    this.dispatchStopped = true;
    clearInterval(this.dispatchTimer);
    this.dispatchTimer = undefined;
  }

  resumeQueuedCollaborations() {
    while (!this.dispatchStopped) {
      const job = this.collaboration.claim(undefined,this.config.workspace);
      if (!job) return;
      this.pump(job);
    }
  }

  conversationModel(): ConversationModelSelection {
    const saved = this.state.getConversationModel();
    if (saved) return saved;
    return this.isOpenAICompatibleConfigured()
      ? { provider: "openai-compatible", model: this.config.modelName }
      : { provider: "codex-cli" };
  }

  async conversationModelOptions(): Promise<Record<string, unknown>> {
    const [codex, magpie] = await Promise.all([
      listCodexCliModels(codexCliPath()),
      listMagpieModels(this.config.magpieBaseUrl, this.config.magpieApiKey),
    ]);
    return {
      selected: this.conversationModel(),
      options: [
        { provider: "codex-cli", model: "", supplier: "Codex++", label: "默认模型", available: codex.available },
        ...codex.models.map(model => ({
          provider: "codex-cli", model: model.id, supplier: "Codex++", label: model.name, available: codex.available,
        })),
        ...magpie.models.map(model => ({
          provider: "magpie", model: model.id, supplier: model.supplier, label: model.name, available: magpie.available,
        })),
        ...(this.isOpenAICompatibleConfigured()
          ? [{ provider: "openai-compatible", model: this.config.modelName ?? "", supplier: "OpenAI 兼容",
            label: this.config.modelName ?? "", available: true }]
          : []),
      ],
      available: {
        codexCli: codex.available, magpie: magpie.available, openAICompatible: this.isOpenAICompatibleConfigured(),
      },
    };
  }

  async setConversationModel(value: unknown): Promise<ConversationModelSelection> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A conversation model selection is required");
    const candidate = value as Record<string, unknown>;
    if (candidate.provider === "openai-compatible") {
      if (!this.isOpenAICompatibleConfigured()) throw new Error("OpenAI-compatible model is not configured");
      const selection = { provider: "openai-compatible" as const, model: this.config.modelName };
      await this.state.setConversationModel(selection);
      return selection;
    }
    if (candidate.provider === "magpie") {
      if (candidate.model !== undefined && typeof candidate.model !== "string") throw new Error("Invalid Magpie model");
      const model = typeof candidate.model === "string" ? candidate.model.trim() : "";
      const catalog = await listMagpieModels(this.config.magpieBaseUrl, this.config.magpieApiKey);
      if (!catalog.available || !catalog.models.some(item => item.id === model)) {
        throw new Error("Select a model from the connected Magpie catalog");
      }
      const selection = { provider: "magpie" as const, model };
      await this.state.setConversationModel(selection);
      return selection;
    }
    if (candidate.provider !== "codex-cli") throw new Error("Unknown conversation model provider");
    const model = await validateCodexModel(candidate.model === undefined ? "" : candidate.model);
    const selection = { provider: "codex-cli" as const, ...(model ? { model } : {}) };
    await this.state.setConversationModel(selection);
    return selection;
  }

  private isOpenAICompatibleConfigured() {
    return Boolean(this.config.modelBaseUrl && this.config.modelName && this.config.modelApiKey);
  }

  private codexModel() {
    const selection = this.conversationModel();
    return selection.provider === "codex-cli" ? selection.model : undefined;
  }

  private conversationProvider(): ModelProvider {
    const selection = this.conversationModel();
    if (selection.provider === "codex-cli") {
      return new CodexCliModelProvider(this.config.workspace, this.config.modelTimeoutMs, selection.model);
    }
    if (selection.provider === "magpie") {
      return new OpenAICompatibleProvider(this.config, {
        id: "magpie", baseUrl: this.config.magpieBaseUrl, apiKey: this.config.magpieApiKey,
        model: selection.model, apiKeyOptional: true,
      });
    }
    return new OpenAICompatibleProvider(this.config);
  }

  private async runMagpieConversation(taskId: string, instruction: string, signal: AbortSignal): Promise<AgentResult> {
    const provider = this.conversationProvider();
    const messages: Array<Record<string, unknown>> = [];
    const workflowIds = new Set<string>();
    for (let turn = 0; turn < 8; turn++) {
      const result = await provider.chat({
        taskId,
        instruction,
        tools: GALLON_CONVERSATION_TOOLS,
        context: {
          workspace: this.config.workspace,
          systemPrompt: GALLON_CONVERSATION_SYSTEM,
          messages,
        },
      }, signal);
      if (result.status !== "completed") return result;
      const toolCalls = result.toolCalls;
      if (!toolCalls?.length) {
        const value = result.result as { text?: unknown } | undefined;
        return {
          status: "completed",
          result: {
            text: typeof value?.text === "string" ? value.text : JSON.stringify(value),
            ...(workflowIds.size ? { workflowIds: [...workflowIds] } : {}),
          },
        };
      }
      if (!Array.isArray(toolCalls) || toolCalls.length > 8) {
        return { status: "failed", error: "Magpie returned an invalid Gallon tool call list" };
      }
      const raw = result.result as { raw?: { choices?: Array<{ message?: Record<string, unknown> }> } } | undefined;
      const assistant = raw?.raw?.choices?.[0]?.message;
      messages.push(assistant && typeof assistant === "object"
        ? assistant
        : { role: "assistant", content: null, tool_calls: toolCalls });
      for (const rawCall of toolCalls) {
        if (!rawCall || typeof rawCall !== "object") {
          return { status: "failed", error: "Magpie returned an invalid Gallon tool call" };
        }
        const call = rawCall as Record<string, unknown>;
        const id = typeof call.id === "string" ? call.id : "";
        const fn = call.function && typeof call.function === "object"
          ? call.function as Record<string, unknown> : {};
        const name = typeof fn.name === "string" ? fn.name : "";
        const rawArguments = fn.arguments;
        let args: Record<string, unknown>;
        try {
          args = typeof rawArguments === "string" ? JSON.parse(rawArguments) as Record<string, unknown>
            : rawArguments as Record<string, unknown>;
        } catch {
          return { status: "failed", error: `Magpie returned invalid arguments for ${name || "Gallon tool"}` };
        }
        if (!id || id.length > 200 || !args || typeof args !== "object" || Array.isArray(args)) {
          return { status: "failed", error: "Magpie returned an invalid Gallon tool call" };
        }
        let output: unknown;
        try {
          output = await this.runGallonConversationTool(name, args, workflowIds);
        } catch (error) {
          output = { error: error instanceof Error ? error.message : String(error) };
        }
        const content = JSON.stringify(output);
        if (Buffer.byteLength(content) > 128_000) {
          return { status: "failed", error: "Gallon tool result exceeded the Magpie conversation limit" };
        }
        messages.push({ role: "tool", tool_call_id: id, content });
      }
    }
    return { status: "failed", error: "Gallon conversation exceeded its eight-step Agent tool limit" };
  }

  private async runGallonConversationTool(
    name: string,
    args: Record<string, unknown>,
    workflowIds: Set<string>,
  ): Promise<unknown> {
    if (name === "gallon_list_agents") {
      return this.collaboration.listAgents().map(({ id, name, protocol, status, capabilities, model }) => ({
        id, name, protocol, status, capabilities, model,
      }));
    }
    if (name === "gallon_create_workflow") {
      if (typeof args.instruction !== "string" || !args.instruction.trim() || args.instruction.length > 30_000) {
        throw new Error("A valid workflow instruction is required");
      }
      if (!Array.isArray(args.stages) || args.stages.length < 1 || args.stages.length > 8) {
        throw new Error("A workflow must have between one and eight stages");
      }
      const stages = args.stages.map((stage, index) => {
        if (!stage || typeof stage !== "object" || Array.isArray(stage)) throw new Error("Invalid workflow stage");
        const value = stage as Record<string, unknown>;
        if (typeof value.agentId !== "string" || (value.role !== "worker" && value.role !== "reviewer")) {
          throw new Error("Every stage must use a connected Agent and a worker or reviewer role");
        }
        if (value.instruction !== undefined && typeof value.instruction !== "string") {
          throw new Error("Invalid stage instruction");
        }
        return {
          agentId: value.agentId,
          role: value.role as "worker" | "reviewer",
          ...(typeof value.instruction === "string" ? { instruction: value.instruction } : {}),
          ...(Object.hasOwn(value, "input") ? { input: value.input } : {}),
        };
      });
      const workflow = await this.collaboration.createWorkflow({ instruction: args.instruction, stages });
      workflowIds.add(workflow.id);
      return { workflowId: workflow.id, status: workflow.status, stages: workflow.stages.map(({ id, agentId, role, status }) => ({ id, agentId, role, status })) };
    }
    if (name === "gallon_start_workflow") {
      if (typeof args.workflowId !== "string" || !args.workflowId) throw new Error("A workflowId is required");
      if (args.approvalId !== undefined) throw new Error("Approval must be granted by the user in Gallon");
      const workflow = await this.startCollaboration(args.workflowId);
      workflowIds.add(workflow.id);
      return { workflowId: workflow.id, status: workflow.status, dispatch: workflow.dispatch,
        currentStageId: workflow.currentStageId, approvalId: workflow.approvalId };
    }
    if (name === "gallon_get_workflow") {
      if (typeof args.workflowId !== "string" || !args.workflowId) throw new Error("A workflowId is required");
      const workflow = this.collaboration.getWorkflow(args.workflowId);
      if (!workflow) throw new Error("Unknown collaboration workflow");
      workflowIds.add(workflow.id);
      return { ...workflow, events: this.collaboration.getEvents(workflow.id) };
    }
    throw new Error(`Unknown Gallon conversation tool: ${name}`);
  }

  private get provider(): ModelProvider {
    return this.conversationProvider();
  }

  cancelCollaboration(key: string, taskId?:string, approvalId?:string) {
    const workflow = this.collaboration.cancel(key,taskId,approvalId);
    this.controllers.get(key)?.abort();
    this.resumeQueuedCollaborations();
    return workflow;
  }

  private pump(job: NonNullable<ReturnType<CollaborationService["claim"]>>) {
    const {workflow,stage,agent,dispatchId,leaseSeconds} = job;
    const key = workflow.id;
    const controller = new AbortController();
    this.controllers.set(key,controller);
    const heartbeat = setInterval(() => {
      try {
        if (!this.collaboration.renew(key,dispatchId,leaseSeconds)) controller.abort();
      } catch { controller.abort(); }
    }, Math.floor(leaseSeconds * 1000 / 3)).unref();
    let uncertain = true;
    const run = async () => {
      const adapter = agent.protocol === "codex"
        ? undefined
        : agent.protocol === "process"
          ? new ProcessAgentAdapter(agent.id,agent.endpoint!,agent.metadata?.args as string[] ?? [],this.config.workspace,this.config.modelTimeoutMs)
          : new HttpAgentAdapter(agent.id,agent.endpoint!,this.config.modelTimeoutMs);
      const messages = this.collaboration.getMessages(key).filter(m => m.type === "message" && (!m.toAgentId || m.toAgentId === agent.id));
      const invocation = { taskId:dispatchId, instruction:stage.instruction, capabilities:agent.capabilities,
        context:{ workflowId:key, workflowInstruction:workflow.instruction, stageId:stage.id, role:stage.role,
          agentId:agent.id, attempt:stage.attempt, input:stage.input, handoff:stage.handoff, messages, leaseEpoch:workflow.leaseEpoch,
          ...(stage.model ? { model: stage.model } : {}),
          ...(stage.role === "reviewer" ? { expectedResult:{decision:"approved | rejected",review:"string"} } : {}) },
        timeoutMs:this.config.modelTimeoutMs };
      const result = agent.protocol === "codex"
        ? await new CodexCliModelProvider(this.config.workspace, this.config.modelTimeoutMs, stage.model ?? this.codexModel())
          .chat({ ...invocation, context: { ...invocation.context, gallonMode: "agent",
            sandbox: stage.role === "reviewer" || agent.metadata?.sandbox !== "workspace-write"
              ? "read-only" : "workspace-write" } }, controller.signal)
        : await adapter!.invoke(invocation,controller.signal);
      if (this.collaboration.getWorkflow(key)?.dispatchId !== dispatchId) return;
      uncertain = controller.signal.aborted || workflow.lease?.access === "write";
      if (controller.signal.aborted) throw new Error("执行租约已失效，请核对原任务。");
      await this.collaboration.heartbeat(agent.id,result.status === "completed");
      for (const item of (result.events ?? []).slice(0,100)) {
        await this.collaboration.recordEvent(key,"agent.event",{stageId:stage.id,agentId:agent.id,event:item},dispatchId);
      }
      if (result.status !== "completed") throw new Error(result.error || `Agent ${result.status}`);
      let value = result.result, action: "approve"|"reject"|"submit" = "submit";
      if (stage.role === "reviewer") {
        let review = result.result as Record<string,unknown> | null;
        if (agent.protocol === "codex" && typeof review?.text === "string") {
          try {
            review = JSON.parse(review.text) as Record<string,unknown>;
          } catch {
            throw new Error("Codex reviewer must return a JSON decision");
          }
        }
        if (review?.decision === "approved") action = "approve";
        else if (review?.decision === "rejected") action = "reject";
        else throw new Error("Reviewer must return decision: approved or rejected");
        if (review.artifactId != null && review.artifactId !== stage.handoff?.artifact?.id) throw new Error("Stale review artifact");
        value = review.findings || review.requiredChanges || review.evidence ? review : review.review ?? review;
      }
      this.collaboration.transition(key,stage.id,action,value,agent.id,dispatchId,undefined,undefined,stage.handoff?.artifact?.id);
    };
    void run().catch(async error => {
      if (this.collaboration.getWorkflow(key)?.dispatchId === dispatchId) {
        await this.collaboration.failStage(key,stage.id,String(error),dispatchId,uncertain);
      }
    }).catch(() => console.error("Could not persist workflow failure",key)).finally(() => {
      clearInterval(heartbeat);
      if (this.controllers.get(key) === controller) this.controllers.delete(key);
      try { this.resumeQueuedCollaborations(); }
      catch (error) { console.error("Could not resume queued workflows",error); }
    });
  }

  async initialize(): Promise<void> {
    await this.state.load();
    await this.registry.discover();
    await this.refreshSkills();
  }

  private async refreshSkills(): Promise<void> {
    const skills = await new SkillLoader(
      this.config.skillRoot,
      this.config.skillAllowlist,
    ).discover();
    for (const skill of skills) this.registry.registerDescriptor(skill);
  }

  private async emit(taskId: string, type: string, data?: unknown): Promise<void> {
    const event = {
      id: id("event"),
      taskId,
      type,
      data: redact(data),
      createdAt: new Date().toISOString(),
    };
    await this.state.appendEvent(event);
    this.events.emit(event);
  }

  private async saveStatus(task: TaskRecord, status: TaskStatus, patch: Partial<TaskRecord> = {}): Promise<void> {
    if (this.state.getTask(task.id)?.status === "cancelled") return;
    task.status = status;
    task.updatedAt = new Date().toISOString();
    Object.assign(task, patch);
    await this.state.saveTask(task);
    await this.emit(task.id, "task.status", { status, ...patch });
  }

  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    if (!input.instruction?.trim()) throw new Error("instruction is required");
    const now = new Date().toISOString();
    const task: TaskRecord = {
      id: id("task"),
      instruction: input.instruction,
      pluginId: input.pluginId,
      action: input.action,
      input: input.input,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    await this.state.saveTask(task);
    await this.emit(task.id, "task.created", {
      instruction: task.instruction,
      pluginId: task.pluginId,
      action: task.action,
    });
    return task;
  }

  async runTask(taskId: string, approvedApprovalId?: string): Promise<TaskRecord> {
    const task = this.state.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    if (task.status !== "pending" && !(task.status === "waiting_approval" && approvedApprovalId)) return task;
    if (this.controllers.has(taskId)) throw new Error("Task is already running");
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    await this.saveStatus(task, "running");
    try {
      if (task.pluginId && task.action) {
        const result = await this.runPluginTask(task, controller.signal, approvedApprovalId);
        if (result.approval) {
          await this.saveStatus(task, "waiting_approval", { approvalId: result.approval.id });
        } else if (result.ok) {
          await this.saveStatus(task, "completed", { result: result.data });
        } else {
          await this.saveStatus(task, "failed", { error: result.error ?? "Plugin failed" });
        }
      } else {
        const selected = this.conversationModel();
        const result = selected.provider === "magpie"
          ? await this.runMagpieConversation(taskId, task.instruction, controller.signal)
          : await this.provider.chat({
            taskId,
            instruction: task.instruction,
            context: { workspace: this.config.workspace },
          }, controller.signal);
        if (result.status === "completed") {
          await this.saveStatus(task, "completed", { result: result.result });
        } else if (result.status === "cancelled") {
          await this.saveStatus(task, "cancelled", { error: result.error });
        } else {
          await this.saveStatus(task, "failed", { error: result.error ?? "Model failed" });
        }
      }
    } catch (error) {
      await this.saveStatus(task, "failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.controllers.delete(taskId);
    }
    return this.state.getTask(taskId) ?? task;
  }

  private async runPluginTask(
    task: TaskRecord,
    signal: AbortSignal,
    approvedApprovalId?: string,
  ): Promise<PluginResult> {
    const pluginId = task.pluginId!;
    const action = task.action!;
    const input = task.input;
    const knownConditionalPolicy = [
      "builtin.files",
      "builtin.http",
      "builtin.git",
      "builtin.browser",
      "builtin.speech",
      "builtin.media",
    ].includes(pluginId);
    const needsApproval = knownConditionalPolicy
      ? actionNeedsApproval(pluginId, action, input)
      : this.registry.approvalMode(pluginId, action) === "required";
    if (needsApproval) {
      const existing = approvedApprovalId
        ? this.approvals.get(approvedApprovalId)
        : this.approvals.getForTask(task.id);
      if (!existing || existing.status !== "approved") {
        const preview = previewForInvocation(pluginId, action, input, this.config.workspace);
        const approval = existing ?? await this.approvals.request(
          task.id,
          pluginId,
          action,
          redact(preview),
          riskForInvocation(pluginId, action),
          { cwd: this.config.workspace, input },
        );
        await this.emit(task.id, "approval.required", approval);
        return { ok: false, approval };
      }
      const expectedHash = sha256({ taskId: task.id, pluginId, action, binding:{cwd:this.config.workspace,input} });
      if (existing.taskId !== task.id || existing.id !== task.approvalId || existing.parameterHash !== expectedHash || Date.parse(existing.expiresAt) <= Date.now()) {
        return { ok: false, error: "Approval parameters no longer match the task" };
      }
    }
    const context: InvocationContext = {
      taskId: task.id,
      cwd: this.config.workspace,
      approvalId: approvedApprovalId,
      signal,
      emit: async (event, data) => this.emit(task.id, event, data),
    };
    await this.emit(task.id, "plugin.invoke", { pluginId, action });
    const runtimeInput = input && typeof input === "object"
      ? { ...(input as Record<string, unknown>), action }
      : { action, value: input };
    return this.registry.invoke(pluginId, runtimeInput, context);
  }

  async approveTask(taskId: string): Promise<TaskRecord> {
    const task = this.state.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    if (task.status !== "waiting_approval") throw new Error("Task is not waiting for approval");
    const approval = task.approvalId
      ? this.approvals.get(task.approvalId)
      : this.approvals.getForTask(taskId);
    if (!approval) throw new Error(`No pending approval for task: ${taskId}`);
    const approved = await this.approvals.approve(approval.id);
    if (approved.status !== "approved") {
      await this.saveStatus(task, "failed", { error: `Approval is ${approved.status}` });
      return task;
    }
    await this.emit(taskId, "approval.approved", approved);
    return this.runTask(taskId, approval.id);
  }

  async rejectTask(taskId: string): Promise<TaskRecord> {
    const task = this.state.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    if (task.status !== "waiting_approval") throw new Error("Task is not waiting for approval");
    const approval = task.approvalId
      ? this.approvals.get(task.approvalId)
      : this.approvals.getForTask(taskId);
    if (!approval) throw new Error(`No pending approval for task: ${taskId}`);
    await this.approvals.reject(approval.id);
    await this.emit(taskId, "approval.rejected", approval);
    return this.saveAndReturn(task, "failed", { error: "Task rejected by user" });
  }

  private async saveAndReturn(
    task: TaskRecord,
    status: TaskStatus,
    patch: Partial<TaskRecord>,
  ): Promise<TaskRecord> {
    await this.saveStatus(task, status, patch);
    return this.state.getTask(task.id) ?? task;
  }

  async cancelTask(taskId: string): Promise<TaskRecord> {
    const task = this.state.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    if (!["pending","running","waiting_approval"].includes(task.status)) throw new Error("Task already closed");
    this.controllers.get(taskId)?.abort();
    if (task.approvalId && this.approvals.get(task.approvalId)?.status === "pending") await this.approvals.reject(task.approvalId);
    return this.saveAndReturn(task, "cancelled", { error: "Cancelled by user" });
  }

  getTask(id: string): TaskRecord | undefined {
    return this.state.getTask(id);
  }

  getTasks(): TaskRecord[] {
    return this.state.getTasks();
  }

  getEvents(taskId: string) {
    return this.state.getEvents(taskId);
  }

  async doctor(): Promise<Record<string, unknown>> {

    const allPlugins = this.registry.list();
    const selected = this.conversationModel();
    const codexCli = selected.provider === "codex-cli" ? await listCodexCliModels(codexCliPath()) : undefined;
    const magpie = selected.provider === "magpie"
      ? await listMagpieModels(this.config.magpieBaseUrl, this.config.magpieApiKey) : undefined;
    return {
      ok: true,
      runtime: { node: process.version, platform: process.platform, cwd: this.config.workspace },
      server: { host: this.config.host, port: this.config.port },
      model: {
        provider: selected.provider,
        configured: selected.provider === "codex-cli" ? codexCli?.available === true
          : selected.provider === "magpie" ? magpie?.available === true : this.isOpenAICompatibleConfigured(),
        baseUrl: selected.provider === "openai-compatible" ? this.config.modelBaseUrl ?? null
          : selected.provider === "magpie" ? this.config.magpieBaseUrl ?? null : "Codex++ local CLI",
        model: selected.model ?? (selected.provider === "openai-compatible" ? this.config.modelName ?? null : "Codex++ default"),
        available: selected.provider === "codex-cli" ? codexCli?.available === true
          : selected.provider === "magpie" ? magpie?.available === true : this.isOpenAICompatibleConfigured(),
        apiKey: this.config.modelApiKey ? "available" : "missing",
      },
      plugins: {
        count: allPlugins.length,
        enabled: allPlugins.filter((plugin) => plugin.enabled).length,
        ids: allPlugins.map((plugin) => plugin.id),
      },
      skills: { allowed: this.config.skillAllowlist, loaded: allPlugins.filter(p => p.kind === "skill").map(p => p.displayName),
        missing: this.config.skillAllowlist.filter(name => !allPlugins.some(p => p.kind === "skill" && p.displayName === name)) },
      collaboration: { agents: this.collaboration.listAgents().length, active: this.collaboration.listWorkflows().filter(w => w.status === "active").length },
      persistence: { path: path.join(this.config.homeDir, "state.json") },
    };
  }
}
