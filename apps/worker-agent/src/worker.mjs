const MAX_RESULT_CHARS = 12000;
const MAX_INPUT_CHARS = 12000;

function required(env, key) {
  const value = env[key]?.trim();
  if (!value) throw new Error("Missing required setting: " + key);
  return value;
}

function safeBaseUrl(value, label) {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new Error(label + " must use HTTPS (HTTP is allowed only on loopback)");
  }
  if (url.username || url.password || url.search || url.hash) throw new Error(label + " must not contain credentials, query, or fragment");
  return url.toString().replace(/\/$/, "");
}

function parseContent(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("MODEL_RESPONSE_EMPTY");
  return content.trim().slice(0, MAX_RESULT_CHARS);
}

export function createWorkerClient(env, fetchImpl = fetch) {
  const apiUrl = safeBaseUrl(required(env, "BIGFISH_API_URL"), "BIGFISH_API_URL");
  const runtimeUrl = safeBaseUrl(required(env, "LOCAL_RUNTIME_URL"), "LOCAL_RUNTIME_URL");
  const token = required(env, "BIGFISH_WORKER_TOKEN");
  const runtimeToken = required(env, "LOCAL_RUNTIME_TOKEN");
  const workspaceId = required(env, "BIGFISH_WORKSPACE_ID");
  const workerId = required(env, "BIGFISH_WORKER_ID");
  const modelId = required(env, "LOCAL_MODEL_ID");
  if (token.length < 32) throw new Error("BIGFISH_WORKER_TOKEN must be at least 32 characters");
  if (!/^[a-zA-Z0-9._-]{3,54}$/.test(workerId)) throw new Error("BIGFISH_WORKER_ID is invalid");

  async function api(path, body = {}, signal) {
    const response = await fetchImpl(apiUrl + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "X-BIGFISH-Worker-ID": workerId,
        "X-BIGFISH-Workspace-ID": workspaceId,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(10000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(typeof data.error === "string" ? data.error : "BIGFISH_API_ERROR");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  return {
    workspaceId, workerId, modelId,
    async claim() { return (await api("/v1/worker/claim")).claim ?? null; },
    async heartbeat(claim) {
      return api("/v1/worker/heartbeat", { taskId: claim.task.id, leaseToken: claim.leaseToken });
    },
    async saveCheckpoint(claim, expectedVersion, completedStepIds, state) {
      return api("/v1/worker/checkpoint", {
        taskId: claim.task.id, leaseToken: claim.leaseToken,
        expectedVersion, completedStepIds, state,
      });
    },
    async complete(claim, content) {
      return api("/v1/worker/complete", {
        taskId: claim.task.id, leaseToken: claim.leaseToken, content, modelId,
      });
    },
    async fail(claim, errorCode) {
      return api("/v1/worker/fail", { taskId: claim.task.id, leaseToken: claim.leaseToken, errorCode });
    },
    async infer(messages, signal) {
      const response = await fetchImpl(runtimeUrl + "/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + runtimeToken,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ model: modelId, messages, max_tokens: 1200, stream: false }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
      });
      if (!response.ok) throw new Error("MODEL_RUNTIME_HTTP_" + response.status);
      return parseContent(await response.json());
    },
  };
}

function buildMessages(claim) {
  const task = claim.task;
  const agent = claim.agent;
  const input = task.input && typeof task.input === "object" && !Array.isArray(task.input) ? task.input : {};
  const instructions = typeof input.instructions === "string"
    ? input.instructions
    : JSON.stringify(input);
  if (!instructions || instructions.length > MAX_INPUT_CHARS) throw new Error("TASK_INPUT_INVALID");
  return [
    {
      role: "system",
      content: [
        "You are a BIGFISH workspace agent.",
        "Role: " + agent.role,
        "Name: " + agent.name,
        "Purpose: " + agent.description,
        "Complete only the assigned task using the capabilities actually available.",
        "Do not claim to have used tools, accessed files, or performed external actions unless those actions were actually provided and executed.",
        "If information is missing, state the limitation clearly.",
      ].join("\n"),
    },
    { role: "user", content: "Task: " + task.title + "\n\nInstructions:\n" + instructions },
  ];
}

export async function runOnce(client, options = {}) {
  const logger = options.logger ?? (() => {});
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25000;
  const claim = await client.claim();
  if (!claim) return { status: "idle" };
  logger({ event: "worker.task.claimed", taskId: claim.task.id });

  let leaseLost = false;
  let heartbeatInFlight = false;
  const inferenceController = new AbortController();
  const shutdownSignal = options.signal;
  const abortForShutdown = () => inferenceController.abort();
  if (shutdownSignal?.aborted) abortForShutdown();
  else shutdownSignal?.addEventListener("abort", abortForShutdown, { once: true });
  const heartbeatTimer = setInterval(async () => {
    if (heartbeatInFlight || leaseLost) return;
    heartbeatInFlight = true;
    try {
      await client.heartbeat(claim);
    } catch {
      leaseLost = true;
      inferenceController.abort();
    } finally {
      heartbeatInFlight = false;
    }
  }, heartbeatIntervalMs);

  try {
    let content;
    const checkpoint = claim.checkpoint;
    const completedSteps = Array.isArray(checkpoint?.completedStepIds) ? checkpoint.completedStepIds : [];
    const checkpointState = checkpoint?.state && typeof checkpoint.state === "object" ? checkpoint.state : {};
    const checkpointVersion = Number.isInteger(checkpoint?.version) ? checkpoint.version : null;

    if (completedSteps.includes("model-output") &&
        typeof checkpointState.content === "string" &&
        checkpointState.content.trim()) {
      content = checkpointState.content;
      logger({ event: "worker.checkpoint.resumed", taskId: claim.task.id, version: checkpointVersion });
    } else {
      content = await client.infer(buildMessages(claim), inferenceController.signal);
      if (leaseLost) return { status: "lease_lost", taskId: claim.task.id };
      await client.saveCheckpoint(claim, checkpointVersion, ["model-output"], {
        phase: "inference_complete", content,
      });
    }

    if (leaseLost) return { status: "lease_lost", taskId: claim.task.id };
    const result = await client.complete(claim, content);
    logger({ event: "worker.task.completed", taskId: claim.task.id });
    return { status: "completed", taskId: claim.task.id, result };
  } catch (error) {
    if (leaseLost) return { status: "lease_lost", taskId: claim.task.id };
    if (shutdownSignal?.aborted) {
      try {
        const result = await client.fail(claim, "WORKER_SHUTDOWN");
        logger({ event: "worker.task.released", taskId: claim.task.id, result });
        return { status: "stopped", taskId: claim.task.id, result };
      } catch {
        return { status: "lease_lost", taskId: claim.task.id };
      }
    }
    const code = error instanceof Error ? error.message.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 80) : "WORKER_EXECUTION_FAILED";
    try {
      const result = await client.fail(claim, code);
      logger({ event: "worker.task.failed", taskId: claim.task.id, code, result });
      return { status: "failed", taskId: claim.task.id, code, result };
    } catch {
      return { status: "lease_lost", taskId: claim.task.id };
    }
  } finally {
    clearInterval(heartbeatTimer);
    shutdownSignal?.removeEventListener("abort", abortForShutdown);
  }
}

function waitForPoll(signal, delayMs) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, delayMs));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function runLoop(client, options = {}) {
  const pollIntervalMs = Math.max(2000, Math.min(30000, options.pollIntervalMs ?? 5000));
  const signal = options.signal;
  const logger = options.logger ?? (() => {});
  while (!signal?.aborted) {
    try {
      await runOnce(client, options);
    } catch (error) {
      logger({ event: "worker.loop.error", error: error instanceof Error ? error.message : "UNKNOWN" });
    }
    if (!signal?.aborted) await waitForPoll(signal, pollIntervalMs);
  }
}
