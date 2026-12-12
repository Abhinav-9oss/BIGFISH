type JsonResponder = (body: unknown, status?: number, origin?: string | null) => Response;

const MAX_ACTIVE_ENVIRONMENTS = 5;
const MAX_STATE_BYTES = 32 * 1024;
const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function isValidShadowStateKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

function containsSensitiveKey(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.some((item) => containsSensitiveKey(item, depth + 1));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([key, child]) =>
    /password|cookie|token|secret|authorization|credential|private.?key|session/i.test(key)
      || containsSensitiveKey(child, depth + 1));
}

export function serializeShadowState(value: unknown): string | null {
  if (containsSensitiveKey(value)) return null;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || byteLength(serialized) > MAX_STATE_BYTES) return null;
    return serialized;
  } catch {
    return null;
  }
}

export async function handleShadowEnvironmentRequest(
  request: Request,
  db: D1Database,
  workspaceId: string,
  userId: string,
  respond: JsonResponder,
  origin?: string | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/v1/shadow/environments" && request.method === "GET") {
    try {
      const rows = await db.prepare(
        "SELECT id,name,status,runtime_type,host_node_id,created_at,updated_at,last_active_at FROM shadow_environments WHERE workspace_id=? ORDER BY created_at DESC LIMIT 50",
      ).bind(workspaceId).all<{
        id:string;name:string;status:string;runtime_type:string;host_node_id:string|null;
        created_at:string;updated_at:string;last_active_at:string|null;
      }>();
      return respond({
        environments: (rows.results ?? []).map((row) => ({
          id:row.id,name:row.name,status:row.status,runtimeType:row.runtime_type,
          hostNodeId:row.host_node_id,createdAt:row.created_at,updatedAt:row.updated_at,
          lastActiveAt:row.last_active_at,
          executionReady: row.status === "ready" && row.host_node_id !== null,
        })),
        limits: { maxActive: MAX_ACTIVE_ENVIRONMENTS, stateItemBytes: MAX_STATE_BYTES },
        runtimeAvailable: false,
      },200,origin);
    } catch { return respond({error:"SHADOW_ENVIRONMENT_LIST_FAILED"},503,origin); }
  }

  if (url.pathname === "/v1/shadow/environments" && request.method === "POST") {
    let body: Record<string,unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return respond({error:"INVALID_JSON"},400,origin);
      body = parsed as Record<string,unknown>;
    } catch { return respond({error:"INVALID_JSON"},400,origin); }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 60) return respond({error:"INVALID_ENVIRONMENT_NAME"},400,origin);
    try {
      const active = await db.prepare(
        "SELECT COUNT(*) AS total FROM shadow_environments WHERE workspace_id=? AND status IN ('waiting_for_host','provisioning','ready')",
      ).bind(workspaceId).first<{total:number}>();
      if (Number(active?.total ?? 0) >= MAX_ACTIVE_ENVIRONMENTS) {
        return respond({error:"SHADOW_ENVIRONMENT_LIMIT_REACHED",maxActive:MAX_ACTIVE_ENVIRONMENTS},429,origin);
      }
      const id = crypto.randomUUID();
      await db.prepare(
        "INSERT INTO shadow_environments (id,workspace_id,owner_id,name,status,runtime_type,config_json) VALUES (?,?,?,?,'waiting_for_host','isolated_browser','{}')",
      ).bind(id,workspaceId,userId,name).run();
      return respond({
        environment:{id,name,status:"waiting_for_host",runtimeType:"isolated_browser",hostNodeId:null,executionReady:false},
        message:"Environment record created. An independent browser host is not deployed yet; no browser is claimed to be running.",
      },201,origin);
    } catch { return respond({error:"SHADOW_ENVIRONMENT_CREATE_FAILED"},503,origin); }
  }

  const match = url.pathname.match(/^\/v1\/shadow\/environments\/([a-f0-9-]{36})(?:\/(state))?$/i);
  if (!match) return null;
  const environmentId = match[1];
  const isStateRoute = match[2] === "state";
  const environment = await db.prepare(
    "SELECT id,status FROM shadow_environments WHERE id=? AND workspace_id=? AND owner_id=? LIMIT 1",
  ).bind(environmentId,workspaceId,userId).first<{id:string;status:string}>();
  if (!environment) return respond({error:"SHADOW_ENVIRONMENT_NOT_FOUND"},404,origin);

  if (isStateRoute && request.method === "GET") {
    try {
      const rows = await db.prepare(
        "SELECT state_key,state_json,revision,updated_at FROM shadow_environment_state WHERE environment_id=? AND workspace_id=? ORDER BY state_key ASC LIMIT 100",
      ).bind(environmentId,workspaceId).all<{state_key:string;state_json:string;revision:number;updated_at:string}>();
      return respond({items:(rows.results??[]).map((row)=>{
        let value:unknown=null;try{value=JSON.parse(row.state_json);}catch{/* invalid persisted JSON is reported as null */}
        return {key:row.state_key,value,revision:row.revision,updatedAt:row.updated_at};
      })},200,origin);
    } catch { return respond({error:"SHADOW_STATE_READ_FAILED"},503,origin); }
  }

  if (isStateRoute && request.method === "PUT") {
    let body:Record<string,unknown>;
    try {
      const parsed:unknown=await request.json();
      if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))return respond({error:"INVALID_JSON"},400,origin);
      body=parsed as Record<string,unknown>;
    } catch { return respond({error:"INVALID_JSON"},400,origin); }
    if(!isValidShadowStateKey(body.key))return respond({error:"INVALID_STATE_KEY"},400,origin);
    const serialized=serializeShadowState(body.value);
    if(serialized===null)return respond({error:"STATE_VALUE_TOO_LARGE_OR_INVALID",maxBytes:MAX_STATE_BYTES},413,origin);
    try {
      const existing=await db.prepare("SELECT revision FROM shadow_environment_state WHERE environment_id=? AND state_key=?").bind(environmentId,body.key).first<{revision:number}>();
      if(!existing){
        const count=await db.prepare("SELECT COUNT(*) AS total FROM shadow_environment_state WHERE environment_id=?").bind(environmentId).first<{total:number}>();
        if(Number(count?.total??0)>=100)return respond({error:"SHADOW_STATE_ITEM_LIMIT_REACHED",maxItems:100},429,origin);
      }
      await db.prepare(
        "INSERT INTO shadow_environment_state (environment_id,workspace_id,state_key,state_json,revision) VALUES (?,?,?,?,1) ON CONFLICT(environment_id,state_key) DO UPDATE SET state_json=excluded.state_json,revision=shadow_environment_state.revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      ).bind(environmentId,workspaceId,body.key,serialized).run();
      await db.prepare("UPDATE shadow_environments SET updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),last_active_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=?").bind(environmentId,workspaceId).run();
      const saved=await db.prepare("SELECT revision,updated_at FROM shadow_environment_state WHERE environment_id=? AND state_key=?").bind(environmentId,body.key).first<{revision:number;updated_at:string}>();
      return respond({saved:true,key:body.key,revision:saved?.revision??1,updatedAt:saved?.updated_at??null},200,origin);
    } catch { return respond({error:"SHADOW_STATE_WRITE_FAILED"},503,origin); }
  }

  if (!isStateRoute && request.method === "POST" && url.pathname.endsWith("/stop")) {
    // This route is intentionally handled by the explicit stop endpoint below.
    return respond({error:"INVALID_ENVIRONMENT_ACTION"},400,origin);
  }
  if (!isStateRoute && request.method === "DELETE") {
    try {
      await db.prepare(
        "UPDATE shadow_environments SET status='stopped',host_node_id=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND owner_id=?",
      ).bind(environmentId,workspaceId,userId).run();
      return respond({id:environmentId,status:"stopped"},200,origin);
    } catch { return respond({error:"SHADOW_ENVIRONMENT_STOP_FAILED"},503,origin); }
  }
  if (!isStateRoute && request.method === "GET") {
    return respond({id:environment.id,status:environment.status,executionReady:false},200,origin);
  }
  return respond({error:"METHOD_NOT_ALLOWED"},405,origin);
}
