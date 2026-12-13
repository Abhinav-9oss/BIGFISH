import http from "node:http";
import net from "node:net";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const ALLOWED_PORTS = new Set([80, 443]);
const MAX_HEADER_BYTES = 16 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;

function privateIpv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && ((b === 0 && (c === 2 || (c === 0 && parts[3] !== 9 && parts[3] !== 10))) || b === 168 || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113);
}

function expandIpv6(address) {
  const value = address.toLowerCase().split("%")[0];
  if (value.includes(".")) return null;
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const parts = [...left, ...Array(missing).fill("0"), ...right];
  if (parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return parts.map((part) => Number.parseInt(part, 16));
}

function privateIpv6(address) {
  const value = address.toLowerCase().split("%")[0];
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateIpv4(mapped[1]);
  const parts = expandIpv6(value);
  if (!parts) return true;
  if (parts.every((part) => part === 0)) return true;
  if (parts.slice(0, 7).every((part) => part === 0) && parts[7] === 1) return true;
  if ((parts[0] & 0xfe00) === 0xfc00) return true; // Unique-local.
  if ((parts[0] & 0xffc0) === 0xfe80) return true; // Link-local.
  if ((parts[0] & 0xff00) === 0xff00) return true; // Multicast.
  if ((parts[0] & 0xe000) !== 0x2000) return true; // Not global unicast 2000::/3.
  if (parts[0] === 0x2002 || parts[0] === 0x3fff) return true;
  if (parts[0] === 0x2001 && (parts[1] <= 0x01ff || parts[1] === 0x0db8)) return true; // Special-purpose and documentation ranges.
  return false;
}

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !privateIpv4(address);
  if (family === 6) return !privateIpv6(address);
  return false;
}

function isTestLoopback(address, allowLoopbackForTests) {
  return allowLoopbackForTests && address === "127.0.0.1";
}

export async function resolvePinnedAddress(host, {
  resolver = lookup,
  allowLoopbackForTests = false,
} = {}) {
  const normalizedHost = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!normalizedHost || normalizedHost.includes("%")) {
    throw Object.assign(new Error("EGRESS_INVALID_HOST"), { statusCode: 400 });
  }
  const literalFamily = isIP(normalizedHost);
  if (literalFamily) {
    if (!isPublicAddress(normalizedHost) && !isTestLoopback(normalizedHost, allowLoopbackForTests)) {
      throw Object.assign(new Error("EGRESS_PRIVATE_DESTINATION_BLOCKED"), { statusCode: 403 });
    }
    return { address: normalizedHost, family: literalFamily };
  }

  let answers;
  try {
    answers = await resolver(normalizedHost, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error("EGRESS_DNS_RESOLUTION_FAILED"), { statusCode: 502 });
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    throw Object.assign(new Error("EGRESS_DNS_EMPTY_ANSWER"), { statusCode: 502 });
  }
  // Reject mixed answer sets: choosing only the public record would leave room
  // for resolver/client disagreement and unsafe fallback behavior.
  for (const answer of answers) {
    if (!answer || !isPublicAddress(answer.address)) {
      throw Object.assign(new Error("EGRESS_PRIVATE_DESTINATION_BLOCKED"), { statusCode: 403 });
    }
  }
  const selected = answers[0];
  return { address: selected.address, family: selected.family || isIP(selected.address) };
}

