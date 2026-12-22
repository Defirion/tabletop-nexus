// A deliberately standalone connection check: no registry, launcher, proxy,
// administration, game configuration, or game code is loaded by this process.
import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PAGE = Buffer.from(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Tabletop Nexus connection check</title>
<h1>Tabletop Nexus connection check</h1>
<p>Your browser can reach the Nexus tunnel connection test.</p>
<p>Gameplay is not enabled here. The host's game service remains separate.</p></html>`);
const HEALTH = Buffer.from(JSON.stringify({ ok: true, mode: "ingress-check", gameplayEnabled: false }));

export function ingressHost(origin) {
  let url;
  try { url = new URL(origin); } catch { /* rejected below */ }
  if (!url || url.protocol !== "https:" || url.origin !== origin || url.username || url.password) {
    throw new Error("NEXUS_PUBLIC_ORIGIN must be a canonical HTTPS origin without a trailing slash, path or credentials");
  }
  return url.host;
}

export function createIngressCheckServer(origin) {
  const expectedHost = ingressHost(origin);
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10_000,
    requestTimeout: 15_000, keepAliveTimeout: 1_000 }, (req, res) => {
    let status = 404;
    let body = Buffer.from("Not found\n");
    let type = "text/plain; charset=utf-8";
    const hostCount = req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "host").length;
    if (hostCount !== 1 || req.headers.host?.toLowerCase() !== expectedHost) {
      status = 403;
      body = Buffer.from("Forbidden\n");
    } else if (req.headers["transfer-encoding"] !== undefined
      || (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0")) {
      status = 400;
      body = Buffer.from("Bad request\n");
    } else if (req.method === "GET" || req.method === "HEAD") {
      if (req.url === "/") { status = 200; body = PAGE; type = "text/html; charset=utf-8"; }
      if (req.url === "/healthz") { status = 200; body = HEALTH; type = "application/json; charset=utf-8"; }
    }
    res.writeHead(status, { "content-type": type, "content-length": body.length,
      "connection": "close", "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  server.maxConnections = 32;
  server.maxHeadersCount = 32;
  server.setTimeout(15_000, (socket) => socket.destroy());
  server.on("upgrade", (_req, socket) => {
    socket.on("error", () => undefined);
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  });
  return server;
}

// True only for a definite ECONNREFUSED. A connection, a timeout or any other
// error (for example a listener with a full backlog) counts as possibly live.
function refusesConnections(socketPath) {
  return new Promise((done) => {
    const socket = connect({ path: socketPath });
    const finish = (stale) => { clearTimeout(timer); socket.destroy(); done(stale); };
    const timer = setTimeout(() => finish(false), 1_000);
    socket.once("connect", () => finish(false));
    socket.once("error", (error) => finish(error.code === "ECONNREFUSED"));
  });
}

export async function startIngressCheck({ origin, socketPath }) {
  ingressHost(origin);
  if (process.platform !== "linux") throw new Error("The ingress connection check requires Linux Unix sockets");
  if (typeof socketPath !== "string" || !isAbsolute(socketPath) || resolve(socketPath) !== socketPath
    || Buffer.byteLength(socketPath) > 107) throw new Error("Invalid absolute player socket path");
  const directory = dirname(socketPath);
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory
    || stat.uid !== process.getuid() || stat.gid !== process.getgid()
    || ![0o700, 0o750].includes(stat.mode & 0o777)) {
    throw new Error("Socket directory must be a real directory owned by the current uid/gid with mode 0700 or 0750");
  }
  // Never unlink a live listener, file or symlink. A socket we own that refuses
  // connections was left by an unclean exit (crash, OOM kill, power loss); the
  // directory check above means only this UID could have created it.
  let existing;
  try { existing = await lstat(socketPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (existing !== undefined) {
    if (!existing.isSocket() || existing.uid !== process.getuid() || !await refusesConnections(socketPath)) {
      throw new Error("Player socket path already exists; inspect it with the connection check stopped");
    }
    await unlink(socketPath);
  }
  const server = createIngressCheckServer(origin);
  try {
    await new Promise((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => { server.off("error", reject); resolveListen(); });
    });
    await chmod(socketPath, 0o660);
    return server;
  } catch (error) {
    if (server.listening) await closeIngressCheck(server);
    throw error;
  }
}

export async function closeIngressCheck(server) {
  const closed = new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  server.closeAllConnections();
  await closed;
}

export async function probeIngressCheck({ origin, socketPath }) {
  const host = ingressHost(origin);
  await new Promise((done, reject) => {
    const req = request({ socketPath, path: "/healthz", headers: { host }, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
        if (text.length > 1024) req.destroy(new Error("Unexpected health response"));
      });
      res.on("error", reject);
      res.on("end", () => res.statusCode === 200 && text === HEALTH.toString()
        ? done() : reject(new Error("Unexpected health response")));
    });
    // Absolute deadline also bounds a listener that trickles response bytes.
    const timer = setTimeout(() => req.destroy(new Error("Connection check timed out")), 3_000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end();
  });
}

async function main() {
  const options = { origin: process.env.NEXUS_PUBLIC_ORIGIN,
    socketPath: process.env.NEXUS_PLAYER_SOCKET ?? "/run/nexus-player/player.sock" };
  if (process.argv[2] === "--probe") { await probeIngressCheck(options); return; }
  const server = await startIngressCheck(options);
  console.log("Nexus ingress connection check ready. Gameplay and administration are disabled.");
  let closing = false;
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
    if (closing) return;
    closing = true;
    closeIngressCheck(server).catch(() => { process.exitCode = 1; });
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
