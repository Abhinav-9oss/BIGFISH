import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";


function makeTerminalTicket(secret, payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return encoded + "." + createHmac("sha256", secret).update(encoded).digest("base64url");
}

function rawWebSocket(port, token, ticket, origin = "http://localhost:5173") {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0), handshake = false, messages = [], waiters = [];
    let settled = false;
    const api = {
      socket,
      sendText(value) {
        const payload = Buffer.from(value, "utf8"), mask = randomBytes(4);
        let header;
        if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
        else { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2); }
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
        socket.write(Buffer.concat([header, mask, masked]));
      },
      nextMessage() {
        if (messages.length) return Promise.resolve(messages.shift());
        return new Promise((res, rej) => waiters.push({ res, rej }));
      },
      close() { socket.end(); },
    };
    socket.on("error", error => { if (!settled) { settled = true; reject(error); } });
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!handshake) {
        const boundary = buffer.indexOf("\r\n\r\n");
        if (boundary < 0) return;
        const headers = buffer.subarray(0, boundary).toString("utf8");
        buffer = buffer.subarray(boundary + 4);
        handshake = true;
        settled = true;
        resolve({ ...api, statusLine: headers.split("\r\n")[0] });
      }
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f, offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; const size = buffer.readBigUInt64BE(2); if (size > 8192n) return socket.destroy(); length = Number(size); offset = 10; }
        if (buffer.length < offset + length) return;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);
        if (opcode === 0x1) {
          const value = payload.toString("utf8");
          const waiter = waiters.shift();
          if (waiter) waiter.res(value); else messages.push(value);
        }
      }
    });
    socket.on("connect", () => {
      const key = randomBytes(16).toString("base64");
      socket.write([
        "GET /v1/terminal/ws HTTP/1.1",
        "Host: 127.0.0.1:" + port,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: " + key,
        "Sec-WebSocket-Version: 13",
        "X-BIGFISH-Terminal-Ticket: " + ticket,
        "Origin: " + origin,
        "", "",
      ].join("\r\n"));
    });
    socket.setTimeout(3000, () => { if (!settled) { settled = true; socket.destroy(); reject(new Error("WebSocket handshake timed out")); } });
  });
}

test("runtime rejects malformed requests and safely caps concurrency", async () => {
  const upstream = createServer(async (req, res) => {
    if (req.url === "/api/tags") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "qwen2.5:3b" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      await delay(250);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === "object");

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const probeAddress = probe.address();
  assert.ok(probeAddress && typeof probeAddress === "object");
  const port = probeAddress.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  const checkpointDir = await mkdtemp(join(tmpdir(), "bigfish-runtime-test-"));
  const token = "test-runtime-token-that-is-at-least-32-characters";
  const ticketSecret = "test-terminal-ticket-secret-at-least-32-characters";
  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [runtimeFile], {
    env: {
      ...process.env,
      PORT: String(port),
      LOCAL_RUNTIME_TOKEN: token, TERMINAL_TICKET_SECRET: ticketSecret,
      OLLAMA_BASE_URL: `http://127.0.0.1:${upstreamAddress.port}`,
      LOCAL_MODEL_IDS: "qwen2.5:3b",
      MAX_CONCURRENCY: "not-a-number",
      CHECKPOINT_DIR: checkpointDir,
    },
    stdio: "ignore",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const payload = { model: "qwen2.5:3b", messages: [{ role: "user", content: "hello" }], max_tokens: 32, stream: false };

  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Runtime exited before readiness");
      try {
        const response = await fetch(baseUrl + "/health", { headers });
        if (response.ok) { ready = true; break; }
      } catch { /* Wait for the runtime to bind its port. */ }
      await delay(50);
    }
    assert.equal(ready, true, "runtime should become healthy");

    const invalidRole = await fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers,
      body: JSON.stringify({ ...payload, messages: [{ role: "tool", content: "blocked" }] }),
    });
    assert.equal(invalidRole.status, 400);

    const invalidTokens = await fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify({ ...payload, max_tokens: -1 }),
    });
    assert.equal(invalidTokens.status, 400);

    const first = fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    await delay(40);
    const second = await fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    assert.equal(second.status, 429, "invalid concurrency must safely default to one");
    assert.equal((await first).status, 200);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(1000)]);
    await new Promise((resolve) => upstream.close(() => resolve()));
    await rm(checkpointDir, { recursive: true, force: true });
  }
});

