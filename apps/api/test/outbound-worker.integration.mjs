import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const temp = await mkdtemp(path.join(os.tmpdir(), "bigfish-worker-integration-"));
const persist = path.join(temp, "d1-state");
const token = "integration-test-worker-token-0123456789";
const workspaceId = "workspace_123";
const port = Number(process.env.BIGFISH_TEST_PORT || 8799);
const baseUrl = `http://127.0.0.1:${port}`;
const config = "apps/api/wrangler.toml";
let server;
let serverOutput = "";

function run(command, args) {
  return new Promise((resolve, reject) => {
    console.log("[integration] command start:", command, args.join(" "));
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, 90_000);
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (timedOut) reject(new Error(command + " " + args.join(" ") + " timed out after 90 seconds\\n" + stdout + "\\n" + stderr));
      else if (code === 0) { console.log("[integration] command complete:", command, args.join(" ")); resolve({ stdout, stderr }); }
      else reject(new Error(command + " " + args.join(" ") + " failed (" + code + ")\\n" + stdout + "\\n" + stderr));
    });
  });
}

function wrangler(args) {
  const executable = process.platform === "win32" ? "npx.cmd" : "npx";
  return run(executable, ["wrangler", ...args]);
}

async function executeSql(sql, name) {
  const file = path.join(temp, name);
  await writeFile(file, sql, "utf8");
  await wrangler([
    "d1", "execute", "bigfish-db", "--local",
    "--persist-to", persist, "--config", config, "--file", file, "--yes",
  ]);
}

async function request(url, options = {}, timeoutMs = 15_000) {
  console.log("[integration] HTTP start:", options.method ?? "GET", new URL(url).pathname);
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  console.log("[integration] HTTP complete:", options.method ?? "GET", new URL(url).pathname, response.status);
  return response;
}

function headers(overrides = {}) {
  return {
    Authorization: `Bearer ${token}`,
    "X-BIGFISH-Worker-ID": "node-integration-01",
    "X-BIGFISH-Workspace-ID": workspaceId,
    "Content-Type": "application/json",
    ...overrides,
  };
}

