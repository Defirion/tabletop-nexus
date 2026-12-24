// What one visitor, or one misbehaving game, can do to everyone else through the proxy.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createNexusServer } from "../src/server.js";

const origin = "https://play.nexus.test";
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const listen = async (t, server) => {
  const sockets = new Set();
  server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(done); }));
  return server.address().port;
};

/** Nexus in front of `game`, any server standing in for the running game. */
async function nexus(t, game, { surface = "player", playerLimits } = {}) {
  const root = await mkdtemp(join(tmpdir(), "nexus-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const gamePort = game === null ? null : await listen(t, game);
  const events = [];
  const server = createNexusServer(configPath, {
    ...(surface === "lan" ? {} : { surface, origin, playerLimits }),
    supervisor: {
      getActiveRuntime: () => null, getState: () => ({ status: "running" }),
      acquireActiveRuntime: () => gamePort === null ? null : { host: "127.0.0.1", port: gamePort, release() {} },
    },
    audit: { count: (event) => events.push(event), record: async () => undefined },
  });
  const port = await listen(t, server);
  const head = (method, path, address = "203.0.113.1", extra = "") =>
    `${method} ${path} HTTP/1.1\r\nHost: play.nexus.test\r\nCF-Connecting-IP: ${address}\r\n${extra}\r\n`;
  /** Sends bytes on one connection and resolves with everything received in `ms`, or once `until` matches. */
  const raw = (text, { ms = 5_000, until } = {}) => new Promise((done) => {
    let answer = "";
    const socket = connect(port, "127.0.0.1");
    const finish = () => { clearTimeout(timer); socket.destroy(); done(answer); };
    const timer = setTimeout(finish, ms);
    socket.on("data", (chunk) => { answer += chunk; if (until?.test(answer)) finish(); });
    socket.on("error", () => undefined).once("close", finish);
    socket.write(text);
  });
  return { server, port, raw, head, events };
}

const chunked = (body) => `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`;
const answered = /\r\n\r\n[^]*(?:end)/;

test("a request body can never become a second request to the game or answer another player", async (t) => {
  const seen = [];
  const game = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push([request.method, request.url, body]);
    if (request.url === "/planted") await delay(300);
    response.end(`${request.url === "/planted" ? "planted answer" : `hand of ${request.headers.cookie}`} end`);
  });
  const { raw, head } = await nexus(t, game);
  const path = "/games/runtime-fixture/move";
  for (const hidden of ["/__nexus/status", "/planted"]) {
    const body = `GET ${hidden} HTTP/1.1\r\nHost: x\r\n\r\n`;
    for (const [method, extra, payload] of [
      ...["GET", "HEAD", "DELETE", "OPTIONS", "POST"].map((name) => [name, "Transfer-Encoding: chunked\r\n", chunked(body)]),
      ["GET", `Content-Length: ${body.length}\r\n`, body],
      ["GET", `Connection: keep-alive, content-length\r\nContent-Length: ${body.length}\r\n`, body],
      ["POST", `Connection: keep-alive, transfer-encoding\r\nTransfer-Encoding: chunked\r\n`, chunked(body)],
    ]) {
      seen.length = 0;
      assert.match(await raw(head(method, path, undefined, extra) + payload, { until: method === "HEAD" ? /\r\n\r\n/ : answered }), /^HTTP\/1\.1 200 /);
      const victim = await raw(head("GET", "/games/runtime-fixture/hand", "203.0.113.2", "Cookie: alice\r\n"), { until: answered });
      assert.match(victim, /hand of alice end/, `${method} ${extra}`);
      assert.deepEqual(seen, [[method, "/move", body], ["GET", "/hand", ""]], `${method} ${extra}`);
    }
  }
});

test("a body length declared on a WebSocket upgrade cannot swallow the next player's request", async (t) => {
  // Like many event-stream games: no WebSocket support, and answers without reading a body.
  const lengths = [];
  const game = createServer((request, response) => { lengths.push(request.headers["content-length"]); response.end(`${request.url} end`); });
  const { raw, head } = await nexus(t, game);
  const upgrade = `Origin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`;
  assert.match(await raw(head("GET", "/games/runtime-fixture/socket", undefined, `${upgrade}Content-Length: 60\r\n`), { until: answered }), /^HTTP\/1\.1 200 /);
  assert.match(await raw(head("GET", "/games/runtime-fixture/hand", "203.0.113.2"), { until: answered, ms: 1_500 }), /\/hand end/);
  assert.deepEqual(lengths, [undefined, undefined]);
});

