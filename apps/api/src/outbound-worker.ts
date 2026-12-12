import { D1TaskStore, type ClaimedTask } from "./task-store.js";

interface OutboundWorkerEnv {
  DB: D1Database;
  WORKER_AGENT_TOKEN?: string;
  WORKER_AGENT_WORKSPACE_ID?: string;
}

type WorkerAction = "claim" | "heartbeat" | "checkpoint" | "complete" | "fail";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  },
});

async function constantTimeTokenMatch(expected: string, supplied: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await request.text();
    if (raw.length > 24000) return null;
    const value: unknown = JSON.parse(raw || "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

async function leasedTask(
  db: D1Database,
  workspaceId: string,
  taskId: string,
  leaseToken: string,
): Promise<ClaimedTask | null> {
  return db.prepare(
    "SELECT id,workspace_id,agent_id,title,input_json,attempt_count,max_attempts,worker_id,delegation_depth,parent_task_id " +
    "FROM tasks WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND locked_until>datetime('now') LIMIT 1",
  ).bind(taskId, workspaceId, leaseToken).first<ClaimedTask>();
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value) as unknown; } catch { return {}; }
}

export async function handleOutboundWorkerRequest(
  request: Request,
  env: OutboundWorkerEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/v1\/worker\/(claim|heartbeat|checkpoint|complete|fail)$/);
  if (!match) return null;
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
  const expectedToken = env.WORKER_AGENT_TOKEN?.trim() ?? "";
  const workspaceId = env.WORKER_AGENT_WORKSPACE_ID?.trim() ?? "";
  if (expectedToken.length < 32 || !workspaceId) {
    return json({ error: "WORKER_AGENT_NOT_CONFIGURED" }, 503);
  }
  const authorization = request.headers.get("Authorization") ?? "";
  const suppliedToken = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : "";
  if (!suppliedToken || suppliedToken.length > 512 ||
      !(await constantTimeTokenMatch(expectedToken, suppliedToken))) {
    return json({ error: "UNAUTHORIZED" }, 401);
  }
  const workerId = request.headers.get("X-BIGFISH-Worker-ID") ?? "";
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(workerId)) return json({ error: "INVALID_WORKER_ID" }, 400);
  const action = match[1] as WorkerAction;

  if (action === "claim") {
    const store = new D1TaskStore(env.DB);
    try {
      const task = await store.claimNext(workspaceId, "outbound:" + workerId, 90);
      if (!task) return json({ claim: null });
      if (!task.agent_id) {
        await store.fail(task, "AGENT_REQUIRED");
        return json({ claim: null });
      }
      const agent = await env.DB.prepare(
        "SELECT id,name,description,role,status,configuration_json FROM agents WHERE id=? AND workspace_id=? AND status='active' LIMIT 1",
      ).bind(task.agent_id, workspaceId).first<{
        id:string; name:string; description:string; role:string; status:string; configuration_json:string;
      }>();
      if (!agent) {
        await store.fail(task, "AGENT_NOT_ACTIVE");
        return json({ claim: null });
      }
      const lease = await env.DB.prepare(
        "SELECT locked_until FROM tasks WHERE id=? AND workspace_id=? AND worker_id=?",
      ).bind(task.id, workspaceId, task.worker_id).first<{locked_until:string|null}>();
      const checkpointRow = await env.DB.prepare(
        "SELECT version,completed_step_ids_json,state_json,updated_at FROM runtime_checkpoints WHERE workspace_id=? AND task_id=? LIMIT 1",
      ).bind(workspaceId, task.id).first<{
        version:number; completed_step_ids_json:string; state_json:string; updated_at:string;
      }>();
      const config = parseJson(agent.configuration_json) as Record<string, unknown>;
      return json({
        claim: {
          task: {
            id: task.id, title: task.title, input: parseJson(task.input_json), attempt: task.attempt_count,
            maxAttempts: task.max_attempts, delegationDepth: task.delegation_depth,
          },
          leaseToken: task.worker_id,
          leaseSeconds: 90,
          expiresAt: lease?.locked_until ?? null,
          agent: {
            id: agent.id, name: agent.name, description: agent.description, role: agent.role,
            allowDelegation: config.allowDelegation === true && task.delegation_depth < 3,
          },
          checkpoint: checkpointRow ? {
            version: checkpointRow.version,
            completedStepIds: parseJson(checkpointRow.completed_step_ids_json),
            state: parseJson(checkpointRow.state_json),
            updatedAt: checkpointRow.updated_at,
          } : null,
        },
      });
    } catch {
      return json({ error: "WORKER_TASK_CLAIM_FAILED" }, 503);
    }
  }

  const body = await readBody(request);
  if (!body) return json({ error: "INVALID_JSON_OR_BODY_TOO_LARGE" }, 400);
  const taskId = typeof body.taskId === "string" ? body.taskId : "";
  const leaseToken = typeof body.leaseToken === "string" ? body.leaseToken : "";
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(taskId) || !leaseToken || leaseToken.length > 200) {
    return json({ error: "INVALID_TASK_LEASE" }, 400);
  }
  const task = await leasedTask(env.DB, workspaceId, taskId, leaseToken);
  if (!task) return json({ error: "TASK_LEASE_LOST" }, 409);

  if (action === "heartbeat") {
    const updated = await env.DB.prepare(
      "UPDATE tasks SET locked_until=datetime('now','+90 seconds'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND locked_until>datetime('now')",
    ).bind(taskId, workspaceId, leaseToken).run();
    return updated.meta.changes === 1 ? json({ renewed: true, leaseSeconds: 90 }) : json({ error: "TASK_LEASE_LOST" }, 409);
  }

  if (action === "checkpoint") {
    const expectedVersion = body.expectedVersion === null ? null : body.expectedVersion;
    if (expectedVersion !== null && (!Number.isInteger(expectedVersion) || Number(expectedVersion) < 1)) {
      return json({ error: "INVALID_CHECKPOINT_VERSION" }, 400);
    }
    const completedStepIds = body.completedStepIds;
    if (!Array.isArray(completedStepIds) || completedStepIds.length > 100 ||
        completedStepIds.some((value) => typeof value !== "string" || value.length < 1 || value.length > 100)) {
      return json({ error: "INVALID_CHECKPOINT_STEPS" }, 400);
    }
    let stateJson: string;
    try { stateJson = JSON.stringify(body.state ?? null); } catch { return json({ error: "INVALID_CHECKPOINT_STATE" }, 400); }
    const stepsJson = JSON.stringify(completedStepIds);
    if (stateJson.length > 16000 || stepsJson.length > 12000) return json({ error: "CHECKPOINT_TOO_LARGE" }, 413);
    const nextVersion = expectedVersion === null ? 1 : Number(expectedVersion) + 1;
    const now = new Date().toISOString();
    const result = expectedVersion === null
      ? await env.DB.prepare(
          "INSERT OR IGNORE INTO runtime_checkpoints (workspace_id,task_id,version,completed_step_ids_json,state_json,updated_at) " +
          "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND locked_until>datetime('now'))",
        ).bind(workspaceId, taskId, nextVersion, stepsJson, stateJson, now, taskId, workspaceId, leaseToken).run()
      : await env.DB.prepare(
          "UPDATE runtime_checkpoints SET version=?,completed_step_ids_json=?,state_json=?,updated_at=? " +
          "WHERE workspace_id=? AND task_id=? AND version=? AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND locked_until>datetime('now'))",
        ).bind(nextVersion, stepsJson, stateJson, now, workspaceId, taskId, Number(expectedVersion), taskId, workspaceId, leaseToken).run();
    if (result.meta.changes !== 1) return json({ error: "CHECKPOINT_VERSION_CONFLICT_OR_LEASE_LOST" }, 409);
    return json({ saved: true, version: nextVersion, updatedAt: now });
  }

  const store = new D1TaskStore(env.DB);
  if (action === "fail") {
    const errorCode = typeof body.errorCode === "string" ? body.errorCode.slice(0, 80) : "OUTBOUND_WORKER_FAILED";
    const status = await store.fail(task, errorCode);
    return json({ status }, status === "lease_lost" ? 409 : 200);
  }
  const content = typeof body.content === "string" ? body.content : "";
  const modelId = typeof body.modelId === "string" ? body.modelId.slice(0, 120) : "";
  if (!content.trim() || content.length > 12000 || !modelId) return json({ error: "INVALID_TASK_RESULT" }, 400);
  const completed = await store.complete(task, {
    content, delegatedTaskIds: [], providerId: "bigfish-outbound-worker",
    modelId, fallbackUsed: false,
  });
  return completed ? json({ status: "succeeded" }) : json({ error: "TASK_LEASE_LOST" }, 409);
}
