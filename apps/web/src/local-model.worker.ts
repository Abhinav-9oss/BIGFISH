import { env, pipeline } from "@huggingface/transformers";

env.allowRemoteModels = true;
env.useBrowserCache = true;
// Fetch the matching ONNX Runtime WASM binaries from the pinned package CDN.
// This keeps the 25+ MiB asyncify binary out of the Cloudflare Pages asset bundle.
const wasmConfig = env.backends.onnx.wasm;
if (wasmConfig) {
  wasmConfig.wasmPaths = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/";
}

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
type DeviceMode = "webgpu" | "wasm";
type WorkerRequest =
  | { type: "load"; device: DeviceMode }
  | { type: "generate"; messages: ChatMessage[]; maxNewTokens: number };
type WorkerScope = {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: unknown): void;
};
type ProgressInfo = { progress?: number; file?: string; status?: string };
type TextGenerator = (messages: ChatMessage[], options: { max_new_tokens: number; do_sample: boolean }) => Promise<Array<{ generated_text?: ChatMessage[] | string }>>;

const scope = self as unknown as WorkerScope;
const MODEL_ID = "onnx-community/Qwen3-0.6B-ONNX";
let generator: TextGenerator | null = null;

scope.onmessage = async (event) => {
  const request = event.data;
  if (request.type === "load") {
    try {
      scope.postMessage({ type: "progress", status: "Preparing model files", progress: 0 });
      const progress_callback = (info: ProgressInfo) => {
        scope.postMessage({
          type: "progress",
          status: typeof info.status === "string" ? info.status : "Downloading model",
          file: typeof info.file === "string" ? info.file : "",
          progress: typeof info.progress === "number" ? info.progress / 100 : null,
        });
      };
      let actualDevice: DeviceMode = request.device;
      try {
        const options = request.device === "webgpu"
          ? { device: "webgpu" as const, dtype: "q4f16" as const, progress_callback }
          : { dtype: "q4" as const, progress_callback };
        generator = await pipeline("text-generation", MODEL_ID, options) as unknown as TextGenerator;
      } catch (webGpuError) {
        if (request.device !== "webgpu") throw webGpuError;
        scope.postMessage({ type: "progress", status: "WebGPU unavailable for this model · switching to CPU / WASM" });
        actualDevice = "wasm";
        generator = await pipeline("text-generation", MODEL_ID, { dtype: "q4" as const, progress_callback }) as unknown as TextGenerator;
      }
      scope.postMessage({ type: "ready", device: actualDevice, modelId: MODEL_ID });
    } catch (error) {
      generator = null;
      scope.postMessage({
        type: "error",
        stage: "load",
        message: error instanceof Error ? error.message : "The local model could not be loaded.",
      });
    }
    return;
  }

  if (request.type === "generate") {
    if (!generator) {
      scope.postMessage({ type: "error", stage: "generate", message: "Load the local model before sending a message." });
      return;
    }
    try {
      const output = await generator(request.messages, {
        max_new_tokens: request.maxNewTokens,
        do_sample: false,
      });
      const generated = output[0]?.generated_text;
      const content = Array.isArray(generated)
        ? generated[generated.length - 1]?.content
        : generated;
      if (typeof content !== "string" || !content.trim()) {
        throw new Error("The model returned an empty response.");
      }
      scope.postMessage({ type: "response", content: content.trim() });
    } catch (error) {
      scope.postMessage({
        type: "error",
        stage: "generate",
        message: error instanceof Error ? error.message : "Local inference failed.",
      });
    }
  }
};