test("terminal and runtime checkpoints survive runtime process restart", async () => {
  const checkpointDir = await mkdtemp(join(tmpdir(), "bigfish-recovery-test-"));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const token = "test-runtime-token-that-is-at-least-32-characters";
  const ticketSecret = "test-terminal-ticket-secret-at-least-32-characters";
  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const baseUrl = "http://127.0.0.1:" + port;
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const start = () => spawn(process.execPath, [runtimeFile], { env: {
    ...process.env, PORT: String(port), LOCAL_RUNTIME_TOKEN: token, TERMINAL_TICKET_SECRET: ticketSecret, OLLAMA_BASE_URL: "http://127.0.0.1:9",
    LOCAL_MODEL_IDS: "qwen2.5:3b", CHECKPOINT_DIR: checkpointDir,
  }, stdio: "ignore" });
  const waitReady = async (child) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Runtime exited before readiness");
      try { const response = await fetch(baseUrl + "/v1/checkpoints/runtime", { headers }); if (response.ok) return; } catch {}
      await delay(50);
    }
    throw new Error("Runtime did not become ready");
  };
  let child = start();
  try {
    await waitReady(child);
    const terminal = { sessionId: "terminal-1", workspaceId: "personal_test", workingDirectory: "/workspace", shell: "restricted",
      lastCommandId: "step-0001", lastExitCode: 0, outputTail: "completed step one",
      commandHistory: [{commandId:"step-0001",command:"echo completed",output:"completed step one",exitCode:0,completedAt:Date.now()}], interrupted: false };
    const savedTerminal = await fetch(baseUrl + "/v1/terminal/sessions/terminal-1/checkpoint", {
      method: "POST", headers, body: JSON.stringify(terminal),
    });
    assert.equal(savedTerminal.status, 200);
    const repeatedTerminal = await fetch(baseUrl + "/v1/terminal/sessions/terminal-1/checkpoint", {
      method: "POST", headers, body: JSON.stringify(terminal),
    });
    assert.equal(repeatedTerminal.status, 200);
    const savedRuntime = await fetch(baseUrl + "/v1/checkpoints/runtime", {
      method: "POST", headers, body: JSON.stringify({ queuedTaskIds: ["task-pending", "task-pending"] }),
    });
    assert.equal(savedRuntime.status, 200);
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(1000)]);
    child = start();
    await waitReady(child);
    const runtimeResponse = await fetch(baseUrl + "/v1/checkpoints/runtime", { headers });
    const runtime = await runtimeResponse.json();
    assert.equal(runtime.status, "offline", "runtime must not pretend the old process survived");
    assert.deepEqual(runtime.queuedTaskIds, ["task-pending"], "queued tasks are deduplicated and restored");
    const terminalResponse = await fetch(baseUrl + "/v1/terminal/sessions/terminal-1/checkpoint?workspaceId=personal_test", { headers });
    const restored = await terminalResponse.json();
    assert.equal(restored.session.interrupted, true, "restored terminal sessions must be marked interrupted");
    assert.equal(restored.session.outputTail, "completed step one", "completed output is preserved");
    assert.equal(restored.session.commandHistory.length, 1, "completed command history is restored");
    const listResponse = await fetch(baseUrl + "/v1/terminal/sessions", { headers });
    const list = await listResponse.json();
    assert.equal(list.sessions.length, 1, "repeated saves must not duplicate a session");
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(1000)]);
    await rm(checkpointDir, { recursive: true, force: true });
  }
});


