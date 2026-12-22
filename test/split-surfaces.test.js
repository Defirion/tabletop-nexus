import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import { createNexusServer } from "../src/server.js";
import { RuntimeSupervisor } from "../src/runtime/supervisor.js";

const playerOrigin = "https://play.nexus.test";
const adminOrigin = "https://admin.nexus.test";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "nexus-split-"));
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({
    publicOrigin: playerOrigin,
    games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }],
  }));
  const supervisor = new RuntimeSupervisor({ startupTimeoutMs: 5_000, pollIntervalMs: 20, stopGracePeriodMs: 500 });
  const servers = [];
  t.after(async () => {
    await supervisor.stop();
    await Promise.all(servers.map((server) => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    })));
    await rm(root, { recursive: true, force: true });
  });
  async function surface(name, origin) {
    const server = createNexusServer(configPath, { supervisor, surface: name, origin });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (path, { method = "GET", headers = {} } = {}) => new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.address().port, method, path,
        headers: { host: new URL(origin).host, ...headers }, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers,
          body: Buffer.concat(chunks).toString() }));
      });
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve({ status: res.statusCode, headers: res.headers, body: "" });
      });
      req.on("error", reject);
      req.setTimeout(5_000, () => req.destroy(new Error("request timed out")));
      req.end();
    });
  }
  const player = await surface("player", playerOrigin);
  const admin = await surface("admin", adminOrigin);
  const action = (operation, extra = {}) => ({ method: "POST", headers: {
    "x-nexus-action": "1", origin: adminOrigin,
    "x-nexus-active-game": supervisor.getActiveRuntime()?.gameId ?? "",
    "x-nexus-runtime-revision": supervisor.getActiveRuntime()?.revision ?? "", ...extra,
  } });
  return { player, admin, action, supervisor };
}

test("split surfaces share lifecycle state but players cannot start/stop or receive admin state", async (t) => {
  const { player, admin, action, supervisor } = await setup(t);
  const initial = JSON.parse((await player("/api/games")).body);
  assert.equal(initial.surface, "player");
  assert.equal(initial.runtime, null);
  assert.equal(initial.games[0].status, "unavailable");
  assert.equal(initial.games[0].playUrl, undefined);
  const path = "/api/games/runtime-fixture";
  for (const suffix of ["/start", "/stop", "/%73tart", "/start?x=1", "/../runtime-fixture/start"]) {
    assert.equal((await player(path + suffix, action("start"))).status, 404, suffix);
  }
  for (const route of ["/admin", "/api/admin", "/runtime-diagnostics.json"]) {
    assert.equal((await player(route)).status, 404);
  }
  assert.equal(supervisor.getActiveRuntime(), null);
  assert.equal((await admin(path + "/start", action("start", { origin: playerOrigin }))).status, 403);
  assert.equal((await admin(path + "/start", action("start"))).status, 200);
  const running = JSON.parse((await player("/api/games")).body);
  assert.equal(running.games[0].playUrl, "/games/runtime-fixture/");
  assert.deepEqual(running.runtime, { gameId: "runtime-fixture", status: "running" });
  assert.doesNotMatch(JSON.stringify(running), /revision|recovered|recovery|failureReason|launchToken|command|args|127\.0\.0\.1/);
  assert.equal((await player(path + "/stop", action("stop"))).status, 404);
  assert.equal(supervisor.getActiveRuntime().status, "running");
  assert.equal((await player("/games/runtime-fixture/")).status, 200);
  for (const target of ["__nexus/status", "__NEXUS/status", "%5f%5fNe%58uS/status"]) {
    assert.equal((await player(`/games/runtime-fixture/${target}`)).status, 404);
  }
  assert.equal((await admin("/games/runtime-fixture/")).status, 404);
  assert.equal((await admin(path + "/stop", action("stop"))).status, 200);
  assert.equal(JSON.parse((await player("/api/games")).body).runtime, null);
});

test("split HTTP and upgrade requests enforce their configured Host and origin", async (t) => {
  const { player, admin, action } = await setup(t);
  for (const send of [player, admin]) {
    assert.equal((await send("/api/games", { headers: { host: "attacker.test", "x-forwarded-host": "play.nexus.test" } })).status, 403);
    assert.equal((await send("http://attacker.test/api/games")).status, 403);
    assert.equal((await send("//play.nexus.test/api/games")).status, 403);
    assert.equal((await send("/")).headers["x-frame-options"], "DENY");
    assert.match((await send("/")).headers["content-security-policy"], /frame-ancestors 'none'/);
  }
  assert.equal((await admin("/api/games/runtime-fixture/start", action("start"))).status, 200);
  const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  for (const origin of [undefined, "https://attacker.test", adminOrigin]) {
    const headers = { ...upgrade, ...(origin ? { origin } : {}) };
    assert.equal((await player("/games/runtime-fixture/socket", { headers })).status, 403);
  }
  assert.equal((await player("/games/runtime-fixture/socket", { headers: { ...upgrade, origin: playerOrigin, host: "attacker.test" } })).status, 403);
  assert.equal((await admin("/games/runtime-fixture/socket", { headers: { ...upgrade, origin: adminOrigin } })).status, 403);
  assert.equal((await player("/games/runtime-fixture/socket", { headers: { ...upgrade, origin: playerOrigin } })).status, 101);
});

test("split surfaces require an explicit canonical origin and reject unknown modes", () => {
  for (const surface of ["player", "admin"]) {
    for (const origin of [undefined, "", "https://play.nexus.test/", "https://play.nexus.test/path", "https://user@play.nexus.test", "file:///tmp/nexus"]) {
      assert.throws(() => createNexusServer("unused", { surface, origin }), /explicit HTTP/);
    }
  }
  assert.throws(() => createNexusServer("unused", { surface: "typo" }), /Invalid Nexus surface/);
});
