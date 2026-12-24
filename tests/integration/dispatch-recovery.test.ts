import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {StateStore} from "../../src/state/store.js";
import {CollaborationService} from "../../src/collaboration/service.js";
import {Orchestrator} from "../../src/core/orchestrator.js";
import {serve} from "../../src/server/http-server.js";

async function fixture(t:TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(),"gallon-recovery-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = path.join(dir,"state.json");
  const state = new StateStore(file);
  const config = {homeDir:dir,workspace:dir,host:"127.0.0.1",port:0,modelTimeoutMs:15000,
    pluginPaths:[],skillRoot:dir,skillAllowlist:[]};
  const app = new Orchestrator(config,state);
  await app.initialize();
  const c = app.collaboration;
  for (const id of ["one","two","three"]) await c.registerAgent({id,name:id,protocol:"codex"});
  await c.registerAgent({id:"writer",name:"writer",protocol:"process",endpoint:process.execPath});
  const ready = async (agentId:string) => {
    const w = await c.createWorkflow({instruction:"Check scheduling",stages:[{agentId}]});
    const {approvalId} = c.prepare(w.id,dir);
    return c.prepare(w.id,dir,approvalId);
  };
  return {c,dir,file,state,config,app,ready};
}

test("quotas allow sandboxed reads, reserve a waiting writer's turn and reject expired results",async t=>{
  const {c,dir,state,ready} = await fixture(t);
  assert.throws(()=>c.configure({global:0}),/integer/);
  c.configure({global:3,workspace:2,perAgent:1,leaseSeconds:15});
  const a = await ready("one"), b = await ready("one"), d = await ready("two");
  const writer = await ready("writer"), tail = await ready("three");
  const first = c.claim(undefined,dir)!;
  const second = c.claim(undefined,dir)!;
  assert.equal(first.workflow.id,a.id);
  assert.equal(second.workflow.id,d.id);
  assert.equal(c.claim(undefined,dir),undefined);
  assert.equal(c.renew(a.id,first.dispatchId,15),true);
  assert.equal(new CollaborationService(state).renew(a.id,first.dispatchId,15),false);
  c.transition(a.id,first.stage.id,"submit","done","one",first.dispatchId);
  const next = c.claim(undefined,dir)!;
  assert.equal(next.workflow.id,b.id);
  c.transition(b.id,next.stage.id,"submit","done","one",next.dispatchId);
  assert.equal(c.claim(undefined,dir),undefined);
  state.transaction(s=>{s.collaborationWorkflows.find(w=>w.id===d.id)!.lease!.expiresAt = new Date(0).toISOString()});
  assert.throws(()=>c.transition(d.id,second.stage.id,"submit","late","two",second.dispatchId),/Stale/);
  c.recover(dir);
  assert.equal(c.getWorkflow(d.id)?.status,"failed");
  const write = c.claim(undefined,dir)!;
  assert.equal(write.workflow.id,writer.id);
  assert.equal(c.claim(undefined,dir),undefined);
  assert.equal(c.cancel(writer.id).verification?.dispatchId,write.dispatchId);
  assert.equal(c.claim(undefined,dir),undefined);
  assert.throws(()=>c.confirmStopped(writer.id,"stale"),/Stale/);
  c.confirmStopped(writer.id,write.dispatchId);
  assert.equal(c.claim(undefined,dir)?.workflow.id,tail.id);
});

test("restart distinguishes unclaimed work, live owners, and uncertain writes; preview never mutates data",async t=>{
  const {c,dir,state,file,ready,app,config} = await fixture(t);
  const a = await ready("writer");
  const old = c.claim(a.id,dir)!;
  const b = await ready("one");
  const other = new CollaborationService(new StateStore(file));
  other.recover(dir);
  assert.equal(other.getWorkflow(a.id)?.dispatchId,old.dispatchId);
  state.transaction(s=>{s.collaborationWorkflows[0].lease!.expiresAt = new Date(0).toISOString()});
  const before = await readFile(file,"utf8");
  assert.equal(other.recoveryPreview(dir)[0].action,"verify");
  assert.equal(await readFile(file,"utf8"),before);
  await writeFile(file+".lock","99999999");
  const server = await serve(config,app);
  t.after(()=>{server.close()});
  const failed = other.getWorkflow(a.id)!;
  assert.equal(failed.status,"failed");
  assert.equal(failed.verification?.dispatchId,old.dispatchId);
  assert.equal(other.getWorkflow(b.id)?.dispatch,"queued");
  assert.throws(()=>other.retry(a.id),/previous writer/);
  assert.throws(()=>c.transition(a.id,old.stage.id,"submit","late","writer",old.dispatchId),/active/);
  other.confirmStopped(a.id,old.dispatchId);
  const retry = other.retry(a.id);
  assert.equal(retry.approvalId,undefined);
  assert.equal(other.prepare(a.id,dir).dispatch,"waiting_approval");
  assert.equal(other.getWorkflow(a.id)?.stages[0].retries,1);
});

