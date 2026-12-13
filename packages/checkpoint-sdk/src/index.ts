export const CHECKPOINT_ENGINE_VERSION = "1.1.0";
export const CHECKPOINT_SCHEMA_VERSION = 1;
export const MAX_CHECKPOINT_BYTES = 48 * 1024;
export const MAX_CHECKPOINT_DEPTH = 12;
export const CHECKPOINT_ADAPTER_TYPES = ["workflow","agent","ai-context","browser","terminal","script","file","runtime"] as const;
export type CheckpointAdapterType = typeof CHECKPOINT_ADAPTER_TYPES[number];

export interface CheckpointCompatibility {
  runtime?: string; runtimeVersion?: string; platform?: string; architecture?: string;
  modelId?: string; modelFormat?: string; requiredFeatures?: string[];
}
export interface CheckpointManifest {
  schemaVersion: 1; engineVersion: string; adapterType: CheckpointAdapterType; adapterVersion: string;
  taskId: string | null; stepId: string | null; sequence: number; parentCheckpointId: string | null;
  createdAt: string; compatibility: CheckpointCompatibility; payloadSha256: string;
}
export interface CheckpointRecord { id: string; manifest: CheckpointManifest; payload: unknown; }
export interface CheckpointLease { taskId: string; workspaceId: string; workerId: string; fencingToken: number; }
export interface CheckpointAdapter<TState = unknown, TRestored = TState> {
  readonly type: CheckpointAdapterType; readonly version: string;
  capture(state: TState): Promise<unknown> | unknown;
  restore(payload: unknown, context: { manifest: CheckpointManifest }): Promise<TRestored> | TRestored;
}
export interface AppendCheckpointInput {
  adapterType: CheckpointAdapterType; adapterVersion: string; stepId: string;
  idempotencyKey: string; payload: unknown; compatibility?: CheckpointCompatibility;
}
export interface CheckpointStore {
  loadLatest(lease: CheckpointLease, adapterType: CheckpointAdapterType): Promise<CheckpointRecord | null>;
  append(lease: CheckpointLease, input: AppendCheckpointInput): Promise<CheckpointRecord>;
}
const SENSITIVE_KEY = /password|cookie|set-cookie|token|authorization|secret|credential|private.?key|api.?key|session/i;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
export function isCheckpointAdapterType(v: unknown): v is CheckpointAdapterType {
  return typeof v === "string" && (CHECKPOINT_ADAPTER_TYPES as readonly string[]).includes(v);
}
export function isValidCheckpointId(v: unknown): v is string { return typeof v === "string" && SAFE_ID.test(v); }
export function isValidSemver(v: unknown): v is string { return typeof v === "string" && VERSION.test(v); }
export function isSafeCheckpointPayload(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (depth > MAX_CHECKPOINT_DEPTH) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.every((item) => isSafeCheckpointPayload(item, depth + 1, seen));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, child]) =>
    !SENSITIVE_KEY.test(key) && isSafeCheckpointPayload(child, depth + 1, seen));
}
export function serializeCheckpointPayload(value: unknown): string | null {
  if (!isSafeCheckpointPayload(value)) return null;
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" && new TextEncoder().encode(json).byteLength <= MAX_CHECKPOINT_BYTES ? json : null;
  } catch { return null; }
}
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
export function isCheckpointCompatible(manifest: CheckpointManifest, adapter: Pick<CheckpointAdapter,"type"|"version">, engineVersion = CHECKPOINT_ENGINE_VERSION): boolean {
  if (manifest.schemaVersion !== CHECKPOINT_SCHEMA_VERSION || manifest.adapterType !== adapter.type) return false;
  const checkpointMajor = Number(manifest.adapterVersion.split(".")[0]);
  const adapterMajor = Number(adapter.version.split(".")[0]);
  const engineMajor = Number(engineVersion.split(".")[0]);
  return Number.isInteger(checkpointMajor) && checkpointMajor === adapterMajor &&
    Number(manifest.engineVersion.split(".")[0]) === engineMajor;
}
export function validateCompatibility(value: unknown): CheckpointCompatibility | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const allowed = ["runtime","runtimeVersion","platform","architecture","modelId","modelFormat","requiredFeatures"];
  if (Object.keys(input).some(k => !allowed.includes(k))) return null;
  const result: CheckpointCompatibility = {};
  for (const key of allowed.filter(k => k !== "requiredFeatures")) {
    const entry = input[key];
    if (entry !== undefined) {
      if (typeof entry !== "string" || entry.length > 120) return null;
      (result as Record<string,unknown>)[key] = entry;
    }
  }
  if (input.requiredFeatures !== undefined) {
    if (!Array.isArray(input.requiredFeatures) || input.requiredFeatures.length > 20 ||
      !input.requiredFeatures.every(v => typeof v === "string" && /^[a-z0-9._-]{1,60}$/i.test(v))) return null;
    result.requiredFeatures = input.requiredFeatures as string[];
  }
  return result;
}