function parseHttpTarget(request, allowLoopbackForTests) {
  let url;
  try { url = new URL(request.url); }
  catch { throw Object.assign(new Error("EGRESS_ABSOLUTE_HTTP_URL_REQUIRED"), { statusCode: 400 }); }
  if (url.protocol !== "http:" || url.username || url.password || url.hash) {
    throw Object.assign(new Error("EGRESS_HTTP_TARGET_NOT_ALLOWED"), { statusCode: 403 });
  }
  const port = Number(url.port || 80);
  const testLocalTarget = allowLoopbackForTests && url.hostname === "127.0.0.1";
  if ((!ALLOWED_PORTS.has(port) || port !== 80) && !testLocalTarget) {
    throw Object.assign(new Error("EGRESS_PORT_NOT_ALLOWED"), { statusCode: 403 });
  }
  if (request.headers.upgrade || /(?:^|,)\s*upgrade(?:,|$)/i.test(request.headers.connection || "")) {
    throw Object.assign(new Error("EGRESS_PROTOCOL_UPGRADE_NOT_ALLOWED"), { statusCode: 403 });
  }
  if (!request.headers.host || request.headers.host.toLowerCase() !== url.host.toLowerCase()) {
    throw Object.assign(new Error("EGRESS_HOST_HEADER_MISMATCH"), { statusCode: 400 });
  }
  return { url, host: url.hostname, port };
}

function parseConnectTarget(authority) {
  let url;
  try { url = new URL("https://" + authority); }
  catch { throw Object.assign(new Error("EGRESS_CONNECT_AUTHORITY_INVALID"), { statusCode: 400 }); }
  const port = Number(url.port || 443);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash
      || !url.hostname || port !== 443) {
    throw Object.assign(new Error("EGRESS_CONNECT_TARGET_NOT_ALLOWED"), { statusCode: 403 });
  }
  return { host: url.hostname, port };
}

function sendProxyError(res, error) {
  const status = Number(error?.statusCode) || 502;
  const reason = status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Bad Gateway";
  if (!res.headersSent) res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "connection": "close",
  });
  res.end(reason);
}