test("an impossible answer from a game is an error page, never a crash or a hang", async (t) => {
  let answer;
  const game = createTcpServer((socket) => socket.on("error", () => undefined).once("data", () => socket.write(answer)));
  const { raw, head } = await nexus(t, game);
  for (answer of [
    "HTTP/1.1 099 Impossible\r\nContent-Length: 0\r\n\r\n",
    "HTTP/1.1 000 Impossible\r\nContent-Length: 0\r\n\r\n",
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n",
    "HTTP/1.1 101 Switching Protocols\r\n\r\n",
    "HTTP/1.1 200 OK\r\nBroken\r\n\r\n", "not http\r\n\r\n",
  ]) {
    const received = await raw(head("GET", "/games/runtime-fixture/"), { until: /GAME_UNAVAILABLE/, ms: 1_500 });
    assert.match(received, /^HTTP\/1\.1 502 [^]*"GAME_UNAVAILABLE"/, answer);
  }
});

test("a game never receives the e-mail login that Cloudflare Access keeps in a cookie", async (t) => {
  const seen = [];
  const game = createServer((request, response) => { seen.push(request.headers.cookie); response.end("end"); });
  game.on("upgrade", (request, socket) => { seen.push(request.headers.cookie); socket.end("HTTP/1.1 400 end\r\nContent-Length: 0\r\n\r\n"); });
  const { raw, head } = await nexus(t, game);
  const upgrade = `Origin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`;
  for (const extra of ["", upgrade]) {
    for (const [sent, kept] of [
      ["CF_Authorization=a.b.c", undefined],
      ["seat=1; CF_Authorization=a.b.c;CF_AppSession=x; CF_Binding=y; name=a=b", "seat=1; name=a=b"],
      ["seat=1;cf_seat=2; my_CF_Authorization=3", "seat=1;cf_seat=2; my_CF_Authorization=3"],
    ]) {
      seen.length = 0;
      await raw(head("GET", "/games/runtime-fixture/hand", undefined, `${extra}Cookie: ${sent}\r\n`), { until: answered, ms: 1_500 });
      assert.deepEqual(seen, [kept], `${sent} ${extra}`);
    }
  }
});

test("a refused WebSocket gets exactly one answer, on a connection nobody is told to reuse", async (t) => {
  let answer;
  const game = createTcpServer((socket) => socket.on("error", () => undefined).once("data", () => socket.write(answer)));
  const { raw, head } = await nexus(t, game);
  const upgrade = `Origin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`;
  for (answer of [
    "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\nno",
    "HTTP/1.1 204 No Content\r\nContent-Length: 4\r\n\r\nmore",
    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\nbroken\r\n",
  ]) {
    const received = await raw(head("GET", "/games/runtime-fixture/socket", undefined, upgrade), { ms: 1_500 });
    assert.equal(received.match(/HTTP\/1\.1 /g)?.length, 1, received);
    assert.match(received, /\r\nconnection: close\r\n/i, received);
  }
});

test("a game that drops one request does not cost the answers queued beside it", async (t) => {
  const game = createServer((request, response) => {
    if (request.url === "/broken") request.socket.destroy();
    else setTimeout(() => response.end("slow answer"), 200);
  });
  const { raw, head } = await nexus(t, game);
  const received = await raw(head("GET", "/games/runtime-fixture/slow") + head("GET", "/games/runtime-fixture/broken")
    + head("GET", "/healthz"), { until: /"ok":true/, ms: 2_000 });
  assert.match(received, /slow answer[^]* 502 [^]*"GAME_UNAVAILABLE"[^]*"ok":true/);
});

const until = async (check, message) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail(message);
};