test("restricted terminal commands are workspace-isolated and idempotent", async () => {
  const checkpointDir = await mkdtemp(join(tmpdir(), "bigfish-terminal-test-"));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const token = "test-runtime-token-that-is-at-least-32-characters";
  const ticketSecret = "test-terminal-ticket-secret-at-least-32-characters";
  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [runtimeFile], { env: {
    ...process.env, PORT: String(port), LOCAL_RUNTIME_TOKEN: token, TERMINAL_TICKET_SECRET: ticketSecret, OLLAMA_BASE_URL: "http://127.0.0.1:9",
    LOCAL_MODEL_IDS: "qwen2.5:3b", CHECKPOINT_DIR: checkpointDir,
  }, stdio: "ignore" });
  const baseUrl = "http://127.0.0.1:" + port;
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const execute = (workspaceId, sessionId, commandId, command) => fetch(baseUrl + "/v1/terminal/execute", {
    method: "POST", headers, body: JSON.stringify({ workspaceId, sessionId, commandId, command }),
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Runtime exited before readiness");
      try {
        const response = await fetch(baseUrl + "/v1/terminal/sessions?workspaceId=personal_test", { headers });
        if (response.ok) { ready = true; break; }
      } catch {}
      await delay(50);
    }
    assert.equal(ready, true);
    const created = await execute("personal_test", "session-a", "command-00000001", "touch note.txt");
    assert.equal(created.status, 200);
    const duplicate = await execute("personal_test", "session-a", "command-00000001", "touch note.txt");
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).duplicate, true, "replayed command IDs must not execute twice");
    const write = await execute("personal_test", "session-a", "command-00000002", "write note.txt saved-content");
    assert.equal(write.status, 200);
    const read = await execute("personal_test", "session-a", "command-00000006", "cat note.txt");
    assert.equal((await read.json()).output, "saved-content");
    const echo = await execute("personal_test", "session-a", "command-00000007", "echo persistent");
    assert.equal((await echo.json()).output, "persistent");
    const traversal = await execute("personal_test", "session-a", "command-00000008", "cat ../outside.txt");
    assert.equal(traversal.status, 400, "workspace traversal must be rejected");
    const shell = await execute("personal_test", "session-a", "command-00000009", "echo safe; whoami");
    assert.equal(shell.status, 400, "shell operators must be rejected");
    const otherWorkspace = await execute("personal_other", "session-a", "command-00000010", "ls");
    assert.equal((await otherWorkspace.json()).output, "(empty directory)", "workspaces must not share files");
    const sessions = await fetch(baseUrl + "/v1/terminal/sessions?workspaceId=personal_test", { headers });
    const data = await sessions.json();
    assert.equal(data.sessions.length, 1);
    assert.match(data.sessions[0].outputTail, /echo persistent/);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(1000)]);
    await rm(checkpointDir, { recursive: true, force: true });
  }
});


