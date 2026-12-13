import {
  CHECKPOINT_ENGINE_VERSION, CHECKPOINT_SCHEMA_VERSION, isCheckpointAdapterType, isCheckpointCompatible, isValidCheckpointId, isValidSemver, validateCompatibility,
  serializeCheckpointPayload, sha256Hex, type AppendCheckpointInput, type CheckpointLease,
  type CheckpointManifest, type CheckpointRecord, type CheckpointStore,
} from "@bigfish/checkpoint-sdk";

export class TaskLeaseLostError extends Error { constructor(){super("TASK_LEASE_LOST");this.name="TaskLeaseLostError";} }
export class CheckpointConflictError extends Error { constructor(){super("CHECKPOINT_CONFLICT");this.name="CheckpointConflictError";} }
type CheckpointRow={id:string;adapter_type:string;adapter_version:string;engine_version:string;schema_version:number;sequence:number;parent_checkpoint_id:string|null;task_id:string;step_id:string;payload_json:string;payload_sha256:string;compatibility_json:string;created_at:string};
function toRecord(row:CheckpointRow):CheckpointRecord {
 let compatibility={};try{compatibility=JSON.parse(row.compatibility_json);}catch{}
 return {id:row.id,manifest:{schemaVersion:row.schema_version as 1,engineVersion:row.engine_version,
  adapterType:row.adapter_type as CheckpointManifest["adapterType"],adapterVersion:row.adapter_version,
  taskId:row.task_id,stepId:row.step_id,sequence:row.sequence,parentCheckpointId:row.parent_checkpoint_id,
  createdAt:row.created_at,compatibility,payloadSha256:row.payload_sha256},payload:JSON.parse(row.payload_json)};
}
export interface ClaimedTask {
 id:string;workspace_id:string;agent_id:string|null;title:string;input_json:string;attempt_count:number;max_attempts:number;
 worker_id:string;delegation_depth:number;parent_task_id:string|null;lease_generation?:number;
}
export class D1TaskCheckpointStore implements CheckpointStore {
 constructor(private readonly db:D1Database){}
 private async assertLease(lease:CheckpointLease):Promise<void>{
  const row=await this.db.prepare("SELECT id FROM tasks WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND lease_generation=? AND locked_until>datetime('now') LIMIT 1")
   .bind(lease.taskId,lease.workspaceId,lease.workerId,lease.fencingToken).first<{id:string}>();
  if(!row)throw new TaskLeaseLostError();
 }
 async loadLatest(lease:CheckpointLease,adapterType:"workflow"|"agent"|"ai-context"|"browser"|"terminal"|"script"|"file"|"runtime"):Promise<CheckpointRecord|null>{
  await this.assertLease(lease);
  const row=await this.db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_json,payload_sha256,compatibility_json,created_at FROM task_checkpoints WHERE task_id=? AND workspace_id=? AND adapter_type=? ORDER BY sequence DESC LIMIT 1")
   .bind(lease.taskId,lease.workspaceId,adapterType).first<CheckpointRow>();
  if(!row)return null;
  if(await sha256Hex(row.payload_json)!==row.payload_sha256)throw new Error("CHECKPOINT_INTEGRITY_FAILURE");
  const record=toRecord(row);
  if(!isCheckpointCompatible(record.manifest,{type:adapterType,version:row.adapter_version}))throw new Error("CHECKPOINT_INCOMPATIBLE");
  return record;
 }
 async append(lease:CheckpointLease,input:AppendCheckpointInput):Promise<CheckpointRecord>{
  await this.assertLease(lease);
  const payloadJson=serializeCheckpointPayload(input.payload);
  const compatibility=validateCompatibility(input.compatibility??{});
  if(!isCheckpointAdapterType(input.adapterType)||!isValidSemver(input.adapterVersion)||!isValidCheckpointId(input.stepId)||!isValidCheckpointId(input.idempotencyKey)||input.idempotencyKey.length<8||!compatibility||payloadJson===null)throw new Error("CHECKPOINT_PAYLOAD_OR_MANIFEST_INVALID");
  const digest=await sha256Hex(payloadJson);
  const prior=await this.db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_json,payload_sha256,compatibility_json,created_at FROM task_checkpoints WHERE task_id=? AND idempotency_key=? LIMIT 1")
   .bind(lease.taskId,input.idempotencyKey).first<CheckpointRow>();
  if(prior){if(prior.payload_sha256!==digest||prior.adapter_type!==input.adapterType||prior.adapter_version!==input.adapterVersion||prior.step_id!==input.stepId)throw new Error("CHECKPOINT_IDEMPOTENCY_KEY_REUSED");await this.assertLease(lease);return toRecord(prior);}
  const latest=await this.db.prepare("SELECT id,sequence FROM task_checkpoints WHERE task_id=? ORDER BY sequence DESC LIMIT 1")
   .bind(lease.taskId).first<{id:string;sequence:number}>();
  const sequence=Number(latest?.sequence??0)+1;
  const id=crypto.randomUUID();
  try{
   const inserted=await this.db.prepare(
    "INSERT INTO task_checkpoints (id,workspace_id,task_id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,idempotency_key,fencing_token,step_id,payload_json,payload_sha256,compatibility_json) "+
    "SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND lease_generation=? AND locked_until>datetime('now')) "+
    "AND (SELECT COALESCE(MAX(sequence),0) FROM task_checkpoints WHERE task_id=?)=?"
   ).bind(id,lease.workspaceId,lease.taskId,input.adapterType,input.adapterVersion,CHECKPOINT_ENGINE_VERSION,CHECKPOINT_SCHEMA_VERSION,
    sequence,latest?.id??null,input.idempotencyKey,lease.fencingToken,input.stepId,payloadJson,digest,JSON.stringify(compatibility),
    lease.taskId,lease.workspaceId,lease.workerId,lease.fencingToken,lease.taskId,Number(latest?.sequence??0)).run();
   if(inserted.meta.changes!==1){
    await this.assertLease(lease);
    const replay=await this.db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_json,payload_sha256,compatibility_json,created_at FROM task_checkpoints WHERE task_id=? AND idempotency_key=? LIMIT 1").bind(lease.taskId,input.idempotencyKey).first<CheckpointRow>();
    if(replay&&replay.payload_sha256===digest&&replay.adapter_type===input.adapterType&&replay.adapter_version===input.adapterVersion&&replay.step_id===input.stepId)return toRecord(replay);
    throw new CheckpointConflictError();
   }
   const saved=await this.db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_json,payload_sha256,compatibility_json,created_at FROM task_checkpoints WHERE id=? AND task_id=? AND workspace_id=?").bind(id,lease.taskId,lease.workspaceId).first<CheckpointRow>();
   if(!saved)throw new Error("CHECKPOINT_SAVE_UNCONFIRMED");
   return toRecord(saved);
  }catch(error){if(error instanceof TaskLeaseLostError||error instanceof CheckpointConflictError)throw error;
   const replay=await this.db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_json,payload_sha256,compatibility_json,created_at FROM task_checkpoints WHERE task_id=? AND idempotency_key=? LIMIT 1").bind(lease.taskId,input.idempotencyKey).first<CheckpointRow>();
   if(replay&&replay.payload_sha256===digest&&replay.adapter_type===input.adapterType&&replay.adapter_version===input.adapterVersion&&replay.step_id===input.stepId){await this.assertLease(lease);return toRecord(replay);}
   throw new CheckpointConflictError();
  }
 }
}
export class D1TaskStore {
 readonly checkpointStore:D1TaskCheckpointStore;
 constructor(private readonly db:D1Database){this.checkpointStore=new D1TaskCheckpointStore(db);}
 async claimNext(workspaceId:string,workerId:string,leaseSeconds=90,requireAgentOrConcurrency:boolean|number=1,requireAgentArg=false):Promise<ClaimedTask|null>{
  const requireAgent=typeof requireAgentOrConcurrency==="boolean"?requireAgentOrConcurrency:requireAgentArg;
  const maxConcurrentTasks=typeof requireAgentOrConcurrency==="number"?requireAgentOrConcurrency:1;
  if(!workerId||workerId.length>100||!Number.isInteger(leaseSeconds)||leaseSeconds<15||leaseSeconds>300||!Number.isInteger(maxConcurrentTasks)||maxConcurrentTasks<1||maxConcurrentTasks>4)throw new Error("Invalid task lease configuration");
  const expired=await this.db.prepare("SELECT id,attempt_count,max_attempts FROM tasks WHERE workspace_id=? AND status='running' AND locked_until IS NOT NULL AND locked_until<=datetime('now') LIMIT 25").bind(workspaceId).all<{id:string;attempt_count:number;max_attempts:number}>();
  for(const row of expired.results??[]){
   const terminal=row.attempt_count>=row.max_attempts;
   const updated=await this.db.prepare("UPDATE tasks SET status=?,worker_id=NULL,locked_until=NULL,last_error='WORKER_LEASE_EXPIRED',scheduled_at=CASE WHEN ?='queued' THEN datetime('now','+30 seconds') ELSE NULL END,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND status='running' AND locked_until<=datetime('now')")
    .bind(terminal?"failed":"queued",terminal?"failed":"queued",row.id,workspaceId).run();
   if(updated.meta.changes===1)await this.addEvent(workspaceId,row.id,null,terminal?"task.failed":"task.lease_expired",{errorCode:"WORKER_LEASE_EXPIRED",retryScheduled:!terminal});
  }
  const leaseId=workerId+":"+crypto.randomUUID();
  const result=await this.db.prepare(
   "UPDATE tasks SET status='running',attempt_count=attempt_count+1,lease_generation=lease_generation+1,worker_id=?,locked_until=datetime('now',?),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') "+
   "WHERE workspace_id=? AND status='queued' AND (scheduled_at IS NULL OR scheduled_at<=datetime('now')) "+
   "AND (?=0 OR agent_id IS NOT NULL) "+
   "AND (agent_id IS NULL OR EXISTS (SELECT 1 FROM agents a WHERE a.id=tasks.agent_id AND a.workspace_id=tasks.workspace_id AND a.status='active')) "+
   "AND id=(SELECT t.id FROM tasks t WHERE t.workspace_id=? AND t.status='queued' AND (t.scheduled_at IS NULL OR t.scheduled_at<=datetime('now')) "+
   "AND (t.agent_id IS NULL OR EXISTS (SELECT 1 FROM agents a WHERE a.id=t.agent_id AND a.workspace_id=t.workspace_id AND a.status='active')) "+
   "AND (?=0 OR t.agent_id IS NOT NULL) "+
   "AND (t.agent_id IS NULL OR (SELECT COUNT(*) FROM tasks running WHERE running.workspace_id=t.workspace_id AND running.agent_id=t.agent_id AND running.status='running' AND (running.locked_until IS NULL OR running.locked_until>datetime('now'))) < COALESCE((SELECT CAST(json_extract(a.configuration_json,'$.maxConcurrency') AS INTEGER) FROM agents a WHERE a.id=t.agent_id AND a.workspace_id=t.workspace_id),1)) "+
   "AND (SELECT COUNT(*) FROM tasks node_running WHERE node_running.workspace_id=t.workspace_id AND node_running.status='running' AND node_running.worker_id LIKE ? AND (node_running.locked_until IS NULL OR node_running.locked_until>datetime('now'))) < ? "+
   "ORDER BY t.priority ASC,t.created_at ASC LIMIT 1)"
  ).bind(leaseId,"+"+leaseSeconds+" seconds",workspaceId,requireAgent?1:0,workspaceId,requireAgent?1:0,workerId+":%",maxConcurrentTasks).run();
  if(result.meta.changes!==1)return null;
  const task=await this.db.prepare("SELECT id,workspace_id,agent_id,title,input_json,attempt_count,max_attempts,worker_id,delegation_depth,parent_task_id,lease_generation FROM tasks WHERE workspace_id=? AND worker_id=? AND status='running' ORDER BY updated_at DESC LIMIT 1")
   .bind(workspaceId,leaseId).first<ClaimedTask>();
  if(!task)return null;
  await this.addEvent(workspaceId,task.id,null,"task.claimed",{workerId,attempt:task.attempt_count,fencingToken:task.lease_generation});
  return task;
 }
 async renewLease(task:ClaimedTask,leaseSeconds=90):Promise<boolean>{
  if(!Number.isInteger(leaseSeconds)||leaseSeconds<15||leaseSeconds>300)return false;
  const result=await this.db.prepare("UPDATE tasks SET locked_until=datetime('now',?),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND lease_generation=? AND locked_until>datetime('now')")
   .bind("+"+leaseSeconds+" seconds",task.id,task.workspace_id,task.worker_id,task.lease_generation??0).run();
  return result.meta.changes===1;
 }
 async complete(task:ClaimedTask,result:unknown):Promise<boolean>{
  const resultJson=JSON.stringify(result??null);if(resultJson.length>20000)throw new Error("Task result exceeds the storage limit");
  const updated=await this.db.prepare("UPDATE tasks SET status='succeeded',result_json=?,worker_id=NULL,locked_until=NULL,last_error=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND lease_generation=? AND locked_until>datetime('now')")
   .bind(resultJson,task.id,task.workspace_id,task.worker_id,task.lease_generation??0).run();
  if(updated.meta.changes!==1)return false;
  await this.addEvent(task.workspace_id,task.id,null,"task.succeeded",{workerId:task.worker_id,fencingToken:task.lease_generation??0});return true;
 }
 async fail(task:ClaimedTask,errorCode:string):Promise<"retry_scheduled"|"failed"|"lease_lost">{
  const safeCode=errorCode.replace(/[^a-z0-9_.-]/gi,"_").slice(0,80)||"EXECUTION_FAILED";
  const nextStatus=task.attempt_count>=task.max_attempts?"failed":"queued";
  const delay=Math.min(300,15*2**Math.min(task.attempt_count-1,4));
  const updated=await this.db.prepare("UPDATE tasks SET status=?,last_error=?,scheduled_at=CASE WHEN ?='queued' THEN datetime('now','+'||?||' seconds') ELSE NULL END,worker_id=NULL,locked_until=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND lease_generation=? AND locked_until>datetime('now')")
   .bind(nextStatus,safeCode,nextStatus,delay,task.id,task.workspace_id,task.worker_id,task.lease_generation??0).run();
  if(updated.meta.changes!==1)return "lease_lost";
  await this.addEvent(task.workspace_id,task.id,null,nextStatus==="queued"?"task.retry_scheduled":"task.failed",{workerId:task.worker_id,errorCode:safeCode,nextAttempt:nextStatus==="queued"?task.attempt_count+1:null});
  return nextStatus==="queued"?"retry_scheduled":"failed";
 }
 async createDelegated(parent:ClaimedTask,agentId:string,title:string,instructions:string,delegationKey:string):Promise<string|null>{
  if(parent.delegation_depth>=3||!title.trim()||title.length>160||instructions.length>8000||!delegationKey)return null;
  const id=crypto.randomUUID(),inputJson=JSON.stringify({instructions});
  const inserted=await this.db.prepare("INSERT OR IGNORE INTO tasks (id,workspace_id,agent_id,title,input_json,priority,parent_task_id,delegated_by_agent_id,delegation_depth,delegation_key) "+
   "SELECT ?,?,?,?,?,?, ?,?,?,? WHERE EXISTS (SELECT 1 FROM agents WHERE id=? AND workspace_id=? AND status='active') "+
   "AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND lease_generation=? AND locked_until>datetime('now'))")
   .bind(id,parent.workspace_id,agentId,title.trim(),inputJson,2,parent.id,parent.agent_id,parent.delegation_depth+1,delegationKey,agentId,parent.workspace_id,parent.id,parent.workspace_id,parent.worker_id,parent.lease_generation??0).run();
  if(inserted.meta.changes===1){await this.addEvent(parent.workspace_id,id,null,"task.delegated",{parentTaskId:parent.id,delegatedByAgentId:parent.agent_id});return id;}
  const existing=await this.db.prepare("SELECT id FROM tasks WHERE workspace_id=? AND parent_task_id=? AND delegation_key=? LIMIT 1").bind(parent.workspace_id,parent.id,delegationKey).first<{id:string}>();
  return existing?.id??null;
 }
 async cancel(workspaceId:string,taskId:string,actorId:string):Promise<boolean>{
  const updated=await this.db.prepare("UPDATE tasks SET status='cancelled',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND status='queued'").bind(taskId,workspaceId).run();
  if(updated.meta.changes!==1)return false;await this.addEvent(workspaceId,taskId,actorId,"task.cancelled",{});return true;
 }
 async retry(workspaceId:string,taskId:string,actorId:string):Promise<boolean>{
  const updated=await this.db.prepare("UPDATE tasks SET status='queued',attempt_count=0,last_error=NULL,scheduled_at=NULL,worker_id=NULL,locked_until=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND status='failed'").bind(taskId,workspaceId).run();
  if(updated.meta.changes!==1)return false;await this.addEvent(workspaceId,taskId,actorId,"task.retried",{});return true;
 }
 private async addEvent(workspaceId:string,taskId:string,actorId:string|null,eventType:string,payload:unknown):Promise<void>{
  await this.db.prepare("INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) VALUES (?,?,?,?,?,?)")
   .bind(crypto.randomUUID(),workspaceId,taskId,actorId,eventType,JSON.stringify(payload)).run();
 }
}
