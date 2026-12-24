import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Agent, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PLAYER_LIMITS, WebSocketGuard, clientSource, createPlayerLimits } from "../src/player-limits.js";
import { loadLibrary } from "../src/registry.js";
import { RuntimeSupervisor } from "../src/runtime/supervisor.js";
import { createNexusServer } from "../src/server.js";

const origin = "https://play.nexus.test";
const from = (address) => ({ headers: { "cf-connecting-ip": address } });

test("visitors are grouped by one trustworthy address", () => {
  for (const [value, expected] of [
    ["203.0.113.9", "203.0.113.9"], ["::ffff:203.0.113.9", "203.0.113.9"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1::/48"], ["2001:DB8:1:ff02::9", "2001:db8:1::/48"], ["::1", "0:0:0::/48"],
    ["203.0.113.9, 198.51.100.1", "unattributed"], ["spoof", "unattributed"], [undefined, "unattributed"],
  ]) assert.equal(clientSource({ "cf-connecting-ip": value, "x-forwarded-for": "198.51.100.1" }), expected, String(value));
});

test("one home IPv6 line cannot take every live connection", () => {
  const limits = createPlayerLimits();
  const join = (address) => limits.admit(from(address), { upgrade: true })?.openStream() ?? null;
  // Home lines are commonly given 256 or more /64 networks to use as they like.
  for (let network = 0; network < 8; network += 1) for (let index = 0; index < 32; index += 1) join(`2001:db8:1:${network}::1`);
  assert.equal(limits.usage().streams, PLAYER_LIMITS.streamsPerSource);
  assert.notEqual(join("203.0.113.7"), null, "a friend can still join");
});

test("allowances refill, are separate per visitor, and cannot exhaust memory", () => {
  let time = 0;
  const events = [];
  const limits = createPlayerLimits({ now: () => time, report: (event, source) => events.push(`${event} ${source}`),
    limits: { requestBurst: 3, requestsPerSecond: 1, invalidRequestCost: 3, trackedSources: 2, activeRequestsPerSource: 2, activeRequests: 3, streamsPerSource: 1, streams: 2 } });
  const visit = (address) => { const admitted = limits.admit(from(address)); admitted?.release(); return admitted; };
  assert.ok(visit("192.0.2.1") && visit("192.0.2.1") && visit("192.0.2.1"));
  assert.equal(visit("192.0.2.1"), null);
  assert.ok(visit("192.0.2.2"), "one visitor's flood leaves others alone");
  assert.deepEqual(events, ["player.request-rate 192.0.2.1"]);
  time = 1_000;
  assert.ok(visit("192.0.2.1"));

  // The idle second visitor is forgotten for the third; later ones share one allowance.
  assert.ok(visit("192.0.2.3") && visit("192.0.2.4") && visit("192.0.2.5") && visit("192.0.2.6"));
  assert.equal(visit("192.0.2.7"), null);
  assert.equal(limits.usage().sources, 2);
  time = 60_000;
  const invalid = visit("192.0.2.6");
  invalid.invalid("player.invalid-route");
  assert.equal(visit("192.0.2.6"), null, "one bad route used the whole allowance");

  time = 120_000;
  const held = [limits.admit(from("192.0.2.7")), limits.admit(from("192.0.2.7"))];
  assert.equal(limits.admit(from("192.0.2.7")), null, "per-visitor concurrency");
  const other = limits.admit(from("192.0.2.8"));
  assert.equal(limits.admit(from("192.0.2.8")), null, "total concurrency");
  const closeStream = held[0].openStream();
  assert.equal(held[0].openStream(), null);
  closeStream();
  closeStream();
  assert.equal(limits.usage().streams, 0, "releasing twice counts once");
  for (const entry of [...held, other]) { entry.release(); entry.release(); }
  assert.equal(limits.usage().activeRequests, 0);
});

function frame(text, { opcode = 1, final = true, masked = true, rsv = 0, declared } = {}) {
  const payload = Buffer.from(text);
  const size = declared ?? payload.length;
  const head = size < 126 ? Buffer.from([0, size]) : size < 65_536 ? Buffer.from([0, 126, size >> 8, size & 255])
    : (() => { const wide = Buffer.alloc(10); wide[1] = 127; wide.writeBigUInt64BE(BigInt(size), 2); return wide; })();
  head[0] = (final ? 0x80 : 0) | rsv | opcode;
  if (!masked) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  return Buffer.concat([head, Buffer.alloc(4), payload]); // zero mask: payload unchanged
}

test("WebSocket frames pass unchanged at any chunk size; violations are named", async () => {
  const inspect = (bytes, size, limits = PLAYER_LIMITS) => new Promise((done) => {
    const guard = new WebSocketGuard(limits, { now: () => 0 });
    const seen = [];
    guard.on("data", (chunk) => seen.push(chunk));
    guard.once("error", (error) => done(error.event));
    guard.once("end", () => done(Buffer.concat(seen)));
    for (let at = 0; at < bytes.length; at += size) guard.write(bytes.subarray(at, at + size));
    guard.end();
  });
  const valid = Buffer.concat([frame("hi"), frame("", { opcode: 9 }), frame("a".repeat(300), { final: false }),
    frame("ping", { opcode: 9 }), frame("b".repeat(300), { opcode: 0 }), frame("c".repeat(65_536), { opcode: 2 }), frame("", { opcode: 8 })]);
  for (const size of [1, 7, 4_096, valid.length]) assert.deepEqual(await inspect(valid, size), valid, `chunks of ${size}`);
  const limits = { ...PLAYER_LIMITS, messageBytes: 100, messageBurst: 3 };
  for (const [bytes, event] of [
    [frame("", { declared: 101 }), "message-size"],
    [frame("", { declared: 2 ** 40 }), "message-size"],
    [Buffer.concat([frame("a".repeat(60), { final: false }), frame("a".repeat(60), { opcode: 0 })]), "message-size"],
    [Buffer.concat(Array(4).fill(frame("", { opcode: 9 }))), "message-rate"],
    [frame("hi", { masked: false }), "protocol"], [frame("hi", { rsv: 0x40 }), "protocol"],
    [frame("hi", { opcode: 3 }), "protocol"], [frame("hi", { opcode: 0 }), "protocol"],
    [frame("hi", { opcode: 9, final: false }), "protocol"],
    [Buffer.concat([frame("hi", { final: false }), frame("hi")]), "protocol"],
  ]) for (const size of [1, bytes.length]) assert.equal(await inspect(bytes, size, limits), `player.websocket-${event}`);
});

async function playerServer(t, playerLimits) {
  const root = await mkdtemp(join(tmpdir(), "nexus-player-limits-"));
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const supervisor = new RuntimeSupervisor({ startupTimeoutMs: 5_000, pollIntervalMs: 20, stopGracePeriodMs: 500 });
  await supervisor.start((await loadLibrary(configPath))[0]);
  const events = new Map();
  const server = createNexusServer(configPath, { supervisor, surface: "player", origin, playerLimits,
    audit: { count: (event, source) => events.set(`${event} ${source}`, (events.get(`${event} ${source}`) ?? 0) + 1), record: async () => undefined } });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    server.closeAllConnections();
    await supervisor.stop().catch(() => undefined);
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  });
  const { port } = server.address();
  // Resolves on headers; `end: false` leaves the request body open.
  const open = (path, { address = "203.0.113.1", headers = {}, method = "GET", body, end = true, agent = false } = {}) => new Promise((done, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, path, method, agent,
      headers: { host: "play.nexus.test", "cf-connecting-ip": address, ...headers } });
    outgoing.on("error", reject);
    outgoing.on("response", (response) => done({ status: response.statusCode, headers: response.headers, response, close: () => outgoing.destroy() }));
    outgoing.on("upgrade", (response, socket) => { socket.on("error", () => undefined); done({ status: 101, socket, close: () => socket.destroy() }); });
    if (body) outgoing.write(body);
    else outgoing.flushHeaders();
    if (end) outgoing.end();
  });
  const send = async (path, options) => {
    const { response, ...rest } = await open(path, options);
    let text = "";
    for await (const chunk of response) text += chunk;
    return { ...rest, body: text };
  };
  const socket = (options = {}) => open("/games/runtime-fixture/socket", { ...options, headers: { origin, connection: "Upgrade", upgrade: "websocket",
    "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...options.headers } });
  const raw = (text) => new Promise((done, reject) => {
    let answer = "";
    connect(port, "127.0.0.1").on("data", (chunk) => { answer += chunk; }).on("close", () => done(answer)).on("error", reject).end(text);
  });
  return { open, send, socket, raw, events };
}
const until = async (check) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.fail("condition was not reached");
};

test("a full table behind one home address loads a large game without being limited", { timeout: 60_000 }, async (t) => {
  const { send, socket, events } = await playerServer(t);
  const agent = new Agent({ keepAlive: true, maxSockets: 200 });
  t.after(() => agent.destroy());
  // Eight phones, 250 files each, 200 at a time, then two sockets per phone.
  const statuses = await Promise.all(Array.from({ length: 2_000 }, async () => (await send("/games/runtime-fixture/fixture", { agent })).status));
  assert.deepEqual([...new Set(statuses)], [200]);
  const sockets = await Promise.all(Array.from({ length: 16 }, () => socket()));
  assert.ok(sockets.every((entry) => entry.status === 101));
  for (const entry of sockets) entry.close();
  assert.equal(events.size, 0);
});

test("one abusive visitor is throttled while another keeps playing", async (t) => {
  const { send, events } = await playerServer(t, { requestBurst: 40, requestsPerSecond: 0.001 });
  const statuses = [];
  for (let index = 0; index < 60; index += 1) statuses.push((await send("/healthz")).status);
  assert.deepEqual([statuses.filter((status) => status === 200).length, statuses.filter((status) => status === 429).length], [40, 20]);
  const refused = await send("/games/runtime-fixture/");
  assert.deepEqual([refused.status, refused.headers["retry-after"], refused.body], [429, "5", '{"error":"TOO_MANY_REQUESTS"}']);
  assert.equal((await send("/games/runtime-fixture/", { address: "203.0.113.2" })).status, 200);
  assert.equal(events.get("player.request-rate 203.0.113.1"), 21);
  for (const [path, status, event] of [["/games/unknown/", 404, "invalid-route"], ["/games/runtime-fixture/..%2fadmin", 400, "invalid-route"],
    ["/games/runtime-fixture/__nexus/status", 404, "reserved-route"]]) {
    const address = `198.51.100.${path.length}`;
    assert.equal((await send(path, { address })).status, status);
    await send(path, { address });
    assert.equal((await send("/healthz", { address })).status, 429, "probing drains the allowance quickly");
    assert.equal(events.get(`player.${event} ${address}`), 2);
  }
});

test("oversized bodies are refused, declared or streamed; ordinary ones arrive intact", async (t) => {
  const { open, send, events } = await playerServer(t, { bodyBytes: 1_000 });
  const path = "/games/runtime-fixture/api/echo";
  assert.equal(JSON.parse((await send(path, { method: "POST", body: "x".repeat(1_000) })).body).body.length, 1_000);
  for (const options of [{ headers: { "content-length": "1001" } }, { body: "x".repeat(1_001) }]) {
    const refused = await open(path, { method: "POST", end: false, ...options });
    assert.equal(refused.status, 413);
    refused.close();
  }
  assert.equal(events.get("player.body-size 203.0.113.1"), 2);
  assert.equal((await send(path)).status, 200);
});

test("long-lived connections are capped per visitor and freed when they close", async (t) => {
  const { open, socket, events } = await playerServer(t, { streamsPerSource: 2 });
  const events1 = await open("/games/runtime-fixture/events");
  const socket1 = await socket();
  assert.deepEqual([events1.status, socket1.status], [200, 101]);
  assert.equal((await open("/games/runtime-fixture/events")).status, 429);
  assert.equal((await socket()).status, 429);
  assert.equal((await socket({ address: "203.0.113.2" })).status, 101);
  assert.equal(events.get("player.stream-count 203.0.113.1"), 2);
  events1.close();
  socket1.close();
  await until(async () => { const retry = await socket(); retry.close(); return retry.status === 101; });
});

test("a download its visitor stops reading is dropped", async (t) => {
  const { open } = await playerServer(t, { stalledDownloadMs: 200 });
  const quiet = await open("/games/runtime-fixture/slow-body");
  assert.equal(quiet.status, 200);
  await new Promise((done) => { quiet.response.on("error", () => undefined).once("close", done).resume(); });
  assert.equal(quiet.response.complete, false);
});

test("WebSocket abuse closes only that connection", async (t) => {
  const { send, socket, events } = await playerServer(t, { messageBytes: 100 });
  const good = await socket();
  const heard = new Promise((done) => {
    let text = "";
    good.socket.on("data", (chunk) => { text += chunk; if (text.includes("still here")) done(); });
  });
  for (const [bytes, event] of [[frame("", { declared: 5_000 }), "message-size"], [frame("hi", { masked: false }), "protocol"]]) {
    const bad = await socket();
    const closed = new Promise((done) => bad.socket.once("close", done));
    bad.socket.resume();
    bad.socket.write(bytes);
    await closed;
    assert.equal(events.get(`player.websocket-${event} 203.0.113.1`), 1);
  }
  good.socket.write(frame("still here"));
  await heard;
  assert.equal((await socket({ headers: { upgrade: "h2c" } })).status, 403);
  assert.equal((await socket({ headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal(events.get("player.forbidden-upgrade 203.0.113.1"), 2);
  assert.equal((await send("/games/runtime-fixture/")).status, 200);
});

test("another website cannot make a visitor's browser act in a game", async (t) => {
  const { send, events } = await playerServer(t);
  const act = (headers, method = "POST") => send("/games/runtime-fixture/api/echo", { method, headers });
  for (const headers of [{ origin: "https://evil.example" }, { origin: "https://www.nexus.test", "sec-fetch-site": "same-site" },
    { origin: "null", "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "cross-site" }]) {
    for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await act(headers, method)).status, 403, `${method} ${JSON.stringify(headers)}`);
  }
  assert.equal(events.get("player.cross-site-request 203.0.113.1"), 12);
  // Its own pages, tools without these headers, and following a link from a chat all work.
  for (const headers of [{ origin, "sec-fetch-site": "same-origin" }, { origin: "null", "sec-fetch-site": "same-origin" }, {}]) assert.equal((await act(headers)).status, 200);
  assert.equal((await act({ "sec-fetch-site": "cross-site" }, "GET")).status, 200);
});

test("ambiguous or malformed framing is refused before it reaches a game", async (t) => {
  const { raw, send, events } = await playerServer(t);
  const head = "POST /games/runtime-fixture/api/echo HTTP/1.1\r\nHost: play.nexus.test\r\nConnection: close\r\n";
  for (const request of [
    `${head}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    `${head}Content-Length: 4\r\nContent-Length: 5\r\n\r\nabcd`,
    `${head}Transfer-Encoding: chunked\r\n\r\nzz\r\nabcd\r\n0\r\n\r\n`,
    `${head}Transfer-Encoding: chunked, identity\r\n\r\n0\r\n\r\n`,
  ]) assert.match(await raw(request), /^HTTP\/1\.1 400 /, request);
  assert.match(await raw(`${head}X-Large: ${"a".repeat(20_000)}\r\n\r\n`), /^HTTP\/1\.1 431 /);
  assert.equal(events.get("player.malformed-request unknown"), 5);
  assert.equal((await send("/games/runtime-fixture/")).status, 200);
});
