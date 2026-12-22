import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { RuntimeSupervisor } from "../src/runtime/supervisor.js";
import { createNexusServer, shutdownNexus, startSplitNexusServers } from "../src/server.js";
import { readSplitConfiguration } from "../src/split-config.js";

const playerOrigin = "https://play.nexus.test";
const adminOrigin = "https://nexus.tailnet.test";
const absolute = process.platform === "win32" ? "C:\\run\\player.sock" : "/run/nexus-player/player.sock";
const complete = { NEXUS_PLAYER_SOCKET: absolute, NEXUS_PLAYER_ORIGIN: playerOrigin, NEXUS_ADMIN_ORIGIN: adminOrigin, NEXUS_GAME_RUNNER: "/run/nexus-runner",
  NEXUS_AUDIT_DIR: "/var/lib/nexus-audit" };

function send(target, path, headers = {}, method = "GET") {
  return new Promise((done, reject) => {
    const req = request({ ...target, path, method, headers, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => done({ status: response.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("split settings are all-or-nothing and never fall back to the combined portal", () => {
  assert.equal(readSplitConfiguration({}), null);
  assert.equal(readSplitConfiguration({ NEXUS_GAME_RUNNER: "/run/nexus-runner" }), null, "isolation alone keeps the LAN portal");
  assert.deepEqual({ ...readSplitConfiguration(complete) }, { playerSocket: absolute, playerOrigin, adminOrigin,
    playerHost: "play.nexus.test", adminHost: "nexus.tailnet.test" });
  for (const name of Object.keys(complete)) {
    for (const value of [undefined, ""]) {
      assert.throws(() => readSplitConfiguration({ ...complete, [name]: value }), new RegExp(name), `${name}=${value}`);
    }
  }
  for (const [change, message] of [
    [{ NEXUS_PLAYER_ORIGIN: "http://play.nexus.test" }, /https/],
    [{ NEXUS_PLAYER_ORIGIN: "https://play.nexus.test/" }, /without a path/],
    [{ NEXUS_ADMIN_ORIGIN: "nexus.tailnet.test" }, /without a path/],
    [{ NEXUS_ADMIN_ORIGIN: "http://play.nexus.test:8400" }, /different hostnames/],
    [{ NEXUS_PLAYER_SOCKET: "player.sock" }, /player socket path/],
  ]) assert.throws(() => readSplitConfiguration({ ...complete, ...change }), message);
});

test("no listener accepts Nexus's own proxied requests, and administration refuses public ingress", async (t) => {
  const supervisor = { getActiveRuntime: () => null, acquireActiveRuntime: () => null };
  for (const [surface, origin] of [["lan", undefined], ["player", playerOrigin], ["admin", adminOrigin]]) {
    const server = createNexusServer("unused", { supervisor, surface, origin });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
    const target = { host: "127.0.0.1", port: server.address().port };
    const host = { host: origin ? new URL(origin).host : "127.0.0.1" };
    assert.equal((await send(target, "/healthz", host)).status, 200, surface);
    assert.equal((await send(target, "/healthz", { ...host, "x-nexus-hop": "1" })).status, 403, surface);
    for (const name of ["cf-connecting-ip", "cf-ray", "tailscale-funnel-request"]) {
      assert.equal((await send(target, "/healthz", { ...host, [name]: "1" })).status, surface === "admin" ? 403 : 200, `${surface} ${name}`);
    }
  }
});

test("split servers share one game across a player socket and an admin port, then shut down together", {
  skip: process.platform !== "linux", timeout: 30_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nexus-split-listeners-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "player");
  await mkdir(directory);
  await chmod(directory, 0o750);
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ publicOrigin: "http://192.168.1.20:8400",
    games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const supervisor = new RuntimeSupervisor({ startupTimeoutMs: 5_000, pollIntervalMs: 20, stopGracePeriodMs: 500 });
  const playerSocket = join(directory, "player.sock");
  const options = { host: "127.0.0.1", port: 0, configPath, supervisor, playerSocket, playerOrigin, adminOrigin };
  const servers = await startSplitNexusServers(options);
  t.after(() => shutdownNexus(Object.values(servers), supervisor).catch(() => undefined));
  assert.equal(servers.player.address(), playerSocket, "players must have no TCP listener");
  assert.equal((await lstat(playerSocket)).mode & 0o777, 0o660);
  await assert.rejects(startSplitNexusServers(options), /already exists/);

  const adminTarget = { host: "127.0.0.1", port: servers.admin.address().port };
  const adminHeaders = { host: "nexus.tailnet.test", origin: adminOrigin };
  assert.equal((await send(adminTarget, "/api/games/runtime-fixture/start", { ...adminHeaders, "x-nexus-action": "1",
    "x-nexus-active-game": "", "x-nexus-runtime-revision": "" }, "POST")).status, 200);
  assert.equal(JSON.parse((await send(adminTarget, "/api/games", adminHeaders)).body).publicOrigin, playerOrigin);
  const play = async () => (await send({ socketPath: playerSocket }, "/games/runtime-fixture/", { host: "play.nexus.test" })).status;
  assert.equal(await play(), 503, "players stay out until the host opens the site");
  assert.equal((await send(adminTarget, "/api/players/open", { ...adminHeaders, "x-nexus-action": "1" }, "POST")).status, 200);
  assert.equal(await play(), 200);

  const healthcheck = () => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/healthcheck.js", import.meta.url))],
    { env: { ...process.env, ...complete, NEXUS_PLAYER_SOCKET: playerSocket, PORT: String(adminTarget.port) } });
  await healthcheck();
  const { port } = servers.admin.address();
  await shutdownNexus(Object.values(servers), supervisor);
  assert.equal(supervisor.getActiveRuntime(), null);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(send({ host: "127.0.0.1", port }, "/healthz"));
  await assert.rejects(healthcheck());
});
