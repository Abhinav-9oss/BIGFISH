import test from "node:test";
import assert from "node:assert/strict";
import { AIContextCheckpointAdapter, WorkflowRecoveryEngine, WorkflowCheckpointAdapter, sha256Hex, serializeCheckpointPayload } from "../dist/index.js";
class MemoryStore {
 records=[]; currentFence=1;
 async loadLatest(lease,type){if(lease.fencingToken!==this.currentFence)throw new Error("TASK_LEASE_LOST");const row=[...this.records].reverse().find(x=>x.manifest.adapterType===type);if(!row)return null;if(await sha256Hex(JSON.stringify(row.payload))!==row.manifest.payloadSha256)throw new Error("CHECKPOINT_INTEGRITY_FAILURE");return row;}
 async append(lease,input){if(lease.fencingToken!==this.currentFence)throw new Error("TASK_LEASE_LOST");const digest=await sha256Hex(JSON.stringify(input.payload));const prior=this.records.find(x=>x.key===input.idempotencyKey);if(prior){if(prior.manifest.payloadSha256!==digest)throw new Error("CHECKPOINT_IDEMPOTENCY_KEY_REUSED");return prior;}const sequence=this.records.length+1;const record={id:"cp-"+sequence,key:input.idempotencyKey,payload:input.payload,manifest:{schemaVersion:1,engineVersion:"1.1.0",adapterType:input.adapterType,adapterVersion:input.adapterVersion,taskId:lease.taskId,stepId:input.stepId,sequence,parentCheckpointId:this.records.at(-1)?.id??null,createdAt:new Date().toISOString(),compatibility:input.compatibility??{},payloadSha256:digest}};this.records.push(record);return record;}
}
const lease={taskId:"task-1",workspaceId:"ws-1",workerId:"worker-a",fencingToken:1};
test("workflow resumes from last completed step after simulated crash",async()=>{const store=new MemoryStore(),engine=new WorkflowRecoveryEngine(store);let first=0,second=0;const steps=[{id:"first",run:async()=>{first++;return{value:42};}},{id:"second",run:async({outputs})=>{second++;return{answer:outputs.first.value+1};}}];await assert.rejects(engine.run({...lease,workflowId:"demo",workflowVersion:"1.0.0",steps:[steps[0],{id:"crash",run:async()=>{throw new Error("simulated crash");}}]}),/simulated crash/);store.currentFence=2;const resumed=await engine.run({...lease,fencingToken:2,workerId:"worker-b",workflowId:"demo",workflowVersion:"1.0.0",steps});assert.equal(first,1);assert.equal(second,1);assert.deepEqual(resumed.outputs.second,{answer:43});});
test("duplicate workflow delivery does not execute a completed step twice",async()=>{const store=new MemoryStore(),engine=new WorkflowRecoveryEngine(store);let calls=0;const input={...lease,workflowId:"once",workflowVersion:"1.0.0",steps:[{id:"only",run:async()=>{calls++;return{ok:true};}}]};await engine.run(input);await engine.run(input);assert.equal(calls,1);assert.equal(store.records.filter(x=>x.manifest.adapterType==="workflow"&&x.manifest.stepId==="only").length,1);});
test("stale worker cannot append after a newer fencing token is issued",async()=>{const store=new MemoryStore();store.currentFence=2;await assert.rejects(store.append(lease,{adapterType:"workflow",adapterVersion:"1.0.0",stepId:"late",idempotencyKey:"stale-worker-late-save",payload:{x:1}}),/TASK_LEASE_LOST/);});
test("AI context adapter redacts bearer, API keys, JWTs and credential assignments",async()=>{const adapter=new AIContextCheckpointAdapter();const raw="Bearer abcdefghijklmnop sk-abcdefghijklmnop ghp_123456789012345678901234 xoxb-1234567890-abcdefghij eyJabcdefghijk.abcdefghijk.abcdefghijk password=hunter2 api_key=privatevalue token=rawtokenvalue";const captured=adapter.capture({messages:[{role:"user",content:"hello "+raw}],model:{modelId:"local-test"}});const content=captured.messages[0].content;assert.match(content,/Bearer \[REDACTED\]/);for(const secret of ["abcdefghijklmnop","sk-abcdefghijklmnop","ghp_123456789012345678901234","xoxb-1234567890-abcdefghij","eyJabcdefghijk","hunter2","privatevalue","rawtokenvalue"])assert.equal(content.includes(secret),false,secret);assert.equal(adapter.restore(captured).messages[0].role,"user");});
test("workflow adapter rejects malformed restored state",()=>{const adapter=new WorkflowCheckpointAdapter();assert.throws(()=>adapter.restore({bad:true}),/WORKFLOW_CHECKPOINT_INVALID/);});

test("recovery backfills an AI-context checkpoint without rerunning a completed step",async()=>{
 class FailOneAuxStore extends MemoryStore {
  failAux=true;
  async append(lease,input){
   if(input.adapterType==="ai-context"&&this.failAux){this.failAux=false;throw new Error("simulated auxiliary write failure");}
   return super.append(lease,input);
  }
 }
 const store=new FailOneAuxStore(),engine=new WorkflowRecoveryEngine(store),adapter=new AIContextCheckpointAdapter();
 let executions=0;
 const steps=[{id:"reply",run:async()=>{executions++;return{content:"finished",providerId:"local",modelId:"tiny-model"};},
  auxiliaryCheckpoint:{adapter,capture:(snapshot)=>{const output=snapshot.outputs.reply;return{
   messages:[{role:"assistant",content:output.content}],model:{providerId:output.providerId,modelId:output.modelId}
  };}}}];
 await assert.rejects(engine.run({...lease,workflowId:"ai-recovery",workflowVersion:"1.0.0",steps}),/simulated auxiliary write failure/);
 store.currentFence=2;
 const resumed=await engine.run({...lease,workerId:"worker-b",fencingToken:2,workflowId:"ai-recovery",workflowVersion:"1.0.0",steps});
 assert.equal(executions,1);
 assert.equal(resumed.completedStepIds.includes("reply"),true);
 const aiRecord=store.records.find(x=>x.manifest.adapterType==="ai-context");
 assert.equal(aiRecord.payload.messages[0].content,"finished");
 assert.equal(aiRecord.payload.model.modelId,"tiny-model");
});

test("checkpoint payload rejects credential-like object keys",()=>{for(const payload of [{apiKey:"x"},{accessToken:"x"},{sessionCookie:"x"},{nested:{password:"x"}}])assert.equal(serializeCheckpointPayload(payload),null);assert.notEqual(serializeCheckpointPayload({profile:{theme:"dark"}}),null);});
