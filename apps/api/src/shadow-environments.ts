import { CHECKPOINT_ENGINE_VERSION, CHECKPOINT_SCHEMA_VERSION, isCheckpointAdapterType, isValidCheckpointId, isValidSemver, serializeCheckpointPayload, sha256Hex, validateCompatibility } from "./checkpoint-engine.js";
import { MAX_STATE_BYTES, MAX_STATE_ITEMS, isValidShadowStateKey, serializeShadowState } from "./shadow-environment-state.js";
type JsonResponder=(body:unknown,status?:number,origin?:string|null)=>Response;
const MAX_ACTIVE_ENVIRONMENTS=5,MAX_CHECKPOINTS=500;
const byteLength=(value:string)=>new TextEncoder().encode(value).length;
type CheckpointRow={id:string;adapter_type:string;adapter_version:string;engine_version:string;schema_version:number;sequence:number;parent_checkpoint_id:string|null;task_id:string|null;step_id:string|null;payload_json:string;payload_sha256:string;compatibility_json:string;created_at:string};
function manifest(row:CheckpointRow){
 let compatibility:unknown={};try{compatibility=JSON.parse(row.compatibility_json);}catch{}
 return {schemaVersion:row.schema_version,engineVersion:row.engine_version,adapterType:row.adapter_type,adapterVersion:row.adapter_version,taskId:row.task_id,stepId:row.step_id,sequence:row.sequence,parentCheckpointId:row.parent_checkpoint_id,createdAt:row.created_at,compatibility,payloadSha256:row.payload_sha256};
}
export async function handleShadowEnvironmentRequest(request:Request,db:D1Database,workspaceId:string,userId:string,respond:JsonResponder,origin?:string|null):Promise<Response|null>{
 const url=new URL(request.url);
 if(url.pathname==="/v1/shadow/environments"&&request.method==="GET"){
  try{const rows=await db.prepare("SELECT id,name,status,runtime_type,host_node_id,created_at,updated_at,last_active_at FROM shadow_environments WHERE workspace_id=? AND owner_id=? ORDER BY created_at DESC LIMIT 50").bind(workspaceId,userId).all<{id:string;name:string;status:string;runtime_type:string;host_node_id:string|null;created_at:string;updated_at:string;last_active_at:string|null}>();
   return respond({environments:(rows.results??[]).map(r=>({id:r.id,name:r.name,status:r.status,runtimeType:r.runtime_type,hostNodeId:r.host_node_id,createdAt:r.created_at,updatedAt:r.updated_at,lastActiveAt:r.last_active_at,executionReady:r.status==="ready"&&r.host_node_id!==null})),limits:{maxActive:MAX_ACTIVE_ENVIRONMENTS,stateItemBytes:MAX_STATE_BYTES,maxStateItems:MAX_STATE_ITEMS,checkpointsPerEnvironment:MAX_CHECKPOINTS},runtimeAvailable:false},200,origin);
  }catch{return respond({error:"SHADOW_ENVIRONMENT_LIST_FAILED"},503,origin);}
 }
 if(url.pathname==="/v1/shadow/environments"&&request.method==="POST"){
  let body:Record<string,unknown>;try{const raw=await request.text();if(byteLength(raw)>2048)return respond({error:"ENVIRONMENT_REQUEST_TOO_LARGE"},413,origin);const p:unknown=JSON.parse(raw);if(!p||typeof p!=="object"||Array.isArray(p))return respond({error:"INVALID_JSON"},400,origin);body=p as Record<string,unknown>;}catch{return respond({error:"INVALID_JSON"},400,origin);}
  const name=typeof body.name==="string"?body.name.trim():"";if(!name||name.length>60)return respond({error:"INVALID_ENVIRONMENT_NAME"},400,origin);
  try{const id=crypto.randomUUID();const inserted=await db.prepare("INSERT INTO shadow_environments (id,workspace_id,owner_id,name,status,runtime_type,config_json) SELECT ?,?,?,?,'waiting_for_host','isolated_browser','{}' WHERE (SELECT COUNT(*) FROM shadow_environments WHERE workspace_id=? AND status IN ('waiting_for_host','provisioning','ready')) < ?").bind(id,workspaceId,userId,name,workspaceId,MAX_ACTIVE_ENVIRONMENTS).run();
   if(inserted.meta.changes!==1)return respond({error:"SHADOW_ENVIRONMENT_LIMIT_REACHED",maxActive:MAX_ACTIVE_ENVIRONMENTS},429,origin);
   return respond({environment:{id,name,status:"waiting_for_host",runtimeType:"isolated_browser",hostNodeId:null,executionReady:false},message:"Environment record created. No browser host is deployed yet."},201,origin);
  }catch{return respond({error:"SHADOW_ENVIRONMENT_CREATE_FAILED"},503,origin);}
 }
 const match=url.pathname.match(/^\/v1\/shadow\/environments\/([a-f0-9-]{36})(?:\/(state|checkpoints)(?:\/([a-f0-9-]{36}))?)?$/i);
 if(!match)return null;
 const environmentId=match[1],kind=match[2]??"",checkpointId=match[3]??null,isState=kind==="state",isCheckpoints=kind==="checkpoints";
 const env=await db.prepare("SELECT id,status FROM shadow_environments WHERE id=? AND workspace_id=? AND owner_id=? LIMIT 1").bind(environmentId,workspaceId,userId).first<{id:string;status:string}>();
 if(!env)return respond({error:"SHADOW_ENVIRONMENT_NOT_FOUND"},404,origin);

 if(isCheckpoints&&request.method==="POST"&&!checkpointId){
  let body:Record<string,unknown>;try{const raw=await request.text();if(byteLength(raw)>56*1024)return respond({error:"CHECKPOINT_REQUEST_TOO_LARGE"},413,origin);const p:unknown=JSON.parse(raw);if(!p||typeof p!=="object"||Array.isArray(p))return respond({error:"INVALID_JSON"},400,origin);body=p as Record<string,unknown>;}catch{return respond({error:"INVALID_JSON"},400,origin);}
  if(!isCheckpointAdapterType(body.adapterType)||!isValidSemver(body.adapterVersion))return respond({error:"INVALID_CHECKPOINT_ADAPTER"},400,origin);
  if(typeof body.idempotencyKey!=="string"||!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,119}$/.test(body.idempotencyKey))return respond({error:"INVALID_IDEMPOTENCY_KEY"},400,origin);
  if(!Number.isSafeInteger(body.expectedLatestSequence)||(body.expectedLatestSequence as number)<0)return respond({error:"INVALID_EXPECTED_SEQUENCE"},400,origin);
  const expectedLatestSequence=body.expectedLatestSequence as number;
  const taskId=body.taskId??null,stepId=body.stepId??null;
  if((taskId!==null&&!isValidCheckpointId(taskId))||(stepId!==null&&!isValidCheckpointId(stepId)))return respond({error:"INVALID_TASK_OR_STEP_ID"},400,origin);
  const compatibility=validateCompatibility(body.compatibility??{});if(!compatibility)return respond({error:"INVALID_COMPATIBILITY_METADATA"},400,origin);
  const payloadJson=serializeCheckpointPayload(body.payload);if(payloadJson===null)return respond({error:"UNSAFE_OR_OVERSIZED_CHECKPOINT_PAYLOAD",maxBytes:48*1024},413,origin);
  const digest=await sha256Hex(payloadJson);
  try{
   const prior=await db.prepare("SELECT id,adapter_type,adapter_version,task_id,step_id,payload_sha256,compatibility_json,sequence,created_at FROM universal_checkpoints WHERE environment_id=? AND idempotency_key=? LIMIT 1").bind(environmentId,body.idempotencyKey).first<{id:string;adapter_type:string;adapter_version:string;task_id:string|null;step_id:string|null;payload_sha256:string;compatibility_json:string;sequence:number;created_at:string}>();
   if(prior){
    const sameRequest=prior.payload_sha256===digest&&prior.adapter_type===body.adapterType&&prior.adapter_version===body.adapterVersion&&prior.task_id===taskId&&prior.step_id===stepId&&prior.compatibility_json===JSON.stringify(compatibility);
    if(!sameRequest)return respond({error:"IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST"},409,origin);
    return respond({saved:true,replayed:true,id:prior.id,sequence:prior.sequence,createdAt:prior.created_at,payloadSha256:digest},200,origin);
   }
   const latest=await db.prepare("SELECT id,sequence FROM universal_checkpoints WHERE environment_id=? ORDER BY sequence DESC LIMIT 1").bind(environmentId).first<{id:string;sequence:number}>();
   const latestSeq=Number(latest?.sequence??0);if(latestSeq!==body.expectedLatestSequence)return respond({error:"CHECKPOINT_SEQUENCE_CONFLICT",latestSequence:latestSeq},409,origin);
   const count=await db.prepare("SELECT COUNT(*) AS total FROM universal_checkpoints WHERE environment_id=?").bind(environmentId).first<{total:number}>();
   if(Number(count?.total??0)>=MAX_CHECKPOINTS)return respond({error:"CHECKPOINT_RETENTION_LIMIT_REACHED",maxCheckpoints:MAX_CHECKPOINTS},429,origin);
   const id=crypto.randomUUID(),sequence=latestSeq+1;
   const inserted=await db.prepare("INSERT INTO universal_checkpoints (id,workspace_id,owner_id,environment_id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,idempotency_key,task_id,step_id,payload_json,payload_sha256,compatibility_json) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COALESCE(MAX(sequence),0) FROM universal_checkpoints WHERE environment_id=?)=? AND (SELECT COUNT(*) FROM universal_checkpoints WHERE environment_id=?) < ?").bind(id,workspaceId,userId,environmentId,body.adapterType,body.adapterVersion,CHECKPOINT_ENGINE_VERSION,CHECKPOINT_SCHEMA_VERSION,sequence,latest?.id??null,body.idempotencyKey,taskId,stepId,payloadJson,digest,JSON.stringify(compatibility),environmentId,expectedLatestSequence,environmentId,MAX_CHECKPOINTS).run();
   if(inserted.meta.changes!==1){
    const [current,total]=await Promise.all([
     db.prepare("SELECT COALESCE(MAX(sequence),0) AS sequence FROM universal_checkpoints WHERE environment_id=?").bind(environmentId).first<{sequence:number}>(),
     db.prepare("SELECT COUNT(*) AS total FROM universal_checkpoints WHERE environment_id=?").bind(environmentId).first<{total:number}>(),
    ]);
    if(Number(total?.total??0)>=MAX_CHECKPOINTS)return respond({error:"CHECKPOINT_RETENTION_LIMIT_REACHED",maxCheckpoints:MAX_CHECKPOINTS},429,origin);
    return respond({error:"CHECKPOINT_SEQUENCE_CONFLICT",latestSequence:Number(current?.sequence??0)},409,origin);
   }
   const saved=await db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_json,payload_sha256,compatibility_json,created_at FROM universal_checkpoints WHERE id=? AND workspace_id=? AND owner_id=?").bind(id,workspaceId,userId).first<CheckpointRow>();
   if(!saved)return respond({error:"CHECKPOINT_SAVE_UNCONFIRMED"},503,origin);
   return respond({saved:true,replayed:false,id,sequence,manifest:manifest(saved)},201,origin);
  }catch{
   try{
    const replay=await db.prepare("SELECT id,adapter_type,adapter_version,task_id,step_id,payload_sha256,compatibility_json,sequence,created_at FROM universal_checkpoints WHERE environment_id=? AND idempotency_key=? LIMIT 1").bind(environmentId,body.idempotencyKey).first<{id:string;adapter_type:string;adapter_version:string;task_id:string|null;step_id:string|null;payload_sha256:string;compatibility_json:string;sequence:number;created_at:string}>();
    if(replay){
     const sameRequest=replay.payload_sha256===digest&&replay.adapter_type===body.adapterType&&replay.adapter_version===body.adapterVersion&&replay.task_id===taskId&&replay.step_id===stepId&&replay.compatibility_json===JSON.stringify(compatibility);
     if(!sameRequest)return respond({error:"IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST"},409,origin);
     return respond({saved:true,replayed:true,id:replay.id,sequence:replay.sequence,createdAt:replay.created_at,payloadSha256:digest},200,origin);
    }
    const current=await db.prepare("SELECT COALESCE(MAX(sequence),0) AS sequence FROM universal_checkpoints WHERE environment_id=?").bind(environmentId).first<{sequence:number}>();
    return respond({error:"CHECKPOINT_SEQUENCE_CONFLICT",latestSequence:Number(current?.sequence??0)},409,origin);
   }catch{return respond({error:"CHECKPOINT_SAVE_FAILED"},503,origin);}
  }
 }
 if(isCheckpoints&&request.method==="GET"&&!checkpointId){
  try{const raw=Number(url.searchParams.get("limit")??"50"),limit=Number.isFinite(raw)?Math.min(100,Math.max(1,Math.floor(raw))):50;
   const rows=await db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_sha256,compatibility_json,created_at FROM universal_checkpoints WHERE environment_id=? AND workspace_id=? AND owner_id=? ORDER BY sequence DESC LIMIT ?").bind(environmentId,workspaceId,userId,limit).all<Omit<CheckpointRow,"payload_json">>();
   return respond({checkpoints:(rows.results??[]).map(r=>({id:r.id,manifest:manifest({...r,payload_json:""})}))},200,origin);
  }catch{return respond({error:"CHECKPOINT_LIST_FAILED"},503,origin);}
 }
 if(isCheckpoints&&request.method==="GET"&&checkpointId){
  try{const row=await db.prepare("SELECT id,adapter_type,adapter_version,engine_version,schema_version,sequence,parent_checkpoint_id,task_id,step_id,payload_json,payload_sha256,compatibility_json,created_at FROM universal_checkpoints WHERE id=? AND environment_id=? AND workspace_id=? AND owner_id=? LIMIT 1").bind(checkpointId,environmentId,workspaceId,userId).first<CheckpointRow>();
   if(!row)return respond({error:"CHECKPOINT_NOT_FOUND"},404,origin);
   if(await sha256Hex(row.payload_json)!==row.payload_sha256)return respond({error:"CHECKPOINT_INTEGRITY_FAILURE",id:row.id},409,origin);
   let payload:unknown;try{payload=JSON.parse(row.payload_json);}catch{return respond({error:"CHECKPOINT_PAYLOAD_CORRUPT"},409,origin);}
   return respond({id:row.id,verified:true,manifest:manifest(row),payload},200,origin);
  }catch{return respond({error:"CHECKPOINT_READ_FAILED"},503,origin);}
 }
 if(isState&&request.method==="GET"){
  try{const rows=await db.prepare("SELECT state_key,state_json,revision,updated_at FROM shadow_environment_state WHERE environment_id=? AND workspace_id=? ORDER BY state_key ASC LIMIT 100").bind(environmentId,workspaceId).all<{state_key:string;state_json:string;revision:number;updated_at:string}>();
   return respond({items:(rows.results??[]).map(r=>{let value:unknown=null;try{value=JSON.parse(r.state_json);}catch{}return{key:r.state_key,value,revision:r.revision,updatedAt:r.updated_at};})},200,origin);
  }catch{return respond({error:"SHADOW_STATE_READ_FAILED"},503,origin);}
 }
 if(isState&&request.method==="PUT"){
  let body:Record<string,unknown>;try{const raw=await request.text();if(byteLength(raw)>MAX_STATE_BYTES+1024)return respond({error:"STATE_VALUE_TOO_LARGE_OR_INVALID",maxBytes:MAX_STATE_BYTES},413,origin);const p:unknown=JSON.parse(raw);if(!p||typeof p!=="object"||Array.isArray(p))return respond({error:"INVALID_JSON"},400,origin);body=p as Record<string,unknown>;}catch{return respond({error:"INVALID_JSON"},400,origin);}
  if(!isValidShadowStateKey(body.key))return respond({error:"INVALID_STATE_KEY"},400,origin);
  const serialized=serializeShadowState(body.value);if(serialized===null)return respond({error:"STATE_VALUE_TOO_LARGE_OR_INVALID",maxBytes:MAX_STATE_BYTES},413,origin);
  try{
   const savedResult=await db.prepare("INSERT INTO shadow_environment_state (environment_id,workspace_id,state_key,state_json,revision) SELECT ?,?,?,?,1 WHERE EXISTS (SELECT 1 FROM shadow_environment_state WHERE environment_id=? AND state_key=?) OR (SELECT COUNT(*) FROM shadow_environment_state WHERE environment_id=?) < ? ON CONFLICT(environment_id,state_key) DO UPDATE SET state_json=excluded.state_json,revision=shadow_environment_state.revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')").bind(environmentId,workspaceId,body.key,serialized,environmentId,body.key,environmentId,MAX_STATE_ITEMS).run();
   if(savedResult.meta.changes!==1)return respond({error:"SHADOW_STATE_ITEM_LIMIT_REACHED",maxItems:MAX_STATE_ITEMS},429,origin);
   await db.prepare("UPDATE shadow_environments SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),last_active_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=?").bind(environmentId,workspaceId).run();
   const saved=await db.prepare("SELECT revision,updated_at FROM shadow_environment_state WHERE environment_id=? AND state_key=?").bind(environmentId,body.key).first<{revision:number;updated_at:string}>();
   return respond({saved:true,key:body.key,revision:saved?.revision??1,updatedAt:saved?.updated_at??null},200,origin);
  }catch{return respond({error:"SHADOW_STATE_WRITE_FAILED"},503,origin);}
 }
 if(!isState&&!isCheckpoints&&request.method==="DELETE"){
  try{await db.prepare("UPDATE shadow_environments SET status='stopped',host_node_id=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND owner_id=?").bind(environmentId,workspaceId,userId).run();return respond({id:environmentId,status:"stopped"},200,origin);}catch{return respond({error:"SHADOW_ENVIRONMENT_STOP_FAILED"},503,origin);}
 }
 if(!isState&&!isCheckpoints&&request.method==="GET")return respond({id:env.id,status:env.status,executionReady:false},200,origin);
 return respond({error:"METHOD_NOT_ALLOWED"},405,origin);
}