test("terminal WebSocket requires a signed one-use ticket and executes only restricted commands", async () => {
  const checkpointDir = await mkdtemp(join(tmpdir(), "bigfish-terminal-ws-test-"));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const token = "test-runtime-token-that-is-at-least-32-characters";
  const ticketSecret = "test-terminal-ticket-secret-at-least-32-characters";
  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  let child = spawn(process.execPath, [runtimeFile], { env: {
    ...process.env, PORT: String(port), LOCAL_RUNTIME_TOKEN: token, TERMINAL_TICKET_SECRET: ticketSecret,
    OLLAMA_BASE_URL: "http://127.0.0.1:9", LOCAL_MODEL_IDS: "qwen2.5:3b", CHECKPOINT_DIR: checkpointDir,
  }, stdio: "ignore" });
  const baseUrl = "http://127.0.0.1:" + port;
  const origin = "http://localhost:5173";
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const makeTicket = (nonce = randomBytes(24).toString("hex")) => {
    const now = Math.floor(Date.now() / 1000);
    return makeTerminalTicket(ticketSecret, { v: 1, sub: "user-test", workspaceId: "personal_test",
      sessionId: "ws-session", origin, nonce, iat: now, exp: now + 30 });
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Runtime exited before readiness");
      try {
        const response = await fetch(baseUrl + "/v1/terminal/sessions?workspaceId=personal_test", { headers });
        if (response.ok) { ready = true; break; }
      } catch {}
      await delay(50);
    }
    assert.equal(ready, true);
    const invalid = await rawWebSocket(port, token, "forged.ticket", origin);
    assert.match(invalid.statusLine, /401/);
    invalid.close();

    const ticket = makeTicket();
    const socket = await rawWebSocket(port, token, ticket, origin);
    assert.match(socket.statusLine, /101 Switching Protocols/);
    const greeting = JSON.parse(await socket.nextMessage());
    assert.equal(greeting.type, "ready");
    socket.sendText(JSON.stringify({ type: "command", commandId: "ws-command-0001", command: "echo realtime" }));
    const result = JSON.parse(await socket.nextMessage());
    assert.equal(result.type, "result");
    assert.equal(result.output, "realtime");
    assert.equal(result.duplicate, false);

    socket.sendText(JSON.stringify({ type: "command", commandId: "ws-command-0001", command: "echo realtime" }));
    const duplicate = JSON.parse(await socket.nextMessage());
    assert.equal(duplicate.duplicate, true, "command IDs must remain idempotent over WebSocket");

    socket.sendText(JSON.stringify({ type: "command", commandId: "ws-command-0002", command: "echo safe; whoami" }));
    const rejected = JSON.parse(await socket.nextMessage());
    assert.equal(rejected.type, "error");
    assert.equal(rejected.error, "SHELL_SYNTAX_DISABLED", "shell operators must remain blocked over WebSocket");
    socket.close();

    await delay(30);
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(1000)]);
    child = spawn(process.execPath, [runtimeFile], { env: {
      ...process.env, PORT: String(port), LOCAL_RUNTIME_TOKEN: token, TERMINAL_TICKET_SECRET: ticketSecret,
      OLLAMA_BASE_URL: "http://127.0.0.1:9", LOCAL_MODEL_IDS: "qwen2.5:3b", CHECKPOINT_DIR: checkpointDir,
    }, stdio: "ignore" });
    let restarted = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Restarted runtime exited before readiness");
      try {
        const response = await fetch(baseUrl + "/v1/terminal/sessions?workspaceId=personal_test", { headers });
        if (response.ok) { restarted = true; break; }
      } catch {}
      await delay(50);
    }
    assert.equal(restarted, true, "runtime should reload persisted ticket nonces");
    const replay = await rawWebSocket(port, token, ticket, origin);
    assert.match(replay.statusLine, /401/, "a consumed one-use ticket must not be replayable");
    replay.close();
    const sessions = await fetch(baseUrl + "/v1/terminal/sessions?workspaceId=personal_test", { headers });
    const data = await sessions.json();
    assert.equal(data.sessions.length, 1);
    assert.match(data.sessions[0].outputTail, /echo realtime/);
    const checkpointResponse=await fetch(baseUrl+"/v1/terminal/sessions/ws-session/checkpoint?workspaceId=personal_test",{headers});
    assert.equal(checkpointResponse.status,200);
    const checkpoint=await checkpointResponse.json();
    assert.equal(checkpoint.session.interrupted,true,"terminal must be marked interrupted after host restart");
    assert.equal(checkpoint.session.commandHistory.length,1,"completed WebSocket command history must survive restart");
    const restoredSocket=await rawWebSocket(port,token,makeTicket(),origin);
    assert.match(restoredSocket.statusLine,/101 Switching Protocols/);
    const restoredReady=JSON.parse(await restoredSocket.nextMessage());
    assert.equal(restoredReady.type,"ready");
    assert.equal(restoredReady.interrupted,true,"reconnect must report the interrupted session");
    assert.equal(restoredReady.commandHistory.length,1,"reconnect must return saved command history");
    restoredSocket.close();
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(1000)]);
    await rm(checkpointDir, { recursive: true, force: true });
  }
});
