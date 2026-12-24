#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHome, loadConfig } from "../config.js";
import { SkillLoader } from "../skills/loader.js";
import { Orchestrator } from "../core/orchestrator.js";
import { StateStore } from "../state/store.js";
import { safeJson } from "../util.js";
import { serve } from "../server/http-server.js";
import { resolveWorkspace } from "../workspace.js";

const HELP = `gallon 0.1.0

Usage:
  gallon doctor [--json]
  gallon plugins list
  gallon plugins enable <id>
  gallon plugins disable <id>
  gallon skills list
  gallon agents list
  gallon task events <task-id>
  gallon collab agents register <id> <name> [--http <url> | --process <command> --args <json> | --codex] [--model <model-id>]
  gallon collab agents model <id> <model-id>|--inherit|--default
  gallon collab agents inbox <id>
  gallon collab agents remove <id>
  gallon collab workflow start|cancel|events|messages|retry <workflow-id>
  gallon collab workflow approve <workflow-id> --approval <approval-id>
  gallon collab message <workflow-id> --agent <id> --to <id> --text <message>
  gallon collab agents list
  gallon collab workflow list
  gallon collab workflow create "<instruction>" --stages "worker-a:worker,reviewer-b:reviewer"
  gallon collab workflow inspect <workflow-id>
  gallon collab scheduler [--global 2] [--workspace 2] [--per-agent 1] [--lease-seconds 60]
  gallon collab recover --dry-run
  gallon collab workflow status|timeline <workflow-id> [--after <seq>]
  gallon collab workflow fork <workflow-id> --checkpoint <checkpoint-id>
  gallon collab workflow verify <workflow-id> --stopped <dispatch-id>
  gallon collab workflow artifact <workflow-id> --artifact <artifact-id>
  gallon collab stage submit <workflow-id> <stage-id> --agent <agent-id> --result <json> [--revision <n>] [--request-id <id>]
  gallon collab stage approve|reject <workflow-id> <stage-id> --agent <agent-id> --review <json> [--revision <n>] [--artifact <id>]
  gallon task run "<instruction>" [--plugin <id> --action <action> --input <json>]
  gallon task inspect <task-id>
  gallon task approve <task-id>
  gallon task reject <task-id>
  gallon task cancel <task-id>
  gallon serve

Environment:
  PERSONAL_AGENT_MODEL_BASE_URL, PERSONAL_AGENT_MODEL, PERSONAL_AGENT_API_KEY
  PERSONAL_AGENT_HOME, PERSONAL_AGENT_PORT, PERSONAL_AGENT_PLUGIN_PATHS
  PERSONAL_AGENT_SKILL_ROOT, PERSONAL_AGENT_SKILL_ALLOWLIST
`;