test("a persisted handoff resumes only the reviewer and old approvals cannot review a new artifact",async t=>{
  const {c,dir,file,state} = await fixture(t);
  for (const id of ["builder","reviewer"]) await c.registerAgent({id,name:id});
  const input = {requestId:"build-1",instruction:"Build",stages:[{agentId:"builder"},{agentId:"reviewer"}]};
  const w = await c.createWorkflow(input);
  assert.equal((await c.createWorkflow(input)).id,w.id);
  await assert.rejects(c.createWorkflow({...input,instruction:"Different"}),/Conflicting/);
  const [worker,review] = w.stages;
  const submit = () => c.transition(w.id,worker.id,"submit",{v:1},"builder",undefined,w.revision,"result-1");
  const first = submit();
  assert.equal(submit().checkpoints?.length,1);
  assert.throws(()=>c.transition(w.id,worker.id,"submit",{v:9},"builder",undefined,w.revision,"result-1"),/conflicting/);
  const after = new CollaborationService(new StateStore(file));
  after.recover(dir);
  assert.equal(after.getInbox("builder").length,0);
  assert.equal(after.getInbox("reviewer")[0].stage.handoff?.artifact?.version,1);
  const original = first.checkpoints![0];
  const rejected = after.transition(w.id,review.id,"reject","fix","reviewer",undefined,first.revision,"review-1",original.artifactId);
  const updated = after.transition(w.id,worker.id,"submit",{v:2},"builder",undefined,rejected.revision,"result-2");
  assert.equal(updated.stages[0].rejections,1);
  assert.equal(updated.stages[0].artifact?.version,2);
  assert.deepEqual(c.artifact(w.id,original.artifactId),{v:1});
  assert.throws(()=>after.transition(w.id,review.id,"approve","old","reviewer",undefined,updated.revision,"old",original.artifactId),/Stale/);
  const done = after.transition(w.id,review.id,"approve","ok","reviewer",undefined,updated.revision,"ok",updated.stages[0].artifact?.id);
  assert.equal(done.stages[1].decision?.version,2);
  const fork = c.fork(w.id,original.id);
  assert.equal(fork.dispatch,"paused");
  assert.equal(c.getInbox("reviewer").length,0);
  assert.equal(fork.approvalId,undefined);
  assert.deepEqual(fork.stages[1].handoff?.previousResult,{v:1});
  assert.equal(c.prepare(fork.id,dir).dispatch,"waiting_agent");
  assert.equal(c.getWorkflow(w.id)?.status,"completed");
  const events = state.snapshot().collaborationEvents;
  assert.ok(events.every((entry,i)=>entry.seq===i+1));
});

test("killing a scheduler mid-transaction preserves the last handoff and isolates the orphaned writer", {timeout:15000},async t=>{
  const {c,dir,file,ready,config,app} = await fixture(t);
  const pending = await ready("writer");
  const child = spawn(process.execPath,["--import","tsx","--input-type=module","-e",`
    import {StateStore} from "./src/state/store.ts";
    import {CollaborationService} from "./src/collaboration/service.ts";
    const state=new StateStore(process.argv[1]);
    const service=new CollaborationService(state);
    const job=service.claim(undefined,process.argv[2]);
    state.transaction(draft=>{
      draft.collaborationWorkflows.splice(0);
      process.send(job.dispatchId);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
    });
  `,file,dir],{windowsHide:true,stdio:["ignore","ignore","inherit","ipc"]});
  t.after(()=>{if(child.exitCode==null && child.signalCode==null) child.kill()});
  const [dispatchId] = await once(child,"message",{signal:AbortSignal.timeout(7000)});
  const exit = once(child,"exit");
  child.kill("SIGKILL");
  await exit;
  const server = await serve(config,app);
  t.after(()=>{server.close()});
  assert.equal(c.getWorkflow(pending.id)?.verification?.dispatchId,dispatchId);
  assert.equal(c.getEvents(pending.id).filter(e=>e.type==="agent.invoking").length,1);
  const addr = server.address();
  assert.ok(addr && typeof addr!=="string");
  const duplicate = new Orchestrator({...config,port:addr.port},new StateStore(file));
  await duplicate.initialize();
  const recovery = t.mock.method(duplicate.collaboration,"recover");
  await assert.rejects(serve({...config,port:addr.port},duplicate),/EADDRINUSE/);
  assert.equal(recovery.mock.callCount(),0);
});

test("a real process can outlive its initial lease and commit exactly one result", {timeout:22000},async t=>{
  const {c,config,app} = await fixture(t);
  c.configure({leaseSeconds:10});
  await c.registerAgent({id:"slow",name:"slow",protocol:"process",endpoint:process.execPath,
    metadata:{args:["-e",`process.stdin.resume();setTimeout(()=>console.log(JSON.stringify({type:"result",result:"finished"})),11000)`]}});
  const flow = await c.createWorkflow({instruction:"delayed local test",stages:[{agentId:"slow"}]});
  const server = await serve(config,app);
  t.after(()=>{server.close()});
  const pending = await app.startCollaboration(flow.id);
  const running = await app.startCollaboration(flow.id,pending.approvalId);
  const expires = Date.parse(running.lease!.expiresAt);
  const until = Date.now()+17000;
  while (c.getWorkflow(flow.id)?.status === "active" && Date.now()<until) {
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const done = c.getWorkflow(flow.id)!;
  assert.equal(done.status,"completed",done.stages[0].error);
  assert.equal(done.checkpoints?.length,1);
  assert.ok(Date.parse(done.updatedAt) > expires);
  assert.equal(done.stages[0].result,"finished");
  assert.equal(done.lease,undefined);
});
