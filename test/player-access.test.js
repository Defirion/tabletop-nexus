import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPlayerAccess } from "../src/player-access.js";
import { loadLibrary } from "../src/registry.js";
import { RuntimeSupervisor } from "../src/runtime/supervisor.js";
import { createNexusServer } from "../src/server.js";

const playerOrigin = "https://play.nexus.test";
const adminOrigin = "https://nexus.tailnet.test";

test("the host's switch closes players at once, needs a record to open, and never touches the game", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nexus-player-access-"));
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const supervisor = new RuntimeSupervisor({ startupTimeoutMs: 5_000, pollIntervalMs: 20, stopGracePeriodMs: 500 });
  await supervisor.start((await loadLibrary(configPath))[0]);
  const events = [];
  let record = async () => undefined;
  const audit = { count() {}, record: async (event, fields) => { events.push([event, fields.reportedUser]); await record(); } };
  const playerAccess = createPlayerAccess();
  const listen = async (surface, origin) => {
    const server = createNexusServer(configPath, { supervisor, surface, origin, playerOrigin, audit, playerAccess });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
    return server.address().port;
  };
  t.after(async () => { await supervisor.stop().catch(() => undefined); await rm(root, { recursive: true, force: true }); });
  const ports = { player: await listen("player", playerOrigin), admin: await listen("admin", adminOrigin) };
  const open = (surface, path, { method = "GET", headers = {} } = {}) => new Promise((done, reject) => {
    const outgoing = request({ host: "127.0.0.1", port: ports[surface], path, method, agent: false,
      headers: { host: new URL(surface === "admin" ? adminOrigin : playerOrigin).host, ...headers } });
    outgoing.on("error", reject);
    outgoing.on("response", (response) => done({ status: response.statusCode, headers: response.headers, stream: response }));
    outgoing.on("upgrade", (response, socket) => done({ status: 101, stream: socket }));
    outgoing.end();
  });
  const send = async (...args) => {
    const { stream, ...rest } = await open(...args);
    let body = "";
    for await (const chunk of stream) body += chunk;
    return { ...rest, body };
  };
  const change = (operation, headers = {}) => send("admin", `/api/players/${operation}`, { method: "POST",
    headers: { origin: adminOrigin, "x-nexus-action": "1", "tailscale-user-login": "host@example.test", ...headers } });
  const upgrade = { headers: { origin: playerOrigin, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } };
  const reported = async () => JSON.parse((await send("admin", "/api/games")).body).players;

  // Closed from the start: no page, library, game or socket, but still healthy.
  assert.deepEqual(await reported(), { open: false });
  for (const path of ["/", "/app.js", "/api/games", "/games/runtime-fixture/", "/healthz?x", "/missing"]) {
    const answer = await send("player", path);
    assert.deepEqual([answer.status, answer.body, answer.headers["cache-control"]], [503, '{"error":"PLAYERS_CLOSED"}', "no-store"], path);
  }
  const page = await send("player", "/games/runtime-fixture/", { headers: { accept: "text/html,*/*" } });
  assert.deepEqual([page.status, page.headers["cache-control"]], [503, "no-store"]);
  assert.match(page.body, /table is closed/);
  // The same page meets a friend who is early and one who stays after the host has closed.
  assert.match(page.body, /not opened it yet, or game night is over/);
  assert.doesNotMatch(page.body, /fixture/i);
  assert.equal((await send("player", "/healthz")).status, 200);
  assert.equal((await send("player", "/games/runtime-fixture/socket", upgrade)).status, 503);

  // Nothing a player sends can open, close or change anything, not even the host page's own request.
  const tryEverything = async (status) => {
    const { revision } = supervisor.getActiveRuntime();
    const before = [playerAccess.isOpen, playerAccess.version, revision];
    for (const path of ["/api/players/open", "/api/players/close", "/api/games/runtime-fixture/start", "/api/games/runtime-fixture/stop", "/api/games/other-game/start"]) {
      for (const origin of [adminOrigin, playerOrigin]) {
        const answer = await send("player", path, { method: "POST", headers: { origin, "x-nexus-action": "1",
          "x-nexus-active-game": "runtime-fixture", "x-nexus-runtime-revision": revision } });
        assert.equal(answer.status, status, path);
      }
    }
    assert.deepEqual([playerAccess.isOpen, playerAccess.version, supervisor.getActiveRuntime().revision], before);
    assert.equal(supervisor.getActiveRuntime().status, "running");
  };
  await tryEverything(503);

  // Only the host surface operates it, with the same protection as Start and Stop.
  assert.equal((await change("open", { origin: "https://evil.example" })).status, 403);
  assert.equal((await change("open", { "x-nexus-action": "" })).status, 403);
  assert.equal((await send("admin", "/api/players/open")).status, 404);
  assert.equal(playerAccess.isOpen, false);
  record = async () => { throw new Error("disk full"); };
  assert.deepEqual(await change("open").then(({ status, body }) => [status, body]), [503, '{"error":"AUDIT_UNAVAILABLE"}']);
  assert.equal(playerAccess.isOpen, false);

  record = async () => undefined;
  assert.equal((await change("open")).status, 200);
  assert.deepEqual(await reported(), { open: true });
  await tryEverything(404);
  assert.equal((await send("player", "/games/runtime-fixture/")).status, 200);
  const live = await open("player", "/games/runtime-fixture/socket", upgrade);
  assert.equal(live.status, 101);
  live.stream.on("error", () => undefined);
  const dropped = new Promise((done) => live.stream.once("close", done));

  // Closing works even when it cannot be recorded, and the game keeps running.
  record = async () => { throw new Error("disk full"); };
  assert.equal((await change("close")).status, 200);
  await dropped;
  assert.equal((await send("player", "/games/runtime-fixture/")).status, 503);
  assert.equal(supervisor.getActiveRuntime().status, "running");

  // An Open still waiting for its record must not undo a Close that came after it.
  let finish;
  record = () => new Promise((done) => { finish = done; });
  const slow = change("open");
  while (finish === undefined) await new Promise((done) => setTimeout(done, 5));
  record = async () => undefined;
  assert.equal((await change("close")).status, 200);
  finish();
  assert.equal((await slow).status, 409);
  assert.deepEqual(await reported(), { open: false });
  assert.deepEqual(events.at(-1), ["player-access.closed", "host@example.test"]);
  assert.ok(events.some(([event]) => event === "player-access.open-requested"));
});