test("requests queued on one connection give back their slots and streams when it closes", async (t) => {
  let open = 0;
  const game = createServer((request, response) => {
    open += 1;
    response.once("close", () => { open -= 1; });
    if (request.url === "/events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: hello\n\n");
    }
  });
  const { raw, head } = await nexus(t, game, { playerLimits: { activeRequestsPerSource: 8, streamsPerSource: 3 } });
  // Only the first answer has the connection; the others wait behind it.
  for (const paths of [["/wait", "/wait", "/wait", "/wait"], ["/wait", "/events", "/events", "/events"], ["/events", "/events", "/events"]]) {
    await raw(paths.map((path) => head("GET", `/games/runtime-fixture${path}`)).join(""), { ms: 300 });
    await until(() => open === 0, "the game still holds a request nobody is waiting for");
  }
  const stream = await raw(head("GET", "/games/runtime-fixture/events"), { until: /hello/, ms: 1_000 });
  assert.match(stream, /^HTTP\/1\.1 200 /, "the visitor's allowance must be free again");
});

test("a refused upgrade is closed even if the visitor never hangs up", async (t) => {
  const refusals = [
    ["player", {}, 503], ["player", { playerLimits: { streamsPerSource: 0 } }, 429], ["lan", {}, 503], ["admin", {}, 403],
  ];
  await Promise.all(refusals.map(async ([surface, options, status]) => {
    const { port, server, head } = await nexus(t, null, { surface, ...options });
    const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    socket.on("error", () => undefined);
    let answer = "";
    socket.on("data", (chunk) => { answer += chunk; });
    socket.write(head("GET", "/games/runtime-fixture/socket", undefined,
      `Origin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`)
      .replace(/CF-[^\r]+\r\n/, surface === "admin" ? "" : "$&"));
    await delay(3_500);
    const held = await new Promise((done) => server.getConnections((_error, count) => done(count)));
    assert.match(answer, new RegExp(`^HTTP/1\\.1 ${status} `), surface);
    assert.equal(held, 0, `${surface} ${status} is still held open`);
    socket.destroy();
  }));
});

test("an upgrade refused by the game itself is closed even if the visitor keeps sending", async (t) => {
  const refuse = (request, response) => {
    response.statusCode = 404;
    response.end(request.url === "/large" ? Buffer.alloc(20_000_000, 97) : "no sockets here");
  };
  await Promise.all([["player", "/socket"], ["lan", "/socket"], ["player", "/large"]].map(async ([surface, path]) => {
    const { port, server, head } = await nexus(t, createServer(refuse), { surface, playerLimits: { stalledDownloadMs: 300 } });
    const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    socket.on("error", () => undefined);
    let answer = "";
    // The visitor offered the large answer never reads it.
    if (path === "/socket") socket.on("data", (chunk) => { answer += chunk; });
    socket.write(head("GET", `/games/runtime-fixture${path}`, undefined,
      `Origin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`));
    const talk = setInterval(() => socket.write("x"), 50);
    t.after(() => { clearInterval(talk); socket.destroy(); });
    await delay(3_500);
    const held = await new Promise((done) => server.getConnections((_error, count) => done(count)));
    if (path === "/socket") assert.match(answer, /^HTTP\/1\.1 404 [^]*no sockets here$/, surface);
    assert.equal(held, 0, `${surface} ${path} is still held open`);
  }));
});

test("an unreadable address is an ordinary wrong address, not an internal error", async (t) => {
  const { raw, head, events } = await nexus(t, null);
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  assert.match(await raw(head("GET", "/\\["), { until: /\}$/ }), /^HTTP\/1\.1 404 /);
  assert.deepEqual([errors, events], [[], ["player.invalid-route"]]);
});

