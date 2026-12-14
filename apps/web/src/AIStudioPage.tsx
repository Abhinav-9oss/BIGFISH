import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUp, BrainCircuit, Cpu, LoaderCircle, LockKeyhole, RefreshCw, ShieldCheck, Sparkles } from "lucide-react";

type ChatMessage = { role: "user" | "assistant"; content: string };
type BrowserClaim = {
  task: { id: string; title: string; input: unknown; attempt: number; maxAttempts: number; delegationDepth: number };
  leaseToken: string;
  agent: { id: string; name: string; description: string; role: string; allowDelegation: boolean; directReports: Array<{id:string;name:string}> };
};
type Delegation = { agentId: string; title: string; instructions: string };
type Props = { apiBase: string; token: string };
const LOCAL_MODEL_ID = "onnx-community/Qwen3-0.6B-ONNX";

function parseAgentOutput(raw: string): { content: string; delegations: Delegation[] } {
  try {
    const cleaned = raw.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/, "");
    const value = JSON.parse(cleaned) as Record<string, unknown>;
    if (typeof value.content === "string" && value.content.trim()) {
      const delegations = Array.isArray(value.delegations) ? value.delegations.flatMap((item): Delegation[] => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const row = item as Record<string, unknown>;
        return typeof row.agentId === "string" && typeof row.title === "string" && typeof row.instructions === "string"
          ? [{agentId:row.agentId,title:row.title,instructions:row.instructions}] : [];
      }).slice(0,3) : [];
      return {content:value.content.trim(),delegations};
    }
  } catch { /* Plain text remains a valid non-delegating result. */ }
  return {content:raw.trim(),delegations:[]};
}
type DeviceMode = "webgpu" | "wasm";
type WorkerEvent =
  | { type: "progress"; status?: string; file?: string; progress?: number | null }
  | { type: "ready"; device: DeviceMode; modelId: string }
  | { type: "response"; content: string }
  | { type: "error"; stage: "load" | "generate"; message: string };

