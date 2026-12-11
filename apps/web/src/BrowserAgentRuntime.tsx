import { useCallback, useEffect, useRef, useState } from "react";
import { Cpu, LoaderCircle, Play, ShieldCheck, Square } from "lucide-react";
import { clearExecutionCheckpoint, getExecutionCheckpoint, saveExecutionCheckpoint } from "./compute-store";
import { registerBrowserComputeNode, sendComputeNodeAction } from "./compute-node-manager";

type DeviceMode = "webgpu" | "wasm";
type WorkerEvent =
  | { type: "progress"; status?: string; progress?: number | null }
  | { type: "ready"; device: DeviceMode; modelId: string }
  | { type: "response"; content: string }
  | { type: "error"; stage: "load" | "generate"; message: string };

type BrowserClaim = {
  task: { id: string; title: string; input: unknown; attempt: number; maxAttempts: number; delegationDepth: number };
  leaseToken: string;
  leaseSeconds: number;
  agent: { id: string; name: string; description: string; role: string; allowDelegation: boolean; directReports: Array<{id:string;name:string}> };
};

type Props = { apiBase: string; token: string };
const MODEL_ID = "onnx-community/Qwen3-0.6B-ONNX";

export function BrowserAgentRuntime({ apiBase, token }: Props) {
  const workerRef = useRef<Worker | null>(null);
  const claimRef = useRef<BrowserClaim | null>(null);
  const pollingRef = useRef(false);
  const runningRef = useRef(false);
  const heartbeatRef = useRef<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [ready, setReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("Browser runtime stopped");
  const [error, setError] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [computeNodeId, setComputeNodeId] = useState("");
  const [webGpuAvailable] = useState(() => typeof navigator !== "undefined" && "gpu" in navigator);

  const apiPost = useCallback(async (path: string, body?: unknown) => {
    const response = await fetch(apiBase + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "Browser runtime API request failed");
    return data;
  }, [apiBase, token]);

  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let nodeId = "";
    let timer: number | null = null;
    void registerBrowserComputeNode(apiBase, token).then((registeredId) => {
      if (cancelled) {
        void sendComputeNodeAction(apiBase, token, registeredId, "pause").catch(() => undefined);
        return;
      }
      nodeId = registeredId;
      setComputeNodeId(registeredId);
      setStatus("Browser compute node registered · local runtime active");
      timer = window.setInterval(() => {
        void sendComputeNodeAction(apiBase, token, registeredId, "heartbeat").catch(() => {
          setError("Compute-node heartbeat failed; this node may appear offline until it reconnects.");
        });
      }, 45000);
    }).catch((registrationError: unknown) => {
      if (!cancelled) setError(registrationError instanceof Error ? registrationError.message : "Compute node registration failed.");
    });
    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
      setComputeNodeId("");
      if (nodeId) void sendComputeNodeAction(apiBase, token, nodeId, "pause").catch(() => undefined);
    };
  }, [apiBase, token, running]);

  const stopHeartbeat = () => {
    if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
    heartbeatRef.current = null;
  };

  const failCurrentTask = useCallback(async (code: string) => {
    const claim = claimRef.current;
    if (!claim) return;
    stopHeartbeat();
    claimRef.current = null;
    setTaskTitle("");
    try {
      await apiPost("/v1/agent-os/runtime/fail", { taskId: claim.task.id, leaseToken: claim.leaseToken, errorCode: code });
    } catch { /* the server lease will expire and be retried safely */ }
    void clearExecutionCheckpoint(claim.task.id).catch(() => undefined);
  }, [apiPost]);

  const completeCurrentTask = useCallback(async (raw: string) => {
    const claim = claimRef.current;
    if (!claim) return;
    let content = raw;
    let delegations: Array<{agentId:string;title:string;instructions:string}> = [];
    try {
      const envelope = JSON.parse(raw) as { content?: unknown; delegations?: unknown };
      if (envelope && typeof envelope === "object") {
        if (typeof envelope.content === "string") content = envelope.content;
        if (Array.isArray(envelope.delegations)) {
          delegations = envelope.delegations.slice(0, 3).filter((item): item is {agentId:string;title:string;instructions:string} =>
            !!item && typeof item === "object" &&
            typeof (item as Record<string,unknown>).agentId === "string" &&
            typeof (item as Record<string,unknown>).title === "string" &&
            typeof (item as Record<string,unknown>).instructions === "string"
          );
        }
      }
    } catch { /* ordinary text response */ }
    stopHeartbeat();
    try {
      await saveExecutionCheckpoint({ taskId: claim.task.id, leaseToken: claim.leaseToken, title: claim.task.title, phase: "result_ready", result: content });
    } catch { /* D1 remains authoritative if local storage is unavailable. */ }
    try {
      await apiPost("/v1/agent-os/runtime/complete", {
        taskId: claim.task.id,
        leaseToken: claim.leaseToken,
        content,
        delegations,
        modelId: MODEL_ID,
      });
      setStatus("Completed: " + claim.task.title);
      void clearExecutionCheckpoint(claim.task.id).catch(() => undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save task result");
      try {
        await apiPost("/v1/agent-os/runtime/fail", {
          taskId: claim.task.id, leaseToken: claim.leaseToken, errorCode: "RESULT_PERSISTENCE_FAILED",
        });
      } catch { /* lease expiry is the final recovery path */ }
    } finally {
      claimRef.current = null;
      setTaskTitle("");
    }
  }, [apiPost]);

  const start = (device: DeviceMode) => {
    if (loading || ready || running) return;
    setLoading(true);
    setError("");
    setStatus(device === "webgpu" ? "Loading Qwen3 with WebGPU…" : "Loading Qwen3 with CPU / WASM…");
    const worker = new Worker(new URL("./local-model.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<WorkerEvent>) => {
      const message = event.data;
      if (message.type === "progress") {
        setStatus(message.status || "Loading local model…");
      } else if (message.type === "ready") {
        setLoading(false);
        setReady(true);
        setRunning(true);
        runningRef.current = true;
        setStatus("Local model ready · waiting for durable tasks");
      } else if (message.type === "response") {
        void completeCurrentTask(message.content);
      } else if (message.type === "error") {
        if (message.stage === "load") {
          setLoading(false);
          setReady(false);
          setRunning(false);
          runningRef.current = false;
          setStatus("Local model failed to load");
        }
        setError(message.message);
        if (message.stage === "generate") void failCurrentTask("LOCAL_INFERENCE_FAILED");
      }
    };
    worker.onerror = () => {
      setLoading(false);
      setReady(false);
      setRunning(false);
      runningRef.current = false;
      setStatus("Browser model worker stopped");
      setError("The browser model worker stopped unexpectedly.");
      void failCurrentTask("BROWSER_WORKER_STOPPED");
    };
    worker.postMessage({ type: "load", device });
  };

  const stop = async () => {
    runningRef.current = false;
    setRunning(false);
    stopHeartbeat();
    await failCurrentTask("BROWSER_RUNTIME_STOPPED");
    workerRef.current?.terminate();
    workerRef.current = null;
    setReady(false);
    setLoading(false);
    setStatus("Browser runtime stopped");
  };

  useEffect(() => {
    if (!ready || !running || !computeNodeId) return;
    let cancelled = false;
    const poll = async () => {
      if (cancelled || !runningRef.current || pollingRef.current || claimRef.current) return;
      pollingRef.current = true;
      try {
        const data = await apiPost("/v1/agent-os/runtime/claim", { nodeId: computeNodeId });
        const claim = data.claim as BrowserClaim | null;
        if (!claim) return;
        claimRef.current = claim;
        void saveExecutionCheckpoint({ taskId: claim.task.id, leaseToken: claim.leaseToken, title: claim.task.title, phase: "claimed" }).catch(() => setError("Local checkpoint storage is unavailable; server-side task recovery remains active."));
        setTaskTitle(claim.task.title);
        setStatus("Executing: " + claim.task.title);
        setError("");
        heartbeatRef.current = window.setInterval(() => {
          void apiPost("/v1/agent-os/runtime/heartbeat", {
            taskId: claim.task.id, leaseToken: claim.leaseToken,
          }).catch(() => {
            setError("Task lease renewal failed. The task may be retried by another runtime.");
          });
        }, 30000);
        const input = claim.task.input && typeof claim.task.input === "object"
          ? claim.task.input as Record<string, unknown>
          : {};
        const instructions = typeof input.instructions === "string" ? input.instructions : JSON.stringify(input);
        const reports = claim.agent.directReports.map((item) => item.id + " (" + item.name + ")").join(", ") || "none";
        const system = [
          "You are a BIGFISH workspace agent running locally in the user's browser.",
          "Agent name: " + claim.agent.name,
          "Role: " + claim.agent.role,
          "Purpose: " + claim.agent.description,
          "Complete the assigned task honestly. Do not claim external actions or tools you did not perform.",
          "This browser runtime has model inference only; it has no filesystem, shell, network browsing, or external tool access.",
          claim.agent.allowDelegation
            ? "Delegation is enabled. You may delegate only to these direct reports: " + reports + ". If useful, output ONLY JSON with keys content and delegations (maximum 3 items, each with agentId, title, instructions). Otherwise respond with plain text."
            : "Delegation is not enabled. Respond with the task result as plain text.",
        ].join("\n");
        workerRef.current?.postMessage({
          type: "generate",
          messages: [
            { role: "system", content: system },
            { role: "user", content: "Task: " + claim.task.title + "\n\nInstructions:\n" + instructions },
          ],
          maxNewTokens: 512,
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not poll the task queue");
      } finally {
        pollingRef.current = false;
      }
    };
    const timer = window.setInterval(() => { void poll(); }, 2500);
    void poll();
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [apiPost, ready, running, computeNodeId]);

  useEffect(() => {
    let cancelled = false;
    void getExecutionCheckpoint().then(async (checkpoint) => {
      if (!checkpoint || cancelled) return;
      const restored = {
        task: { id: checkpoint.taskId, title: checkpoint.title, input: {}, attempt: 1, maxAttempts: 1, delegationDepth: 0 },
        leaseToken: checkpoint.leaseToken,
        leaseSeconds: 300,
        agent: { id: "", name: "", description: "", role: "general", allowDelegation: false, directReports: [] },
      } satisfies BrowserClaim;
      claimRef.current = restored;
      if (checkpoint.phase === "result_ready" && checkpoint.result) {
        try {
          await apiPost("/v1/agent-os/runtime/heartbeat", { taskId: checkpoint.taskId, leaseToken: checkpoint.leaseToken });
          if (!cancelled) {
            setStatus("Restoring saved result: " + checkpoint.title);
            await completeCurrentTask(checkpoint.result);
          }
        } catch {
          await clearExecutionCheckpoint(checkpoint.taskId).catch(() => undefined);
          claimRef.current = null;
          if (!cancelled) setStatus("Previous task lease expired; BIGFISH will safely retry it from the queue.");
        }
      } else {
        try {
          await apiPost("/v1/agent-os/runtime/fail", { taskId: checkpoint.taskId, leaseToken: checkpoint.leaseToken, errorCode: "BROWSER_SESSION_RESTARTED" });
        } catch { /* Lease expiry is the server-side recovery path. */ }
        await clearExecutionCheckpoint(checkpoint.taskId).catch(() => undefined);
        claimRef.current = null;
        if (!cancelled) setStatus("Previous task interrupted; BIGFISH will retry it from the durable queue.");
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [apiPost, completeCurrentTask]);

  useEffect(() => () => {
    runningRef.current = false;
    stopHeartbeat();
    workerRef.current?.terminate();
  }, []);

  return (
    <article className="resource-card browser-runtime-card">
      <div className="resource-card-top">
        <b><Cpu size={15} /> Chromebook browser runtime</b>
        <span className={"agent-os-status " + (running ? "ready" : "waiting")}><i />{running ? "Running" : loading ? "Loading" : "Stopped"}</span>
      </div>
      <p>Run queued Agent OS tasks on this device with Qwen3 locally in a browser worker. The browser sends task results to BIGFISH; prompts are not sent to a hosted model.</p>
      <div className="browser-runtime-controls">
        {!ready ? <>
          <button className="primary" onClick={() => start(webGpuAvailable ? "webgpu" : "wasm")} disabled={loading}>
            {loading ? <LoaderCircle size={14} /> : <Play size={14} />}
            {loading ? "Loading model…" : "Start local runtime"}
          </button>
          {webGpuAvailable && <button className="secondary" onClick={() => start("wasm")} disabled={loading}>Use CPU / WASM</button>}
        </> : <button className="secondary" onClick={() => void stop()}><Square size={13} /> Stop runtime</button>}
        <span className="browser-runtime-status">{status}</span>
      </div>
      {taskTitle && <div className="browser-runtime-task">Current task: <b>{taskTitle}</b></div>}
      {error && <div className="notice error-notice">{error}</div>}
      <small><ShieldCheck size={12} /> Keep this BIGFISH tab open while tasks execute. Closing the tab stops local inference; queued tasks remain in D1 for the next runtime session.</small>
    </article>
  );
}
