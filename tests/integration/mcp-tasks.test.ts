import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {mkdtemp,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {Orchestrator} from "../../src/core/orchestrator.js";
import {StateStore} from "../../src/state/store.js";
import {serve} from "../../src/server/http-server.js";

const extension = "io.modelcontextprotocol/tasks";
const caps = {extensions:{[extension]:{}},elicitation:{form:{}}};
const meta = {"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":caps};

function bridge(url:string) {
  const proc = spawn(process.execPath,["tools/paperim-mcp.mjs"],{
    windowsHide:true, env:{...process.env,PAPERIM_API_BASE_URL:url,GALLON_MCP_TASKS:"1"},
  });
  const lines = createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  let id = 0;
  return {
    close:()=>proc.stdin.end(),
    async rpc(method:string, params:Record<string,unknown>={}, modern=true) {
      proc.stdin.write(JSON.stringify({jsonrpc:"2.0",id:++id,method,params:{...(modern?{_meta:meta}:{}),...params}})+"\n");
      const line = await lines.next();
      assert.equal(line.done,false);
      const message = JSON.parse(line.value);
      assert.equal(message.id,id);
      return message;
    },
  };
}

test("stdio bridge negotiates per request, resumes task handles after restart and gates approvals", {timeout:20000},async t=>{
  const dir = await mkdtemp(path.join(os.tmpdir(),"gallon-stdio-"));
  const config = {homeDir:dir,workspace:dir,host:"127.0.0.1",port:0,pluginPaths:[],skillRoot:dir,skillAllowlist:[],modelTimeoutMs:5000};
  const app = new Orchestrator(config,new StateStore(path.join(dir,"state.json")));
  await app.initialize();
  const server = await serve(config,app);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  let client = bridge(url);
  t.after(async()=>{
    client.close();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await rm(dir,{recursive:true,force:true});
  });
  await app.collaboration.registerAgent({id:"worker",name:"worker",protocol:"process",endpoint:process.execPath,
    metadata:{args:[path.resolve("examples/agents/outline.mjs")]}});
  const create = () => app.collaboration.createWorkflow({instruction:"one;two",stages:[{agentId:"worker"}]});
  const start = (workflowId:string) => ({name:"paperim_start_workflow",arguments:{workflowId}});
  assert.deepEqual((await client.rpc("server/discover")).result.capabilities.extensions[extension],{});
  const w = await create();
  const legacy = await client.rpc("tools/call",start(w.id),false);
  assert.equal(JSON.parse(legacy.result.content[0].text).dispatch,"waiting_approval");
  const initialTask = (await client.rpc("tools/call",start(w.id))).result;
  const {taskId,resultType,status} = initialTask;
  assert.equal(resultType,"task");
  assert.equal(status,"input_required");
  assert.ok(taskId);
  assert.equal((Object.values(initialTask.inputRequests)[0] as {method:string}).method,"elicitation/create");
  client.close();
  client = bridge(url);
  assert.equal((await client.rpc("tasks/get",{taskId},false)).error.code,-32021);
  const pending = (await client.rpc("tasks/get",{taskId})).result;
  const [key] = Object.keys(pending.inputRequests);
  assert.equal(pending.inputRequests[key].method,"elicitation/create");
  const accept = (id:string) => client.rpc("tasks/update",{taskId,inputResponses:{[id]:{action:"accept",content:{approve:true}}}});
  await accept("wrong");
  assert.equal(app.collaboration.getWorkflow(w.id)?.dispatch,"waiting_approval");
  assert.deepEqual((await accept(key)).result,{resultType:"complete"});
  await accept(key);
  let done;
  for(let n=0;n<100;n++){
    done = (await client.rpc("tasks/get",{taskId})).result;
    if(done.status==="completed") break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.equal(done.result.isError,false);
  assert.equal(app.collaboration.getEvents(w.id).filter(e=>e.type==="agent.invoking").length,1);
  const other = await create();
  const handle = (await client.rpc("tools/call",start(other.id))).result.taskId;
  assert.deepEqual((await client.rpc("tasks/cancel",{taskId:handle})).result,{resultType:"complete"});
  assert.equal((await client.rpc("tasks/get",{taskId:handle})).result.status,"cancelled");
});
