import {
  RuntimeCheckpointAdapter, TerminalCheckpointAdapter,
  type RuntimeSessionSnapshot, type TerminalSessionSnapshot, type CheckpointManifest,
} from "@bigfish/checkpoint-sdk";

const terminalAdapter = new TerminalCheckpointAdapter();
const runtimeAdapter = new RuntimeCheckpointAdapter();

function manifest(adapterType: "terminal" | "runtime", adapterVersion: string): CheckpointManifest {
  return { schemaVersion: 1, engineVersion: "1.1.0", adapterType, adapterVersion,
    taskId: null, stepId: null, sequence: 0, parentCheckpointId: null,
    createdAt: new Date().toISOString(), compatibility: {}, payloadSha256: "" };
}

async function request<T>(apiBase: string, token: string, path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", "Bearer " + token);
  if (init?.body) headers.set("Content-Type", "application/json");
  const response = await fetch(apiBase.replace(/\/+$/, "") + path, { ...init, headers });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "CHECKPOINT_HOST_REQUEST_FAILED");
  return body as unknown as T;
}

export async function saveTerminalSession(
  apiBase: string, token: string, snapshot: TerminalSessionSnapshot,
): Promise<void> {
  const payload = terminalAdapter.capture(snapshot);
  await request(apiBase, token, "/v1/terminal/sessions/" + encodeURIComponent(snapshot.sessionId) + "/checkpoint", {
    method: "POST", body: JSON.stringify(payload),
  });
}

export async function restoreTerminalSession(
  apiBase: string, token: string, sessionId: string,
): Promise<TerminalSessionSnapshot | null> {
  try {
    const result = await request<{session: unknown}>(apiBase, token,
      "/v1/terminal/sessions/" + encodeURIComponent(sessionId) + "/checkpoint");
    return terminalAdapter.restore(result.session, { manifest: manifest("terminal", terminalAdapter.version) });
  } catch (error) {
    if (error instanceof Error && error.message === "SESSION_NOT_FOUND") return null;
    throw error;
  }
}

export async function listTerminalSessions(apiBase: string, token: string): Promise<TerminalSessionSnapshot[]> {
  const result = await request<{sessions: unknown[]}>(apiBase, token, "/v1/terminal/sessions");
  if (!Array.isArray(result.sessions)) throw new Error("INVALID_TERMINAL_SESSION_LIST");
  return result.sessions.map((session) =>
    terminalAdapter.restore(session, { manifest: manifest("terminal", terminalAdapter.version) }));
}

export async function saveRuntimeCheckpoint(
  apiBase: string, token: string, snapshot: RuntimeSessionSnapshot,
): Promise<void> {
  const payload = runtimeAdapter.capture(snapshot);
  await request(apiBase, token, "/v1/checkpoints/runtime", { method: "POST", body: JSON.stringify(payload) });
}

export async function restoreRuntimeCheckpoint(
  apiBase: string, token: string,
): Promise<RuntimeSessionSnapshot> {
  const result = await request<unknown>(apiBase, token, "/v1/checkpoints/runtime");
  return runtimeAdapter.restore(result, { manifest: manifest("runtime", runtimeAdapter.version) });
}
