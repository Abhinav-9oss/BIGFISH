import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUp, BrainCircuit, Cpu, LoaderCircle, LockKeyhole, RefreshCw, ShieldCheck, Sparkles } from "lucide-react";

type ChatMessage = { role: "user" | "assistant"; content: string };
type DeviceMode = "webgpu" | "wasm";
type WorkerEvent =
  | { type: "progress"; status?: string; file?: string; progress?: number | null }
  | { type: "ready"; device: DeviceMode; modelId: string }
  | { type: "response"; content: string }
  | { type: "error"; stage: "load" | "generate"; message: string };

export function AIStudioPage() {
  const workerRef = useRef<Worker | null>(null);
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

  useEffect(() => () => workerRef.current?.terminate(), []);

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
        setMessages((current) => [...current, { role: "assistant", content: message.content }]);
        setGenerating(false);
      } else if (message.type === "error") {
        if (message.stage === "load") {
          setLoaded(false);
          setLoading(false);
          setStatus("Model could not be loaded");
        }
        setGenerating(false);
        setError(message.message);
      }
    };
    worker.onerror = () => {
      setLoading(false);
      setGenerating(false);
      setLoaded(false);
      setStatus("Local model worker stopped");
      setError("The browser could not start the local model worker. Try reloading the page or using CPU mode.");
    };
    worker.postMessage({ type: "load", device: mode });
  };

  const sendMessage = (event: FormEvent) => {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !loaded || generating || !workerRef.current) return;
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
          <button className="icon" onClick={resetModel} disabled={loading || generating} aria-label="Reset model" title="Reset model">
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
            disabled={!loaded || generating}
          />
          <button className="primary" type="submit" disabled={!loaded || generating || !draft.trim()} aria-label="Send message">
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