export interface WorkflowSnapshot {
  workflowId: string; workflowVersion: string; completedStepIds: string[];
  outputs: Record<string, unknown>; context: Record<string, unknown>;
}
export class WorkflowCheckpointAdapter implements CheckpointAdapter<WorkflowSnapshot, WorkflowSnapshot> {
  readonly type = "workflow" as const; readonly version = "1.0.0";
  capture(state: WorkflowSnapshot): unknown { return state; }
  restore(payload: unknown, _context: { manifest: CheckpointManifest }): WorkflowSnapshot {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("WORKFLOW_CHECKPOINT_INVALID");
    const v = payload as Record<string,unknown>;
    if (typeof v.workflowId !== "string" || typeof v.workflowVersion !== "string" ||
      !Array.isArray(v.completedStepIds) || !v.completedStepIds.every(x => typeof x === "string") ||
      !v.outputs || typeof v.outputs !== "object" || Array.isArray(v.outputs) ||
      !v.context || typeof v.context !== "object" || Array.isArray(v.context)) throw new Error("WORKFLOW_CHECKPOINT_INVALID");
    return { workflowId:v.workflowId, workflowVersion:v.workflowVersion, completedStepIds:v.completedStepIds as string[],
      outputs:v.outputs as Record<string,unknown>, context:v.context as Record<string,unknown> };
  }
}
export interface AIContextMessage { role: "system"|"user"|"assistant"|"tool"; content: string; name?: string; }
export interface AIContextState {
  messages: AIContextMessage[]; model?: { providerId?: string; modelId?: string; modelVersion?: string };
  structuredState?: Record<string, unknown>; generatedArtifactIds?: string[];
}
function redactText(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bAuthorization\s*:\s*Basic\s+[A-Za-z0-9+/=]+/gi, "Authorization: Basic [REDACTED]")
    .replace(/\b(password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*["']?[^ \t\r\n"'&,;]+/gi, "$1=[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]");
}

export class AIContextCheckpointAdapter implements CheckpointAdapter<AIContextState, AIContextState> {
  readonly type = "ai-context" as const; readonly version = "1.0.0";
  capture(state: AIContextState): unknown {
    if (!Array.isArray(state.messages) || state.messages.length > 100) throw new Error("AI_CONTEXT_INVALID");
    const messages = state.messages.map(m => {
      if (!["system","user","assistant","tool"].includes(m.role) || typeof m.content !== "string" || m.content.length > 12000)
        throw new Error("AI_CONTEXT_MESSAGE_INVALID");
      return { role:m.role, content:redactText(m.content), ...(m.name ? {name:m.name.slice(0,80)} : {}) };
    });
    return { messages, ...(state.model ? {model:state.model} : {}),
      ...(state.structuredState ? {structuredState:state.structuredState} : {}),
      ...(state.generatedArtifactIds ? {generatedArtifactIds:state.generatedArtifactIds.slice(0,100)} : {}) };
  }
  restore(payload: unknown): AIContextState {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("AI_CONTEXT_CHECKPOINT_INVALID");
    const v = payload as Record<string,unknown>;
    if (!Array.isArray(v.messages) || v.messages.length > 100) throw new Error("AI_CONTEXT_CHECKPOINT_INVALID");
    const messages = v.messages.map(m => {
      if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("AI_CONTEXT_CHECKPOINT_INVALID");
      const x=m as Record<string,unknown>;
      if (!["system","user","assistant","tool"].includes(String(x.role)) || typeof x.content !== "string")
        throw new Error("AI_CONTEXT_CHECKPOINT_INVALID");
      return {role:x.role as AIContextMessage["role"],content:x.content,...(typeof x.name==="string"?{name:x.name}:{})};
    });
    return {messages, ...(v.model && typeof v.model==="object" ? {model:v.model as AIContextState["model"]}:{}),
      ...(v.structuredState && typeof v.structuredState==="object" ? {structuredState:v.structuredState as Record<string,unknown>}:{}),
      ...(Array.isArray(v.generatedArtifactIds) ? {generatedArtifactIds:v.generatedArtifactIds.filter((x):x is string=>typeof x==="string")}: {})};
  }
}
export interface WorkflowStep {
  id: string;
  run(input: { context: Record<string,unknown>; outputs: Record<string,unknown>; taskId: string }): Promise<unknown>;
  auxiliaryCheckpoint?: { adapter: CheckpointAdapter<any,any>; capture: (snapshot: WorkflowSnapshot) => unknown | Promise<unknown> };
}
export interface WorkflowRunInput {
  taskId: string; workspaceId: string; workerId: string; fencingToken: number;
  workflowId: string; workflowVersion: string; initialContext?: Record<string,unknown>;
  steps: WorkflowStep[]; compatibility?: CheckpointCompatibility;
  auxiliaryCheckpoint?: { adapter: CheckpointAdapter<any,any>; state: unknown; stepId?: string };
}
export class WorkflowRecoveryEngine {
  constructor(private readonly store: CheckpointStore, private readonly adapter = new WorkflowCheckpointAdapter()) {}
  async run(input: WorkflowRunInput): Promise<WorkflowSnapshot> {
    if (!input.taskId || !input.workspaceId || !input.workerId || !Number.isSafeInteger(input.fencingToken) ||
      input.fencingToken < 1 || !input.workflowId || !isValidSemver(input.workflowVersion)) throw new Error("WORKFLOW_RUN_INVALID");
    const ids = new Set<string>();
    for (const step of input.steps) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(step.id) || ids.has(step.id)) throw new Error("WORKFLOW_STEP_ID_INVALID");
      ids.add(step.id);
    }
    const lease: CheckpointLease = {taskId:input.taskId,workspaceId:input.workspaceId,workerId:input.workerId,fencingToken:input.fencingToken};
    const latest = await this.store.loadLatest(lease,"workflow");
    let snapshot: WorkflowSnapshot;
    if (latest) {
      if (!isCheckpointCompatible(latest.manifest,this.adapter) || latest.manifest.taskId !== input.taskId)
        throw new Error("WORKFLOW_CHECKPOINT_INCOMPATIBLE");
      snapshot = await this.adapter.restore(latest.payload,{manifest:latest.manifest});
      if (snapshot.workflowId !== input.workflowId || snapshot.workflowVersion !== input.workflowVersion)
        throw new Error("WORKFLOW_VERSION_MISMATCH");
    } else {
      snapshot = {workflowId:input.workflowId,workflowVersion:input.workflowVersion,completedStepIds:[],outputs:{},context:input.initialContext??{}};
      await this.save(lease,snapshot,"__start__",input.compatibility);
    }
    if (input.auxiliaryCheckpoint) {
      const auxiliary = input.auxiliaryCheckpoint;
      const payload = await auxiliary.adapter.capture(auxiliary.state);
      await this.store.append(lease,{adapterType:auxiliary.adapter.type,adapterVersion:auxiliary.adapter.version,
        stepId:auxiliary.stepId??"__context__",idempotencyKey:"wf:"+await sha256Hex(input.workflowId+"|"+input.workflowVersion+"|context|"+auxiliary.adapter.type),
        payload,compatibility:input.compatibility});
    }
    for (const step of input.steps) {
      if (snapshot.completedStepIds.includes(step.id)) {
        if (step.auxiliaryCheckpoint) await this.saveStepAuxiliary(lease,input,step,snapshot);
        continue;
      }
      const output = await step.run({context:snapshot.context,outputs:snapshot.outputs,taskId:input.taskId});
      if (!isSafeCheckpointPayload(output)) throw new Error("WORKFLOW_STEP_OUTPUT_NOT_CHECKPOINT_SAFE");
      snapshot = {...snapshot,outputs:{...snapshot.outputs,[step.id]:output},completedStepIds:[...snapshot.completedStepIds,step.id]};
      await this.save(lease,snapshot,step.id,input.compatibility);
      if (step.auxiliaryCheckpoint) await this.saveStepAuxiliary(lease,input,step,snapshot);
    }
    return snapshot;
  }
  private async saveStepAuxiliary(lease:CheckpointLease,input:WorkflowRunInput,step:WorkflowStep,snapshot:WorkflowSnapshot):Promise<void>{
    const auxiliary=step.auxiliaryCheckpoint!;
    const captured=await auxiliary.capture(snapshot);
    const payload=await auxiliary.adapter.capture(captured);
    await this.store.append(lease,{adapterType:auxiliary.adapter.type,adapterVersion:auxiliary.adapter.version,
      stepId:step.id+":context",
      idempotencyKey:"wf:"+await sha256Hex(input.workflowId+"|"+input.workflowVersion+"|"+step.id+"|"+auxiliary.adapter.type),
      payload,compatibility:input.compatibility});
  }
  private async save(lease: CheckpointLease,snapshot:WorkflowSnapshot,stepId:string,compatibility?:CheckpointCompatibility):Promise<void>{
    const payload=await this.adapter.capture(snapshot);
    await this.store.append(lease,{adapterType:this.adapter.type,adapterVersion:this.adapter.version,stepId,
      idempotencyKey:"wf:"+await sha256Hex(snapshot.workflowId+"|"+snapshot.workflowVersion+"|"+stepId+"|workflow"),payload,compatibility});
  }
}

export * from "./adapters.js";