function startWindowsTrayIcon(): void {
  if (process.platform !== "win32") return;
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = [
    path.resolve(moduleDirectory, "../.."),
    path.resolve(moduleDirectory, "../../.."),
  ].find((candidate) => existsSync(path.join(candidate, "tools", "gallon-tray.ps1")));
  if (!projectRoot) return;

  const trayScript = path.join(projectRoot, "tools", "gallon-tray.ps1");
  const child = spawn("powershell.exe", [
    "-NoProfile",
    "-STA",
    "-WindowStyle",
    "Hidden",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    trayScript,
    "-ServerProcessId",
    String(process.pid),
  ], {
    cwd: projectRoot,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => undefined);
  child.unref();
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function bootstrap() {
  const initialConfig = loadConfig();
  await ensureHome(initialConfig);
  const selectedWorkspace = await resolveWorkspace(initialConfig.homeDir);
  const config = loadConfig(process.cwd(), process.env, selectedWorkspace);
  await ensureHome(config);
  const state = new StateStore(path.join(config.homeDir, "state.json"));
  const orchestrator = new Orchestrator(config, state);
  await orchestrator.initialize();
  return { config, state, orchestrator };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }
  if (args[0] === "serve") {
    const initialConfig = loadConfig();
    await ensureHome(initialConfig);
    const selectedWorkspace = await resolveWorkspace(initialConfig.homeDir);
    const config = loadConfig(process.cwd(), process.env, selectedWorkspace);
    await ensureHome(config);
    const state = new StateStore(path.join(config.homeDir, "state.json"));
    const orchestrator = new Orchestrator(config, state);
    await orchestrator.initialize();
    const server = await serve(config, orchestrator);
    startWindowsTrayIcon();
    console.log(`gallon listening on http://${config.host}:${config.port}`);
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        server.close(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }
  const { config, orchestrator } = await bootstrap();
  const [command, subcommand, ...rest] = args;
  const json = hasFlag(args, "--json");

  if (command === "doctor") {
    const result = await orchestrator.doctor();
    console.log(json ? JSON.stringify(result) : safeJson(result));
    return;
  }
  if (command === "plugins") {
    if (subcommand === "list") console.log(json
      ? JSON.stringify(orchestrator.registry.list())
      : safeJson(orchestrator.registry.list()));
    else if (subcommand === "enable" && rest[0]) {
      await orchestrator.registry.enable(rest[0]);
      console.log(JSON.stringify({ ok: true, enabled: rest[0] }));
    } else if (subcommand === "disable" && rest[0]) {
      await orchestrator.registry.disable(rest[0]);
      console.log(JSON.stringify({ ok: true, disabled: rest[0] }));
    } else console.log(HELP);
    return;
  }
  if (command === "skills" && subcommand === "list") {
    const skills = await new SkillLoader(config.skillRoot, config.skillAllowlist).discover();
    const summaries = skills.map(({ content: _content, skillPath: _skillPath, ...summary }) => summary);
    console.log(json ? JSON.stringify(summaries) : safeJson(summaries));
    return;
  }
  if (command === "agents" && subcommand === "list") {
    const agents = orchestrator.registry.list().filter((plugin) => plugin.kind === "agent");
    console.log(json ? JSON.stringify(agents) : safeJson(agents));
    return;
  }
  if (command === "task" && subcommand === "events" && rest[0]) {
    console.log(JSON.stringify(orchestrator.getEvents(rest[0]))); return;
  }
  if (command === "collab") {
    const c = orchestrator.collaboration, [verb,key] = rest;
    const output = (value:unknown) => console.log(json ? JSON.stringify(value) : safeJson(value));
    if (subcommand === "scheduler") {
      const updates: Record<string,number> = {};
      for (const [option,name] of [["--global","global"],["--workspace","workspace"],["--per-agent","perAgent"],["--lease-seconds","leaseSeconds"]]) {
        if (hasFlag(rest,option)) updates[name] = Number(flag(rest,option));
      }
      if (Object.keys(updates).length) c.configure(updates);
      return output(c.scheduler(config.workspace));
    }
    if (subcommand === "recover" && hasFlag(rest,"--dry-run")) return output(c.recoveryPreview(config.workspace));
    if (subcommand === "agents" && verb === "register" && key && rest[2]) {
      const endpoint = flag(rest,"--http") ?? flag(rest,"--process");
      const protocol = hasFlag(rest,"--codex") ? "codex" : flag(rest,"--http") ? "http" : endpoint ? "process" : "local";
      const model = flag(rest, "--model");
      if (hasFlag(rest, "--model") && !model?.trim()) throw new Error("--model requires a model ID");
      return output(await c.registerAgent({id:key,name:rest[2],protocol,endpoint,model,
        metadata:{args:JSON.parse(flag(rest,"--args") ?? "[]")}}));
    }
    if (subcommand === "agents" && verb === "model" && key) {
      const value = rest[2];
      if (!value) throw new Error("Provide a model ID, --inherit or --default");
      return output(await c.setAgentModel(key, value === "--inherit" ? null : value === "--default" ? "" : value));
    }
    if (subcommand === "agents" && verb === "inbox" && key) return output(c.getInbox(key));
    if (subcommand === "agents" && verb === "remove" && key) { await c.removeAgent(key); return output({ok:true}); }
    if (subcommand === "message" && verb) return output(await c.sendMessage(verb,{fromAgentId:flag(rest,"--agent") ?? "@user", toAgentId:flag(rest,"--to"),data:flag(rest,"--text")}));
    if (subcommand === "workflow" && key) {
      if (verb === "status") {
        const w = c.getWorkflow(key);
        if (!w) throw new Error("Unknown collaboration workflow");
        const scheduler = c.scheduler(config.workspace);
        return output({workflowId:key,status:w.status,dispatch:w.dispatch,stage:w.currentStageId,revision:w.revision,
          queue:scheduler.queued.find(item=>item.workflowId===key),lease:w.lease,verification:w.verification,
          lastCheckpoint:w.checkpoints?.at(-1),approvalId:w.approvalId});
      }
      if (verb === "timeline") {
        const after = Number(flag(rest,"--after") ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid event cursor");
        return output(c.getEvents(key).filter(e => e.seq! > after));
      }
      if (verb === "artifact") return output(c.artifact(key,flag(rest,"--artifact") ?? ""));
      if (verb === "fork") return output(c.fork(key,flag(rest,"--checkpoint") ?? ""));
      if (verb === "verify") return output(c.confirmStopped(key,flag(rest,"--stopped") ?? ""));
      if (verb === "messages") return output(c.getMessages(key));
      if (verb === "events") return output(c.getEvents(key));
      if (["start","approve","cancel","retry"].includes(verb)) {
        const res = await fetch(`http://127.0.0.1:${config.port}/collaboration/workflows/${encodeURIComponent(key)}/${verb}`, {
          method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({approvalId:flag(rest,"--approval")})});
        if (!res.ok) throw new Error(await res.text());
        const w=await res.json() as {approvalId?:string};
        return output({workflow:w,approval:w.approvalId ? orchestrator.approvals.get(w.approvalId) : undefined});
      }
    }
    if (subcommand === "agents" && rest[0] === "list") {
      const agents = orchestrator.collaboration.listAgents();
      console.log(json ? JSON.stringify(agents) : safeJson(agents));
      return;
    }
    if (subcommand === "workflow" && rest[0] === "list") {
      const workflows = orchestrator.collaboration.listWorkflows();
      console.log(json ? JSON.stringify(workflows) : safeJson(workflows));
      return;
    }
    if (subcommand === "workflow" && rest[0] === "create") {
      const instruction = rest.slice(1, rest.findIndex((value) => value.startsWith("--")) >= 0
        ? rest.findIndex((value) => value.startsWith("--"))
        : rest.length).join(" ").trim();
      const rawStages = flag(rest, "--stages") ?? "";
      const stages = rawStages.split(",").map((entry) => {
        const [agentId, role] = entry.trim().split(":");
        return {
          agentId,
          role: role === "reviewer" || role === "custom" ? role : "worker",
        } as const;
      }).filter((stage) => stage.agentId);
      const workflow = await orchestrator.collaboration.createWorkflow({ instruction, stages, requestId:flag(rest,"--request-id") });
      console.log(json ? JSON.stringify(workflow) : safeJson(workflow));
      return;
    }
    if (subcommand === "workflow" && rest[0] === "inspect" && rest[1]) {
      const workflow = orchestrator.collaboration.getWorkflow(rest[1]);
      console.log(json ? JSON.stringify(workflow ?? null) : safeJson(workflow ?? { error: "Not found" }));
      return;
    }
    if (subcommand === "stage" && rest[0] && rest[1] && rest[2]) {
      const workflowId = rest[1];
      const stageId = rest[2];
      const agentId = flag(rest, "--agent");
      const rawPayload = flag(rest, rest[0] === "submit" ? "--result" : "--review");
      const payload = rawPayload ? JSON.parse(rawPayload) : undefined;
      const action = rest[0];
      if (action !== "submit" && action !== "approve" && action !== "reject") {
        console.log(HELP);
        return;
      }
      const revision = flag(rest,"--revision");
      const workflow = c.transition(workflowId,stageId,action,payload,agentId,undefined,
        revision == null ? undefined : Number(revision),flag(rest,"--request-id"),flag(rest,"--artifact"));
      console.log(json ? JSON.stringify(workflow) : safeJson(workflow));
      return;
    }
    console.log(HELP);
    return;
  }
  if (command === "task") {
    if (subcommand === "run") {
      const firstFlag = rest.findIndex((value) => value.startsWith("--"));
      const instruction = rest.slice(0, firstFlag >= 0 ? firstFlag : rest.length).join(" ").trim();
      const pluginId = flag(rest, "--plugin");
      const action = flag(rest, "--action");
      const rawInput = flag(rest, "--input");
      const task = await orchestrator.createTask({
        instruction,
        pluginId,
        action,
        input: rawInput ? JSON.parse(rawInput) : undefined,
      });
      const result = await orchestrator.runTask(task.id);
      console.log(json ? JSON.stringify(result) : safeJson(result));
      return;
    }
    if (subcommand === "inspect" && rest[0]) {
      const task = orchestrator.getTask(rest[0]);
      console.log(json ? JSON.stringify(task ?? null) : safeJson(task ?? { error: "Not found" }));
      return;
    }
    if (subcommand === "approve" && rest[0]) {
      console.log(json ? JSON.stringify(await orchestrator.approveTask(rest[0]))
        : safeJson(await orchestrator.approveTask(rest[0])));
      return;
    }
    if (subcommand === "reject" && rest[0]) {
      console.log(json ? JSON.stringify(await orchestrator.rejectTask(rest[0]))
        : safeJson(await orchestrator.rejectTask(rest[0])));
      return;
    }
    if (subcommand === "cancel" && rest[0]) {
      console.log(json ? JSON.stringify(await orchestrator.cancelTask(rest[0]))
        : safeJson(await orchestrator.cancelTask(rest[0])));
      return;
    }
  }
  console.error(HELP);
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