test("a player who reloads a stopped, unknown or broken game sees a page back to the library", async (t) => {
  const accept = "Accept: text/html,*/*\r\n";
  const broken = createTcpServer((socket) => socket.on("error", () => undefined).once("data", () => socket.destroy()));
  for (const surface of ["player", "lan"]) {
    const stopped = await nexus(t, null, { surface });
    const failing = await nexus(t, broken.listening ? createTcpServer((socket) => socket.destroy()) : broken, { surface });
    for (const [{ raw, head }, path, status, error] of [
      [stopped, "/games/runtime-fixture/", 503, "GAME_UNAVAILABLE"], [stopped, "/games/unknown/", 404, "NOT_FOUND"],
      [failing, "/games/runtime-fixture/", 502, "GAME_UNAVAILABLE"],
    ]) {
      const page = await raw(head("GET", path, undefined, accept), { until: /<\/html>/ });
      assert.match(page, new RegExp(`^HTTP/1\\.1 ${status} [^]*text/html[^]*not on the table[^]*<a href="/">`), `${surface} ${path}`);
      assert.match(page, /cache-control: no-store/i);
      // A game's own requests, and anything but opening a page, still get the stable code.
      for (const [method, extra] of [["GET", ""], ["POST", accept]]) {
        assert.match(await raw(head(method, path, undefined, `${extra}Content-Length: 0\r\n`), { until: /\}$/ }), new RegExp(`^HTTP/1\\.1 ${status} [^]*\\{"error":"${error}"\\}$`));
      }
    }
  }
});

test("a WebSocket visitor who keeps talking but never reads is dropped before the game fills up", async (t) => {
  let written = 0;
  const game = createServer();
  game.on("upgrade", (_request, socket) => {
    socket.on("error", () => undefined).resume();
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    // A game that broadcasts without watching how far behind each player is.
    const timer = setInterval(() => { written += 65_536; socket.write(Buffer.alloc(65_536, 97)); }, 1);
    socket.once("close", () => clearInterval(timer));
  });
  const { port, head } = await nexus(t, game, { playerLimits: { idleMs: 60_000, stalledDownloadMs: 300, messageBurst: 10_000 } });
  const upgrade = head("GET", "/games/runtime-fixture/socket", undefined,
    `Origin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`);
  const join = (reads) => {
    const visitor = { closed: false, socket: connect(port, "127.0.0.1") };
    visitor.socket.on("error", () => undefined).once("close", () => { visitor.closed = true; });
    visitor.socket.write(upgrade);
    if (reads) visitor.socket.resume();
    const ping = setInterval(() => visitor.socket.write(Buffer.from([0x89, 0x80, 0, 0, 0, 0])), 20);
    t.after(() => { clearInterval(ping); visitor.socket.destroy(); });
    return visitor;
  };
  const [reader, idler] = [join(true), join(false)];
  await until(() => idler.closed, "the visitor who never reads is still connected");
  assert.equal(reader.closed, false, "a player who reads is unaffected");
});

test("an event-stream visitor who never reads is dropped before the game fills up", async (t) => {
  const game = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const timer = setInterval(() => response.write(`data: ${"a".repeat(65_536)}\n\n`), 1);
    response.once("close", () => clearInterval(timer));
  });
  const { port, head, events } = await nexus(t, game, { playerLimits: { idleMs: 60_000, stalledDownloadMs: 300 } });
  const join = (reads) => {
    const visitor = { closed: false, socket: connect(port, "127.0.0.1") };
    visitor.socket.on("error", () => undefined).once("close", () => { visitor.closed = true; });
    visitor.socket.write(head("GET", "/games/runtime-fixture/events"));
    if (reads) visitor.socket.resume();
    t.after(() => visitor.socket.destroy());
    return visitor;
  };
  const [reader, idler] = [join(true), join(false)];
  // Nexus's end is what counts: a client that does not read never notices a close.
  await until(() => events.includes("player.unread-connection"), "the visitor who never reads is still served");
  idler.socket.resume();
  await until(() => idler.closed, "the visitor who never reads is still connected");
  await delay(400);
  assert.equal(reader.closed, false, "a player who reads is unaffected");
});

test("a game cannot install a page helper that outlives it on the portal or other games", async (t) => {
  // A service worker may only control pages above its own folder with this header's permission.
  const game = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript", "service-worker-allowed": "/", "x-game": "kept" });
    response.end("/* worker end */");
  });
  for (const surface of ["player", "lan"]) {
    const { raw, head } = await nexus(t, game.listening ? createServer(game.listeners("request")[0]) : game, { surface });
    const answer = await raw(head("GET", "/games/runtime-fixture/worker.js"), { until: answered });
    assert.match(answer, /x-game: kept/i);
    assert.doesNotMatch(answer, /service-worker-allowed/i, surface);
  }
});
