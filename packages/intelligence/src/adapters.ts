import type { IntelligenceMessage } from "@bigfish/contracts";
import type { ModelAdapter } from "./index.js";

interface WorkersAI {
  run(model: string, input: { messages: IntelligenceMessage[]; max_tokens: number }): Promise<unknown>;
}

interface ProviderUsage { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number; }
interface ProviderResponse { response?: string; content?: Array<{ type?: string; text?: string }>; usage?: ProviderUsage; stop_reason?: string; choices?: Array<{ message?: { content?: string | Array<{ text?: string }> }; finish_reason?: string }>; }

function parseContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((part) => typeof part === "object" && part && "text" in part && typeof part.text === "string" ? part.text : "").join("");
  return "";
}

export class CloudflareWorkersAIAdapter implements ModelAdapter {
  constructor(private readonly ai: WorkersAI, readonly providerId = "cloudflare-workers-ai") {}

  async invoke(modelId: string, messages: IntelligenceMessage[], maxOutputTokens: number) {
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 8192) throw new Error("Invalid output token limit");
    const result = await this.ai.run(modelId, { messages, max_tokens: maxOutputTokens }) as ProviderResponse;
    const content = typeof result.response === "string" ? result.response : parseContent(result.content);
    const inputTokens = result.usage?.input_tokens ?? result.usage?.prompt_tokens;
    const outputTokens = result.usage?.output_tokens ?? result.usage?.completion_tokens;
    if (!content) throw new Error("Workers AI returned an empty response");
    if (!Number.isInteger(inputTokens) || !Number.isInteger(outputTokens)) throw new Error("Workers AI did not return verifiable token usage");
    return { content, inputTokens: inputTokens as number, outputTokens: outputTokens as number, finishReason: result.stop_reason };
  }
}

export class OpenAICompatibleAdapter implements ModelAdapter {
  private readonly baseUrl: string;

  constructor(
    readonly providerId: string,
    private readonly apiKey: string,
    baseUrl: string,
  ) {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("Provider base URL must be HTTPS without embedded credentials");
    if (!apiKey.trim()) throw new Error("A platform-managed provider credential is required");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async invoke(modelId: string, messages: IntelligenceMessage[], maxOutputTokens: number) {
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 8192) throw new Error("Invalid output token limit");
    const response = await fetch(this.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + this.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId, messages, max_tokens: maxOutputTokens, stream: false }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Managed model provider request failed with status " + response.status);
    const result = await response.json() as ProviderResponse;
    const choice = result.choices?.[0];
    const content = parseContent(choice?.message?.content);
    const inputTokens = result.usage?.prompt_tokens ?? result.usage?.input_tokens;
    const outputTokens = result.usage?.completion_tokens ?? result.usage?.output_tokens;
    if (!content) throw new Error("Managed model provider returned an empty response");
    if (!Number.isInteger(inputTokens) || !Number.isInteger(outputTokens)) throw new Error("Managed model provider did not return verifiable token usage");
    return { content, inputTokens: inputTokens as number, outputTokens: outputTokens as number, finishReason: choice?.finish_reason };
  }
}

export class AnthropicAdapter implements ModelAdapter {
  constructor(readonly providerId: string, private readonly apiKey: string) {
    if (!apiKey.trim()) throw new Error("A platform-managed provider credential is required");
  }

  async invoke(modelId: string, messages: IntelligenceMessage[], maxOutputTokens: number) {
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 8192) throw new Error("Invalid output token limit");
    const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const conversation = messages.filter((message) => message.role !== "system").map((message) => ({ role: message.role, content: message.content }));
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": this.apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId, max_tokens: maxOutputTokens, ...(system ? { system } : {}), messages: conversation }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Managed Anthropic request failed with status " + response.status);
    const result = await response.json() as ProviderResponse;
    const content = parseContent(result.content);
    const inputTokens = result.usage?.input_tokens;
    const outputTokens = result.usage?.output_tokens;
    if (!content) throw new Error("Managed Anthropic provider returned an empty response");
    if (!Number.isInteger(inputTokens) || !Number.isInteger(outputTokens)) throw new Error("Anthropic did not return verifiable token usage");
    return { content, inputTokens: inputTokens as number, outputTokens: outputTokens as number, finishReason: result.stop_reason };
  }
}


export interface LocalRuntimeBinding extends WorkersAI {
  health(): Promise<{ ready: boolean; modelIds: string[]; availableMemoryMb?: number }>;
}

export class LocalModelRuntimeAdapter implements ModelAdapter {
  constructor(private readonly runtime: LocalRuntimeBinding, readonly providerId = "bigfish-local-runtime") {}

  async healthCheck() {
    const health = await this.runtime.health();
    return {
      ready: health.ready,
      modelIds: health.modelIds.filter((id) => typeof id === "string" && id.length > 0),
      availableMemoryMb: health.availableMemoryMb,
    };
  }

  async invoke(modelId: string, messages: IntelligenceMessage[], maxOutputTokens: number) {
    const health = await this.healthCheck();
    if (!health.ready || !health.modelIds.includes(modelId)) throw new Error("Requested local model is not ready");
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 8192) throw new Error("Invalid output token limit");
    const result = await this.runtime.run(modelId, { messages, max_tokens: maxOutputTokens }) as ProviderResponse;
    const content = typeof result.response === "string" ? result.response : parseContent(result.content);
    const inputTokens = result.usage?.input_tokens ?? result.usage?.prompt_tokens;
    const outputTokens = result.usage?.output_tokens ?? result.usage?.completion_tokens;
    if (!content) throw new Error("Local runtime returned an empty response");
    if (!Number.isInteger(inputTokens) || !Number.isInteger(outputTokens)) throw new Error("Local runtime did not return verifiable token usage");
    return { content, inputTokens: inputTokens as number, outputTokens: outputTokens as number, finishReason: result.stop_reason };
  }
}
