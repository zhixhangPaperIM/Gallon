#!/usr/bin/env node
import path from "node:path";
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
  gallon collab agents register <id> <name> [--http <url> | --process <command> --args <json> | --codex]
  gallon collab agents inbox <id>
  gallon collab agents remove <id>
  gallon collab workflow start|cancel|events|messages|retry <workflow-id>
  gallon collab workflow approve <workflow-id> --approval <approval-id>
  gallon collab message <workflow-id> --agent <id> --to <id> --text <message>
  gallon collab agents list
  gallon collab workflow list
  gallon collab workflow create "<instruction>" --stages "worker-a:worker,reviewer-b:reviewer"
  gallon collab workflow inspect <workflow-id>
  gallon collab stage submit <workflow-id> <stage-id> --agent <agent-id> --result <json>
  gallon collab stage approve <workflow-id> <stage-id> --agent <agent-id> --review <json>
  gallon collab stage reject <workflow-id> <stage-id> --agent <agent-id> --review <json>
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
    if (subcommand === "agents" && verb === "register" && key && rest[2]) {
      const endpoint = flag(rest,"--http") ?? flag(rest,"--process");
      const protocol = hasFlag(rest,"--codex") ? "codex" : flag(rest,"--http") ? "http" : endpoint ? "process" : "local";
      return output(await c.registerAgent({id:key,name:rest[2],protocol,endpoint,
        metadata:{args:JSON.parse(flag(rest,"--args") ?? "[]")}}));
    }
    if (subcommand === "agents" && verb === "inbox" && key) return output(c.getInbox(key));
    if (subcommand === "agents" && verb === "remove" && key) { await c.removeAgent(key); return output({ok:true}); }
    if (subcommand === "message" && verb) return output(await c.sendMessage(verb,{fromAgentId:flag(rest,"--agent") ?? "@user", toAgentId:flag(rest,"--to"),data:flag(rest,"--text")}));
    if (subcommand === "workflow" && key) {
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
      const workflow = await orchestrator.collaboration.createWorkflow({ instruction, stages });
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
      let workflow;
      if (rest[0] === "submit") {
        workflow = await orchestrator.collaboration.submitStage(workflowId, stageId, payload, agentId);
      } else if (rest[0] === "approve") {
        workflow = await orchestrator.collaboration.approveStage(workflowId, stageId, payload, agentId);
      } else if (rest[0] === "reject") {
        workflow = await orchestrator.collaboration.rejectStage(workflowId, stageId, payload, agentId);
      } else {
        console.log(HELP);
        return;
      }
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