async function post(action, body, extraHeaders = {}) {
  return request(`${baseUrl}/v1/worker/${action}`, {
    method: "POST",
    headers: headers(extraHeaders),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function waitForServer() {
  const deadline = Date.now() + 45_000;
  let lastError;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error("Wrangler dev exited before becoming ready");
    try {
      const response = await request(`${baseUrl}/health`, {}, 3_000);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Wrangler dev did not become ready: ${String(lastError ?? "timeout")}`);
}

try {
  const legacyMigrationNames = [
    "0001_initial.sql",
    "0002_global_chat.sql",
    "0002_memory_governance.sql",
    "0003_usage_budgets_and_reservations.sql",
    "0004_task_execution_state.sql",
  ];
  const baseline = (await Promise.all(legacyMigrationNames.map((name) =>
    readFile(path.join(root, "apps/api/migrations", name), "utf8"),
  ))).join("\n").replace(/^PRAGMA foreign_keys\s*=\s*ON;\s*/im, "");
  await executeSql(baseline, "baseline.sql");

  // Apply the same production Agent OS migrations configured for the Worker.
  await wrangler([
    "d1", "migrations", "apply", "bigfish-db", "--local",
    "--persist-to", persist, "--config", config, "--force",
  ]);

  await executeSql(`
    INSERT INTO workspaces (id,name) VALUES
      ('workspace_123','Integration workspace'),
      ('workspace_other','Isolation workspace');
    INSERT INTO agents (id,workspace_id,name,description,role,configuration_json,status)
      VALUES ('agent_123','workspace_123','Integration agent','Test agent','worker','{}','active');
    INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority)
      VALUES
        ('task-checkpoint-001','workspace_123','agent_123','Checkpoint lifecycle','{"instructions":"exercise checkpoint lifecycle"}',1),
        ('task-expired-002','workspace_123','agent_123','Expired lease','{"instructions":"exercise expired lease"}',2),
        ('task-fail-retry-003','workspace_123','agent_123','Failure retry','{"instructions":"exercise retry"}',3),
        ('task-expired-heartbeat-005','workspace_123','agent_123','Expired heartbeat','{}',4),
        ('task-expired-checkpoint-006','workspace_123','agent_123','Expired checkpoint','{}',5),
        ('task-expired-fail-007','workspace_123','agent_123','Expired failure','{}',6),
        ('task-other-space-004','workspace_other','agent_123','Other workspace task','{}',1);
  `, "seed.sql");

  const executable = process.platform === "win32" ? "npx.cmd" : "npx";
  server = spawn(executable, [
    "wrangler", "dev", "--local", "--persist-to", persist,
    "--config", config, "--port", String(port),
    "--var", `WORKER_AGENT_TOKEN:${token}`,
    "--var", `WORKER_AGENT_WORKSPACE_ID:${workspaceId}`,
  ], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    // Wrangler starts workerd/esbuild children. Give the process tree its own
    // group so CI can terminate every descendant and close inherited pipes.
    detached: process.platform !== "win32",
  });
  server.stdout.on("data", (chunk) => { serverOutput += chunk; });
  server.stderr.on("data", (chunk) => { serverOutput += chunk; });
  await waitForServer();
  console.log("[integration] Wrangler dev server ready");

  const noAuth = await request(`${baseUrl}/v1/worker/claim`, { method: "POST" });
  assert.equal(noAuth.status, 401, "missing worker token must be rejected");

  const wrongToken = await post("claim", undefined, { Authorization: "Bearer " + "z".repeat(48) });
  assert.equal(wrongToken.status, 401, "incorrect worker token must be rejected");

  const wrongWorkspace = await post("claim", undefined, { "X-BIGFISH-Workspace-ID": "workspace_other" });
  assert.equal(wrongWorkspace.status, 403, "worker must not cross its configured workspace boundary");

  const invalidWorker = await post("claim", undefined, { "X-BIGFISH-Worker-ID": "x" });
  assert.equal(invalidWorker.status, 400, "invalid worker identifiers must be rejected");

  const wrongMethod = await request(`${baseUrl}/v1/worker/claim`, { headers: headers() });
  assert.equal(wrongMethod.status, 405, "worker actions must reject non-POST requests");

  const malformedJson = await request(`${baseUrl}/v1/worker/heartbeat`, {
    method: "POST",
    headers: headers(),
    body: "{",
  });
  assert.equal(malformedJson.status, 400, "malformed JSON bodies must be rejected");

  const claimResponse = await post("claim");
  assert.equal(claimResponse.status, 200);
  const firstClaim = (await claimResponse.json()).claim;
  assert.equal(firstClaim.task.id, "task-checkpoint-001", "claim must be workspace-scoped and priority ordered");
  assert.equal(firstClaim.agent.id, "agent_123");
  assert.ok(firstClaim.leaseToken);

  const lease = { taskId: firstClaim.task.id, leaseToken: firstClaim.leaseToken };
  const tooLargeBody = JSON.stringify({ ...lease, payload: "x".repeat(24_100) });
  const oversized = await request(`${baseUrl}/v1/worker/checkpoint`, {
    method: "POST",
    headers: headers({ "Content-Length": String(Buffer.byteLength(tooLargeBody)) }),
    body: tooLargeBody,
  });
  assert.equal(oversized.status, 400, "oversized request bodies must be rejected");

  const checkpointV1 = await post("checkpoint", {
    ...lease, expectedVersion: null, completedStepIds: ["model-output"], state: { content: "saved output" },
  });
  assert.equal(checkpointV1.status, 200);
  assert.equal((await checkpointV1.json()).version, 1);

  const checkpointV2 = await post("checkpoint", {
    ...lease, expectedVersion: 1, completedStepIds: ["model-output", "validated"], state: { content: "validated output" },
  });
  assert.equal(checkpointV2.status, 200);
  assert.equal((await checkpointV2.json()).version, 2);

  const staleCheckpoint = await post("checkpoint", {
    ...lease, expectedVersion: 1, completedStepIds: ["stale"], state: {},
  });
  assert.equal(staleCheckpoint.status, 409, "stale checkpoint versions must fail compare-and-swap");

  const oversizedCheckpoint = await post("checkpoint", {
    ...lease, expectedVersion: 2, completedStepIds: ["model-output"], state: { content: "x".repeat(17_000) },
  });
  assert.equal(oversizedCheckpoint.status, 413, "checkpoint state must respect the storage limit");

  const heartbeat = await post("heartbeat", lease);
  assert.equal(heartbeat.status, 200);
  assert.equal((await heartbeat.json()).renewed, true);

  const completed = await post("complete", {
    ...lease, content: "Integration task completed", modelId: "test-local-model",
  });
  assert.equal(completed.status, 200);
  assert.equal((await completed.json()).status, "succeeded");

  const expiredClaimResponse = await post("claim");
  assert.equal(expiredClaimResponse.status, 200);
  const expiredClaim = (await expiredClaimResponse.json()).claim;
  assert.equal(expiredClaim.task.id, "task-expired-002");
  await executeSql(
    "UPDATE tasks SET locked_until=datetime('now','-1 minute') WHERE id='task-expired-002' AND workspace_id='workspace_123';",
    "expire-lease.sql",
  );
  const afterExpiry = await post("complete", {
    taskId: expiredClaim.task.id, leaseToken: expiredClaim.leaseToken,
    content: "must not complete", modelId: "test-local-model",
  });
  assert.equal(afterExpiry.status, 409, "expired leases must not complete tasks");

  const retryClaimResponse = await post("claim");
  assert.equal(retryClaimResponse.status, 200);
  const retryClaim = (await retryClaimResponse.json()).claim;
  assert.equal(retryClaim.task.id, "task-fail-retry-003");
  const failed = await post("fail", {
    taskId: retryClaim.task.id, leaseToken: retryClaim.leaseToken, errorCode: "INTEGRATION_TEST_FAILURE",
  });
  assert.equal(failed.status, 200);
  assert.equal((await failed.json()).status, "retry_scheduled");

  const expiredHeartbeatClaimResponse = await post("claim");
  const expiredHeartbeatClaim = (await expiredHeartbeatClaimResponse.json()).claim;
  assert.equal(expiredHeartbeatClaim.task.id, "task-expired-heartbeat-005");
  await executeSql(
    "UPDATE tasks SET locked_until=datetime('now','-1 minute') WHERE id='task-expired-heartbeat-005' AND workspace_id='workspace_123';",
    "expire-heartbeat-lease.sql",
  );
  const expiredHeartbeat = await post("heartbeat", {
    taskId: expiredHeartbeatClaim.task.id, leaseToken: expiredHeartbeatClaim.leaseToken,
  });
  assert.equal(expiredHeartbeat.status, 409, "expired leases must not renew");

  const expiredCheckpointClaimResponse = await post("claim");
  const expiredCheckpointClaim = (await expiredCheckpointClaimResponse.json()).claim;
  assert.equal(expiredCheckpointClaim.task.id, "task-expired-checkpoint-006");
  await executeSql(
    "UPDATE tasks SET locked_until=datetime('now','-1 minute') WHERE id='task-expired-checkpoint-006' AND workspace_id='workspace_123';",
    "expire-checkpoint-lease.sql",
  );
  const expiredCheckpoint = await post("checkpoint", {
    taskId: expiredCheckpointClaim.task.id,
    leaseToken: expiredCheckpointClaim.leaseToken,
    expectedVersion: null,
    completedStepIds: ["model-output"],
    state: { content: "must not save" },
  });
  assert.equal(expiredCheckpoint.status, 409, "expired leases must not write checkpoints");

  const expiredFailClaimResponse = await post("claim");
  const expiredFailClaim = (await expiredFailClaimResponse.json()).claim;
  assert.equal(expiredFailClaim.task.id, "task-expired-fail-007");
  await executeSql(
    "UPDATE tasks SET locked_until=datetime('now','-1 minute') WHERE id='task-expired-fail-007' AND workspace_id='workspace_123';",
    "expire-fail-lease.sql",
  );
  const expiredFailure = await post("fail", {
    taskId: expiredFailClaim.task.id,
    leaseToken: expiredFailClaim.leaseToken,
    errorCode: "MUST_NOT_FAIL_EXPIRED_TASK",
  });
  assert.equal(expiredFailure.status, 409, "expired leases must not fail or reschedule tasks");

  const noMoreTasks = await post("claim");
  assert.equal(noMoreTasks.status, 200);
  assert.equal((await noMoreTasks.json()).claim, null, "other workspaces and delayed retries must not leak into claims");

  console.log("PASS: real local D1-backed Worker endpoint integration");
  console.log("PASS: token authentication, workspace isolation, method and identifier validation");
  console.log("PASS: bounded request bodies, checkpoint size limits and compare-and-swap versions");
  console.log("PASS: heartbeat, completion, expired-lease rejection and retry scheduling");
} catch (error) {
  console.error(error);
  if (server) console.error("Wrangler output:\n" + serverOutput);
  process.exitCode = 1;
} finally {
  if (server) {
    const signalServerTree = (signal) => {
      try {
        if (process.platform !== "win32" && server.pid) process.kill(-server.pid, signal);
        else if (server.exitCode === null) server.kill(signal);
      } catch (error) {
        if (error?.code !== "ESRCH") console.error("[integration] server cleanup signal failed:", error);
      }
    };
    // Signal the group even if Wrangler's parent has already exited: workerd
    // or esbuild may still be alive and holding inherited stdout/stderr pipes.
    signalServerTree("SIGTERM");
    if (server.exitCode === null || !server.stdout?.destroyed || !server.stderr?.destroyed) {
      await new Promise((resolve) => {
        const timeout = setTimeout(resolve, 3_000);
        server.once("close", () => { clearTimeout(timeout); resolve(); });
      });
    }
    // Ensure no descendant survives the grace period, then release our pipe handles.
    signalServerTree("SIGKILL");
    server.stdout?.destroy();
    server.stderr?.destroy();
    if (server.exitCode === null) server.kill("SIGKILL");
  }
  await rm(temp, { recursive: true, force: true });
}