export function AIStudioPage({ apiBase, token }: Props) {
  const workerRef = useRef<Worker | null>(null);
  const runtimeEnabledRef = useRef(false);
  const activeClaimRef = useRef<BrowserClaim | null>(null);
  const resolveRuntimeRef = useRef<(() => void) | null>(null);
  const nodeIdRef = useRef<string | null>(null);
  const nodeHeartbeatRef = useRef<number | null>(null);
  const lastScheduleDispatchAtRef = useRef(0);
  const [runtimeActive, setRuntimeActive] = useState(false);
  const [runtimeStatus, setRuntimeStatus] = useState("Load the model to enable the task runner.");
  const [completedTasks, setCompletedTasks] = useState(0);
  const [webGpuAvailable] = useState(() => typeof navigator !== "undefined" && "gpu" in navigator);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [device, setDevice] = useState<DeviceMode | null>(null);
  const [status, setStatus] = useState("Model not loaded");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);

  useEffect(() => () => {
    runtimeEnabledRef.current = false;
    resolveRuntimeRef.current?.();
    if (nodeHeartbeatRef.current !== null) window.clearInterval(nodeHeartbeatRef.current);
    const nodeId = nodeIdRef.current;
    if (nodeId) void fetch(apiBase + "/v1/compute/nodes/" + encodeURIComponent(nodeId) + "/pause", {
      method: "POST", headers: { Authorization: "Bearer " + token }, keepalive: true,
    }).catch(() => undefined);
    workerRef.current?.terminate();
  }, [apiBase, token]);

  const completeClaim = async (claim: BrowserClaim, raw: string) => {
    const parsed = parseAgentOutput(raw);
    try {
      const response = await fetch(apiBase + "/v1/agent-os/runtime/complete", {
        method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
        body:JSON.stringify({taskId:claim.task.id,leaseToken:claim.leaseToken,content:parsed.content || raw,
          delegations:claim.agent.allowDelegation ? parsed.delegations : [],modelId:LOCAL_MODEL_ID}),
      });
      const body = await response.json().catch(()=>({}));
      if (!response.ok) throw new Error(typeof body.error==="string" ? body.error : "TASK_COMPLETION_FAILED");
      setCompletedTasks(v=>v+1);
      const count=Array.isArray(body.delegatedTaskIds)?body.delegatedTaskIds.length:0;
      setRuntimeStatus("Completed "+claim.task.title+(count?" · delegated "+count+" task(s)":""));
    } catch (error) {
      const code=error instanceof Error?error.message:"TASK_COMPLETION_FAILED";
      await fetch(apiBase+"/v1/agent-os/runtime/fail",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
        body:JSON.stringify({taskId:claim.task.id,leaseToken:claim.leaseToken,errorCode:code})}).catch(()=>undefined);
      setRuntimeStatus("Could not save task: "+code);
    } finally {
      activeClaimRef.current=null; setGenerating(false);
      resolveRuntimeRef.current?.(); resolveRuntimeRef.current=null;
    }
  };

  const failClaim = async (claim: BrowserClaim, code: string) => {
    await fetch(apiBase+"/v1/agent-os/runtime/fail",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      body:JSON.stringify({taskId:claim.task.id,leaseToken:claim.leaseToken,errorCode:code})}).catch(()=>undefined);
    activeClaimRef.current=null; setGenerating(false); setRuntimeStatus("Task failed: "+code);
    resolveRuntimeRef.current?.(); resolveRuntimeRef.current=null;
  };

  const loadModel = (mode: DeviceMode) => {
    workerRef.current?.terminate();
    setLoaded(false);
    setLoading(true);
    setGenerating(false);
    setError("");
    setProgress(0);
    setDevice(mode);
    setStatus(mode === "webgpu" ? "Starting WebGPU model" : "Starting CPU model");

    const worker = new Worker(new URL("./local-model.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<WorkerEvent>) => {
      const message = event.data;
      if (message.type === "progress") {
        setStatus(message.status || "Loading model");
        setProgress(typeof message.progress === "number" ? message.progress : null);
      } else if (message.type === "ready") {
        setLoaded(true);
        setLoading(false);
        setProgress(1);
        setStatus(message.device === "webgpu" ? "Ready · WebGPU acceleration" : "Ready · CPU / WASM");
      } else if (message.type === "response") {
        const claim=activeClaimRef.current;
        if (claim) void completeClaim(claim,message.content);
        else { setMessages((current) => [...current, { role: "assistant", content: message.content }]); setGenerating(false); }
      } else if (message.type === "error") {
        if (message.stage === "load") {
          setLoaded(false);
          setLoading(false);
          runtimeEnabledRef.current=false;
          setRuntimeActive(false);
          setStatus("Model could not be loaded");
        }
        const claim=activeClaimRef.current;
        if (claim) void failClaim(claim,"LOCAL_MODEL_GENERATION_FAILED");
        else setGenerating(false);
        setError(message.message);
      }
    };
    worker.onerror = () => {
      runtimeEnabledRef.current=false;
      setRuntimeActive(false);
      setLoading(false);
      setGenerating(false);
      setLoaded(false);
      setStatus("Local model worker stopped");
      setError("The browser could not start the local model worker. Try reloading the page or using CPU mode.");
      const claim=activeClaimRef.current;
      if (claim) void failClaim(claim,"LOCAL_MODEL_WORKER_STOPPED");
    };
    worker.postMessage({ type: "load", device: mode });
  };

  const startTaskRunner = async () => {
    if (!loaded || !workerRef.current || runtimeEnabledRef.current) return;
    runtimeEnabledRef.current=true; setRuntimeActive(true); setRuntimeStatus("Registering this browser as a private local worker…");
    const nodeId = crypto.randomUUID();
    nodeIdRef.current = nodeId;
    try {
      const registration = await fetch(apiBase + "/v1/compute/nodes/register", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ nodeId, nodeType: "browser", capabilities: {
          taskClasses: ["private_local"], modelIds: [LOCAL_MODEL_ID], webgpu: webGpuAvailable, wasm: true, concurrency: 1,
        } }),
      });
      const registrationBody = await registration.json().catch(() => ({}));
      if (!registration.ok) throw new Error(typeof registrationBody.error === "string" ? registrationBody.error : "COMPUTE_NODE_REGISTER_FAILED");
      setRuntimeStatus("Worker registered · checking D1 for queued work…");
      nodeHeartbeatRef.current = window.setInterval(() => {
        void fetch(apiBase + "/v1/compute/nodes/" + encodeURIComponent(nodeId) + "/heartbeat", {
          method: "POST", headers: { Authorization: "Bearer " + token },
        }).then(response => {
          if (!response.ok) { runtimeEnabledRef.current = false; setRuntimeStatus("Browser worker lost its active registration."); }
        }).catch(() => { runtimeEnabledRef.current = false; setRuntimeStatus("Browser worker heartbeat failed."); });
      }, 60000);
    } catch (error) {
      runtimeEnabledRef.current = false; setRuntimeActive(false); nodeIdRef.current = null;
      setRuntimeStatus(error instanceof Error ? error.message : "COMPUTE_NODE_REGISTER_FAILED");
      return;
    }
    while (runtimeEnabledRef.current) {
      try {
        const now = Date.now();
        if (now - lastScheduleDispatchAtRef.current >= 30_000) {
          lastScheduleDispatchAtRef.current = now;
          await fetch(apiBase + "/v1/schedules/dispatch-due", {
            method: "POST",
            headers: { Authorization: "Bearer " + token },
          }).catch(() => undefined);
        }
        const response=await fetch(apiBase+"/v1/agent-os/runtime/claim",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify({nodeId})});
        const body=await response.json().catch(()=>({}));
        if (!response.ok) throw new Error(response.status===403 ? "Only workspace owners or admins can run the browser task worker." : (body.error||"TASK_CLAIM_FAILED"));
        const claim=body.claim as BrowserClaim|null;
        if (!claim) { setRuntimeStatus("Connected · no queued tasks · checking again shortly…"); await new Promise(resolve=>window.setTimeout(resolve,3000)); continue; }
        activeClaimRef.current=claim; setGenerating(true);
        setRuntimeStatus("Running "+claim.task.title+" · attempt "+claim.task.attempt+"/"+claim.task.maxAttempts);
        const heartbeat=window.setInterval(()=>{void fetch(apiBase+"/v1/agent-os/runtime/heartbeat",{method:"POST",
          headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
          body:JSON.stringify({taskId:claim.task.id,leaseToken:claim.leaseToken})}).catch(()=>undefined);},60000);
        const input=claim.task.input && typeof claim.task.input==="object" && "instructions" in claim.task.input
          ? String((claim.task.input as {instructions:unknown}).instructions) : JSON.stringify(claim.task.input ?? {});
        const delegation=claim.agent.allowDelegation && claim.agent.directReports.length
          ? "Delegation may only target these direct reports: "+JSON.stringify(claim.agent.directReports)+". Delegate at most three useful subtasks."
          : "Do not delegate.";
        const prompt=["Agent: "+claim.agent.name,"Role: "+claim.agent.role,"Description: "+claim.agent.description,
          "Task: "+claim.task.title,"Instructions: "+input,delegation,
          "Return a JSON object with content (string) and delegations (array of {agentId,title,instructions}). Never invent agent IDs."].join("\n\n");
        await new Promise<void>(resolve=>{
          resolveRuntimeRef.current=resolve;
          workerRef.current?.postMessage({type:"generate",messages:[
            {role:"system",content:"You are a BIGFISH task agent. Follow instructions, be truthful, and never claim external actions. Return the requested JSON."},
            {role:"user",content:prompt}],maxNewTokens:512});
        });
        window.clearInterval(heartbeat);
      } catch (error) {
        runtimeEnabledRef.current=false; setRuntimeActive(false);
        setRuntimeStatus(error instanceof Error?error.message:"Browser task runner stopped.");
      }
    }
    setRuntimeActive(false);
    if (nodeHeartbeatRef.current !== null) { window.clearInterval(nodeHeartbeatRef.current); nodeHeartbeatRef.current = null; }
    if (nodeIdRef.current) {
      const registeredNodeId = nodeIdRef.current;
      await fetch(apiBase + "/v1/compute/nodes/" + encodeURIComponent(registeredNodeId) + "/pause", {
        method: "POST", headers: { Authorization: "Bearer " + token },
      }).catch(() => undefined);
      nodeIdRef.current = null;
    }
    if (!activeClaimRef.current) setRuntimeStatus("Task runner stopped.");
  };

  const stopTaskRunner = () => {
    runtimeEnabledRef.current=false; setRuntimeActive(false);
    setRuntimeStatus(activeClaimRef.current?"Stopping after the current task finishes…":"Task runner stopped.");
  };

  const sendMessage = (event: FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !loaded || generating || runtimeActive || !workerRef.current) return;
    const nextMessages = [...messages, { role: "user" as const, content }];
    setMessages(nextMessages);
    setDraft("");
    setError("");
    setGenerating(true);
    workerRef.current.postMessage({
      type: "generate",
      messages: [
        { role: "system", content: "You are BIGFISH, a helpful and honest local AI assistant. Be clear about uncertainty. Do not claim to use tools or access information you do not have." },
        ...nextMessages.slice(-12),
      ],
      maxNewTokens: 256,
    });
  };

  const resetModel = () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    setLoaded(false);
    setLoading(false);
    setGenerating(false);
    setDevice(null);
    setProgress(null);
    setStatus("Model not loaded");
    setMessages([]);
    setError("");
  };

  const progressPercent = progress === null ? null : Math.max(0, Math.min(100, Math.round(progress * 100)));

  return (
    <section className="resource-page">
      <div className="page-header">
        <div>
          <div className="eyebrow">ON-DEVICE INTELLIGENCE</div>
          <h1>AI Studio</h1>
          <p>Run BIGFISH's starter model directly on this device. No model API key or cloud inference is used.</p>
        </div>
      </div>

      <div className="local-ai-notice">
        <div className="local-ai-notice-icon"><LockKeyhole size={17} /></div>
        <div>
          <b>Private, browser-local inference</b>
          <p>Your prompts and responses stay in this browser tab. Model weights are downloaded from Hugging Face when you choose to load the model; the model then runs on your device.</p>
        </div>
      </div>

      <div className="local-ai-panel">
        <div className="local-ai-panel-head">
          <div>
            <div className="local-ai-kicker">STARTER CHECKPOINT</div>
            <h2><BrainCircuit size={19} /> Qwen3 · 0.6B</h2>
            <p>Quantized ONNX model · Transformers.js · Local inference</p>
          </div>
          <span className={"local-ai-state " + (loaded ? "ready" : loading ? "loading" : "idle")}>
            {loaded ? "READY" : loading ? "LOADING" : "NOT LOADED"}
          </span>
        </div>

        <div className="local-ai-controls">
          <button className="primary" onClick={() => loadModel("webgpu")} disabled={loading || loaded || !webGpuAvailable}>
            <Cpu size={15} /> Load with WebGPU
          </button>
          <button className="secondary" onClick={() => loadModel("wasm")} disabled={loading || loaded}>
            <BrainCircuit size={15} /> Load with CPU
          </button>
          <button className="icon" onClick={resetModel} disabled={loading || generating || runtimeActive} aria-label="Reset model" title="Reset model">
            <RefreshCw size={16} />
          </button>
        </div>

        {!webGpuAvailable && <p className="local-ai-warning">WebGPU is not available in this browser. You can try the CPU / WASM option instead.</p>}
        <div className="local-ai-progress-row">
          <span>{status}</span>
          {progressPercent !== null && loading && <span>{progressPercent}%</span>}
        </div>
        {loading && <div className="local-ai-progress"><i style={{ width: progressPercent === null ? "8%" : progressPercent + "%" }} /></div>}
        {error && <div className="local-ai-error" role="alert">{error}</div>}
      </div>

      <div className="local-ai-panel">
        <div className="local-ai-panel-head">
          <div><div className="local-ai-kicker">DURABLE AGENT EXECUTION</div><h2><Cpu size={18}/> Browser task runner</h2>
            <p>Claims tasks from D1, runs Qwen locally in this tab, and saves results back to BIGFISH.</p></div>
          <span className={"local-ai-state "+(runtimeActive?"ready":"idle")}>{runtimeActive?"CONNECTED":"STOPPED"}</span>
        </div>
        <div className="local-ai-controls">
          <button className="primary" onClick={()=>void startTaskRunner()} disabled={!loaded||runtimeActive||loading||generating}>Start task runner</button>
          <button className="secondary" onClick={stopTaskRunner} disabled={!runtimeActive}>Stop after current task</button>
          <span className="pill">{completedTasks} completed this session</span>
        </div>
        <div className="local-ai-progress-row"><span>{runtimeStatus}</span><span>{runtimeActive?"POLLING D1":"IDLE"}</span></div>
        <p className="local-ai-warning">Keep this browser tab open and signed in. Closing it stops execution; queued tasks remain in D1. Only workspace owners and admins can run the worker.</p>
      </div>

      <div className="local-ai-chat-panel">
        <div className="local-ai-chat-head">
          <div><Sparkles size={16} /><b>Local conversation</b></div>
          <span>{device === "webgpu" ? "WEBGPU" : device === "wasm" ? "CPU / WASM" : "DEVICE RUNTIME"}</span>
        </div>
        <div className="local-ai-messages" aria-live="polite">
          {messages.length === 0 ? (
            <div className="local-ai-empty">
              <div><BrainCircuit size={25} /></div>
              <b>Your local AI session is ready when you are.</b>
              <p>Load the model above, then send a message. The first model download can take a while.</p>
            </div>
          ) : messages.map((message, index) => (
            <article className={"local-ai-message " + message.role} key={index}>
              <span>{message.role === "user" ? "YOU" : "BIGFISH"}</span>
              <p>{message.content}</p>
            </article>
          ))}
          {generating && <div className="local-ai-thinking"><LoaderCircle size={15} /> BIGFISH is generating locally…</div>}
        </div>
        <form className="local-ai-composer" onSubmit={sendMessage}>
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={loaded ? "Message BIGFISH locally…" : "Load the model to start a local conversation"}
            maxLength={8000}
            rows={2}
            disabled={!loaded || generating || runtimeActive}
          />
          <button className="primary" type="submit" disabled={!loaded || generating || runtimeActive || !draft.trim()} aria-label="Send message">
            <ArrowUp size={17} />
          </button>
        </form>
      </div>

      <div className="local-ai-footnote">
        <ShieldCheck size={15} />
        <span>Local inference only. No automatic cloud fallback. The chat is not uploaded or used for training, and clearing this page clears the visible conversation.</span>
      </div>
    </section>
  );
}
