import type { CheckpointAdapter, CheckpointManifest } from "./index.js";

const SENSITIVE_VALUE_PATTERNS = [
  /(["']?(?:password|passwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^"'\\s,;}]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];
function redactCheckpointText(value: string): string {
  return SENSITIVE_VALUE_PATTERNS.reduce((text, pattern, index) =>
    text.replace(pattern, index === 0 ? "$1=[REDACTED]" : "Bearer [REDACTED]"), value);
}

export interface BrowserSessionSnapshot {
  taskId: string;
  title: string;
  phase: "claimed" | "result_ready";
  result?: string;
  tabUrls?: string[];
  savedAt?: number;
}
export class BrowserCheckpointAdapter implements CheckpointAdapter<BrowserSessionSnapshot, BrowserSessionSnapshot> {
  readonly type = "browser" as const;
  readonly version = "1.0.0";
  capture(state: BrowserSessionSnapshot): unknown {
    if (!state.taskId || typeof state.title !== "string" || !["claimed", "result_ready"].includes(state.phase))
      throw new Error("BROWSER_CHECKPOINT_INVALID");
    return {
      taskId: state.taskId, title: state.title.slice(0, 500), phase: state.phase,
      ...(typeof state.result === "string" ? { result: redactCheckpointText(state.result.slice(0, 12000)) } : {}),
      ...(Array.isArray(state.tabUrls) ? { tabUrls: state.tabUrls.filter((url) => typeof url === "string").slice(0, 20) } : {}),
      ...(Number.isFinite(state.savedAt) ? { savedAt: state.savedAt } : {}),
    };
  }
  restore(payload: unknown, _context: { manifest: CheckpointManifest }): BrowserSessionSnapshot {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("BROWSER_CHECKPOINT_INVALID");
    const v = payload as Record<string, unknown>;
    if (typeof v.taskId !== "string" || typeof v.title !== "string" || !["claimed", "result_ready"].includes(String(v.phase)))
      throw new Error("BROWSER_CHECKPOINT_INVALID");
    return { taskId: v.taskId, title: v.title, phase: v.phase as BrowserSessionSnapshot["phase"],
      ...(typeof v.result === "string" ? { result: redactCheckpointText(v.result) } : {}),
      ...(Array.isArray(v.tabUrls) ? { tabUrls: v.tabUrls.filter((x): x is string => typeof x === "string") } : {}),
      ...(typeof v.savedAt === "number" ? { savedAt: v.savedAt } : {}) };
  }
}

export interface TerminalCommandSnapshot { commandId:string; command:string; output:string; exitCode:number; completedAt:number; }
export interface TerminalSessionSnapshot {
  sessionId: string; workingDirectory: string; shell: "bash" | "sh" | "zsh" | "unknown" | "restricted";
  lastCommandId?: string; lastExitCode?: number | null; outputTail?: string;
  commandHistory?: TerminalCommandSnapshot[]; createdAt?: number; interrupted?: boolean;
}
export class TerminalCheckpointAdapter implements CheckpointAdapter<TerminalSessionSnapshot, TerminalSessionSnapshot> {
  readonly type = "terminal" as const;
  readonly version = "1.0.0";
  capture(state: TerminalSessionSnapshot): unknown {
    if (!state.sessionId || typeof state.workingDirectory !== "string" ||
      !["bash", "sh", "zsh", "unknown", "restricted"].includes(state.shell)) throw new Error("TERMINAL_CHECKPOINT_INVALID");
    const commandHistory = Array.isArray(state.commandHistory) ? state.commandHistory.slice(-100).map((entry) => {
      if (!entry || !/^[a-zA-Z0-9-]{8,80}$/.test(entry.commandId) || typeof entry.command !== "string" || entry.command.length > 1000 ||
        typeof entry.output !== "string" || entry.output.length > 8000 || !Number.isInteger(entry.exitCode) || !Number.isFinite(entry.completedAt))
        throw new Error("TERMINAL_CHECKPOINT_HISTORY_INVALID");
      return { commandId:entry.commandId, command:redactCheckpointText(entry.command), output:redactCheckpointText(entry.output), exitCode:entry.exitCode, completedAt:entry.completedAt };
    }) : undefined;
    return { sessionId: state.sessionId, workingDirectory: state.workingDirectory.slice(0, 1024), shell: state.shell,
      ...(state.lastCommandId ? { lastCommandId: state.lastCommandId.slice(0, 120) } : {}),
      ...(typeof state.lastExitCode === "number" || state.lastExitCode === null ? { lastExitCode: state.lastExitCode } : {}),
      ...(typeof state.outputTail === "string" ? { outputTail: redactCheckpointText(state.outputTail.slice(-8000)) } : {}),
      ...(commandHistory ? { commandHistory } : {}), ...(Number.isFinite(state.createdAt) ? { createdAt:state.createdAt } : {}),
      interrupted: state.interrupted === true };
  }
  restore(payload: unknown, _context: { manifest: CheckpointManifest }): TerminalSessionSnapshot {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("TERMINAL_CHECKPOINT_INVALID");
    const v = payload as Record<string, unknown>;
    if (typeof v.sessionId !== "string" || typeof v.workingDirectory !== "string" ||
      !["bash", "sh", "zsh", "unknown", "restricted"].includes(String(v.shell))) throw new Error("TERMINAL_CHECKPOINT_INVALID");
    const commandHistory = Array.isArray(v.commandHistory) ? v.commandHistory.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("TERMINAL_CHECKPOINT_HISTORY_INVALID");
      const item=entry as Record<string,unknown>;
      if (typeof item.commandId!=="string" || !/^[a-zA-Z0-9-]{8,80}$/.test(item.commandId) || typeof item.command!=="string" ||
        item.command.length>1000 || typeof item.output!=="string" || item.output.length>8000 || !Number.isInteger(item.exitCode) ||
        typeof item.completedAt!=="number" || !Number.isFinite(item.completedAt)) throw new Error("TERMINAL_CHECKPOINT_HISTORY_INVALID");
      return {commandId:item.commandId,command:redactCheckpointText(item.command),output:redactCheckpointText(item.output),exitCode:item.exitCode as number,completedAt:item.completedAt};
    }) : undefined;
    if(commandHistory && commandHistory.length>100) throw new Error("TERMINAL_CHECKPOINT_HISTORY_INVALID");
    return { sessionId:v.sessionId, workingDirectory:v.workingDirectory, shell:v.shell as TerminalSessionSnapshot["shell"],
      ...(typeof v.lastCommandId==="string"?{lastCommandId:v.lastCommandId}:{}),
      ...(typeof v.lastExitCode==="number"||v.lastExitCode===null?{lastExitCode:v.lastExitCode as number|null}:{}),
      ...(typeof v.outputTail==="string"?{outputTail:redactCheckpointText(v.outputTail)}:{}), ...(commandHistory?{commandHistory}:{}),
      ...(typeof v.createdAt==="number"?{createdAt:v.createdAt}:{}), interrupted:v.interrupted===true };
  }
}

export interface RuntimeSessionSnapshot {
  runtimeId: string;
  runtimeVersion: string;
  modelIds: string[];
  queuedTaskIds: string[];
  status: "ready" | "offline" | "draining";
  capturedAt: number;
}
export class RuntimeCheckpointAdapter implements CheckpointAdapter<RuntimeSessionSnapshot, RuntimeSessionSnapshot> {
  readonly type = "runtime" as const;
  readonly version = "1.0.0";
  capture(state: RuntimeSessionSnapshot): unknown {
    if (!state.runtimeId || !state.runtimeVersion || !["ready", "offline", "draining"].includes(state.status) ||
      !Number.isFinite(state.capturedAt)) throw new Error("RUNTIME_CHECKPOINT_INVALID");
    return { runtimeId: state.runtimeId, runtimeVersion: state.runtimeVersion,
      modelIds: state.modelIds.filter((x) => typeof x === "string").slice(0, 20),
      queuedTaskIds: state.queuedTaskIds.filter((x) => typeof x === "string").slice(0, 100),
      status: state.status, capturedAt: state.capturedAt };
  }
  restore(payload: unknown, _context: { manifest: CheckpointManifest }): RuntimeSessionSnapshot {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("RUNTIME_CHECKPOINT_INVALID");
    const v = payload as Record<string, unknown>;
    if (typeof v.runtimeId !== "string" || typeof v.runtimeVersion !== "string" ||
      !Array.isArray(v.modelIds) || !Array.isArray(v.queuedTaskIds) ||
      !["ready", "offline", "draining"].includes(String(v.status)) || typeof v.capturedAt !== "number")
      throw new Error("RUNTIME_CHECKPOINT_INVALID");
    return { runtimeId: v.runtimeId, runtimeVersion: v.runtimeVersion,
      modelIds: v.modelIds.filter((x): x is string => typeof x === "string"),
      queuedTaskIds: v.queuedTaskIds.filter((x): x is string => typeof x === "string"),
      status: v.status as RuntimeSessionSnapshot["status"], capturedAt: v.capturedAt };
  }
}