export async function createPinnedEgressProxy({
  resolver = lookup,
  connect = net.connect,
  httpRequest = http.request,
  allowLoopbackForTests = false,
  onClientDisconnect,
  listenHost = "127.0.0.1",
  listenPort = 0,
} = {}) {
  const clientSockets = new Set();
  let closing = false;
  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, async (request, response) => {
    let upstream;
    let upstreamResponse;
    let clientClosed = request.socket.destroyed || request.aborted || response.destroyed;
    const abortUpstream = () => {
      // Once response headers arrive, destroying only ClientRequest is not
      // sufficient to guarantee that the active IncomingMessage is stopped.
      upstreamResponse?.destroy();
      upstream?.destroy();
    };
    // Install cancellation listeners before awaiting DNS. A completed request
    // body does not imply the client socket is still connected.
    request.socket.once("close", () => {
      clientClosed = true;
      abortUpstream();
    });
    request.once("aborted", () => {
      clientClosed = true;
      abortUpstream();
    });
    response.once("close", () => {
      if (!response.writableFinished) {
        clientClosed = true;
        abortUpstream();
      }
    });
    try {
      const target = parseHttpTarget(request, allowLoopbackForTests);
      if (request.method !== "GET" && request.method !== "HEAD") {
        throw Object.assign(new Error("EGRESS_HTTP_METHOD_NOT_ALLOWED"), { statusCode: 403 });
      }
      const pinned = await resolvePinnedAddress(target.host, { resolver, allowLoopbackForTests });
      if (closing || clientClosed || request.aborted || request.socket.destroyed || response.destroyed) return;
      const headers = { ...request.headers, host: target.url.host };
      const connectionTokens = String(headers.connection || "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
      for (const token of connectionTokens) delete headers[token];
      for (const name of ["connection", "proxy-authorization", "proxy-connection", "keep-alive", "te", "trailer", "upgrade"]) delete headers[name];
      upstream = httpRequest({
        hostname: pinned.address,
        family: pinned.family,
        port: target.port,
        method: request.method,
        path: target.url.pathname + target.url.search,
        headers,
        agent: false,
      }, (incomingResponse) => {
        upstreamResponse = incomingResponse;
        if (clientClosed || response.destroyed) {
          incomingResponse.destroy();
          return;
        }
        response.writeHead(incomingResponse.statusCode || 502, incomingResponse.headers);
        incomingResponse.pipe(response);
      });
      upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy(new Error("EGRESS_UPSTREAM_TIMEOUT")));
      upstream.on("error", (error) => {
        if (!response.destroyed) sendProxyError(response, error);
      });
      // Cancellation listeners were attached before DNS resolution above.
      request.pipe(upstream);
    } catch (error) {
      upstream?.destroy();
      if (!response.destroyed) sendProxyError(response, error);
    }
  });

  server.on("connection", (socket) => {
    clientSockets.add(socket);
    socket.once("close", () => clientSockets.delete(socket));
  });

  server.on("upgrade", (_request, clientSocket) => {
    clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });

  server.on("connect", async (request, clientSocket, head) => {
    let upstream;
    let clientClosed = clientSocket.destroyed;
    let disconnectNotified = false;
    const markClientClosed = () => {
      clientClosed = true;
      if (!disconnectNotified) {
        disconnectNotified = true;
        onClientDisconnect?.();
      }
      upstream?.destroy();
    };
    // Treat socket errors as client disconnects too. A TCP reset can emit
    // "error" before "close"; without a listener Node reports ECONNRESET as
    // an uncaught exception and the active DNS race is left pending.
    clientSocket.once("close", markClientClosed);
    clientSocket.on("error", markClientClosed);
    try {
      const target = parseConnectTarget(request.url || "");
      // Race DNS against socket closure. Merely checking the socket after DNS
      // prevents late connections, but leaves the CONNECT handler pending for
      // an arbitrarily slow resolver and can stall proxy shutdown.
      if (closing || clientClosed || clientSocket.destroyed) return;
      const resolution = resolvePinnedAddress(target.host, { resolver, allowLoopbackForTests })
        .then((address) => ({ kind: "resolved", address }), (error) => ({ kind: "error", error }));
      const disconnected = new Promise((resolve) => {
        if (clientClosed || clientSocket.destroyed) {
          resolve({ kind: "disconnected" });
        } else {
          const markDisconnected = () => resolve({ kind: "disconnected" });
          clientSocket.once("close", markDisconnected);
          clientSocket.once("error", markDisconnected);
        }
      });
      const outcome = await Promise.race([resolution, disconnected]);
      if (outcome.kind === "disconnected" || closing || clientClosed || clientSocket.destroyed) return;
      if (outcome.kind === "error") throw outcome.error;
      const pinned = outcome.address;
      upstream = connect({
        host: pinned.address,
        family: pinned.family,
        port: target.port,
        allowHalfOpen: true,
      });
      let established = false;
      const timer = setTimeout(() => upstream.destroy(new Error("EGRESS_CONNECT_TIMEOUT")), CONNECT_TIMEOUT_MS);
      timer.unref?.();
      upstream.once("connect", () => {
        established = true;
        clearTimeout(timer);
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.once("error", () => {
        clearTimeout(timer);
        if (!clientSocket.destroyed) {
          if (!established) clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          else clientSocket.destroy();
        }
      });
    } catch (error) {
      upstream?.destroy();
      if (!clientSocket.destroyed) {
        const status = Number(error?.statusCode) || 502;
        const reason = status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Bad Gateway";
        clientSocket.end("HTTP/1.1 " + status + " " + reason + "\r\nConnection: close\r\n\r\n");
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, listenHost, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise((resolve) => server.close(resolve));
    throw new Error("EGRESS_PROXY_LISTEN_FAILED");
  }
  let closePromise;
  const displayHost = listenHost.includes(":") && !listenHost.startsWith("[") ? "[" + listenHost + "]" : listenHost;
  return {
    url: "http://" + displayHost + ":" + address.port,
    close() {
      if (!closePromise) closePromise = new Promise((resolve, reject) => {
        closing = true;
        server.close((error) => error ? reject(error) : resolve());
        for (const socket of clientSockets) socket.destroy();
        server.closeAllConnections?.();
      });
      return closePromise;
    },
  };
}
