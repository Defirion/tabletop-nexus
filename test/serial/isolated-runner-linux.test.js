import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { RuntimeDiagnostics } from "../../src/runtime/diagnostics.js";
import { probeGameRunner, startGameRunner } from "../../src/runtime/game-runner.js";
import { createIsolatedGameLauncher } from "../../src/runtime/isolated-launcher.js";
import { controlSocketPath, readMessages, writeMessage } from "../../src/runtime/runner-protocol.js";
import { RuntimeSupervisor } from "../../src/runtime/supervisor.js";
import { createNexusServer } from "../../src/server.js";

const linuxOnly = { skip: process.platform !== "linux", timeout: 60_000 };
const fixture = fileURLToPath(new URL("../../fixtures/runtime-game/server.mjs", import.meta.url));

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "nexus-runner-"));
  const directory = join(root, "sockets");
  await mkdir(directory, { mode: 0o750 });
  await chmod(directory, 0o750);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, directory };
}

const game = (root, id, args = []) => ({ root, manifest: {
  schema: 3, id, name: id, players: { min: 1, max: 4 }, capabilities: { tvLess: true },
  runtime: { command: process.execPath, args: [fixture, ...args] },
} });

function supervise(t, directory, options = {}) {
  const { connectTimeoutMs = 3_000, stopTimeoutMs = 10_000, ...rest } = options;
  const supervisor = new RuntimeSupervisor({
    launcher: createIsolatedGameLauncher({ directory, connectTimeoutMs, stopTimeoutMs }),
    requireDistinctSecurityBoundary: true, startupTimeoutMs: 8_000, pollIntervalMs: 20,
    stopGracePeriodMs: 500, ...rest,
  });
  t.after(() => supervisor.stop().catch(() => undefined));
  return supervisor;
}

async function runner(t, directory, options = {}) {
  const started = await startGameRunner({ directory, orphanGracePeriodMs: 200, ...options });
  t.after(() => started.close());
  return started;
}

// A hand-driven Nexus side of the control connection.
function rawControl(directory) {
  const socket = connect({ path: controlSocketPath(directory) });
  const messages = [];
  const waiters = [];
  socket.on("error", () => undefined);
  readMessages(socket, { maxBytes: 1024 * 1024, onInvalid: () => socket.destroy(),
    onMessage: (message) => { messages.push(message); for (const wake of waiters.splice(0)) wake(); } });
  return { socket, async next(type) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const found = messages.find((message) => message.type === type);
      if (found) return found;
      await Promise.race([new Promise((wake) => waiters.push(wake)), new Promise((wake) => setTimeout(wake, 50))]);
    }
    return assert.fail(`no ${type} message; saw ${JSON.stringify(messages)}`);
  } };
}
const launchRequest = (id, port, args = []) => ({ type: "launch", id: id.repeat(32), output: false, spec: {
  command: process.execPath, args: [fixture, ...args], cwd: tmpdir(),
  environment: { HOST: "127.0.0.1", PORT: String(port), BASE_PATH: "/games/raw", NEXUS_LAUNCH_TOKEN: "raw-launch-token" },
} });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("HTTP, SSE and WebSocket play, switching and stop work through the runner's sockets", linuxOnly, async (t) => {
  const { root, directory } = await scratch(t);
  await runner(t, directory);
  await probeGameRunner(directory);
  const configPath = join(root, "nexus.config.json");
  for (const id of ["game-a", "game-b"]) {
    await mkdir(join(root, id));
    await writeFile(join(root, id, "boardgame.json"), JSON.stringify(game(root, id).manifest));
  }
  await writeFile(configPath, JSON.stringify({ games: [{ path: "game-a" }, { path: "game-b" }] }));
  const supervisor = supervise(t, directory);
  const server = createNexusServer(configPath, { supervisor });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const start = (id) => fetch(`${origin}/api/games/${id}/start`, { method: "POST", headers: { "x-nexus-action": "1",
    "x-nexus-active-game": supervisor.getActiveRuntime()?.gameId ?? "", "x-nexus-runtime-revision": supervisor.getActiveRuntime()?.revision ?? "" } });

  assert.equal((await start("game-a")).status, 200);
  const body = "x".repeat(300_000);
  const echo = await (await fetch(`${origin}/games/game-a/api/echo?a=1`, { method: "POST", body })).json();
  assert.equal(echo.body, body);
  assert.equal(echo.url, "/api/echo?a=1");
  assert.equal((await fetch(`${origin}/games/game-a/__NEXUS/status`)).status, 404);

  const abort = new AbortController();
  const stream = await fetch(`${origin}/games/game-a/events`, { signal: abort.signal });
  assert.match(new TextDecoder().decode((await stream.body.getReader().read()).value), /data: connected/);
  abort.abort();
  const streams = async () => (await (await fetch(`${origin}/games/game-a/stream-state`)).json()).activeStreams;
  const deadline = Date.now() + 3_000;
  while (await streams() !== 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
  assert.equal(await streams(), 0, "a closed browser stream must close inside the game");

  const websocket = await new Promise((done, reject) => {
    const req = request(`${origin}/games/game-a/socket`, { agent: false, headers: { connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    req.once("upgrade", (_response, socket) => done(socket));
    req.once("response", (response) => reject(new Error(`no upgrade: ${response.statusCode}`)));
    req.once("error", reject);
    req.end();
  });
  websocket.on("error", () => undefined);
  const closed = new Promise((done) => websocket.once("close", done));
  websocket.resume();

  assert.equal((await start("game-b")).status, 200);
  await closed;
  assert.equal((await fetch(`${origin}/games/game-a/`)).status, 503);
  assert.equal((await fetch(`${origin}/games/game-b/`)).status, 200);
  assert.equal((await readdir(directory)).length, 2, "only the control socket and the running game's socket exist");
  await supervisor.stop();
  assert.deepEqual(await readdir(directory), ["control.sock"]);
});

test("a game ends when its Nexus connection drops, and the next launch waits for it", linuxOnly, async (t) => {
  const { root, directory } = await scratch(t);
  await runner(t, directory);
  const pids = join(root, "pids");
  const first = rawControl(directory);
  writeMessage(first.socket, launchRequest("a", 45_999, ["--helper-listener-root", "--ignore-sigterm", "--helper-ignore-sigterm", `--runtime-pids-file=${pids}`]));
  await first.next("launched");
  let owned = [];
  while (owned.length < 2) {
    owned = (await readFile(pids, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
    await new Promise((done) => setTimeout(done, 20));
  }
  const second = rawControl(directory);
  writeMessage(second.socket, launchRequest("b", 45_998));
  assert.match((await second.next("rejected")).reason, /another Nexus connection/);
  second.socket.destroy();

  first.socket.destroy(); // as when Nexus is killed
  await supervise(t, directory).start(game(root, "after"));
  assert.deepEqual(owned.filter(alive), [], "the abandoned game was fully removed before the next one started");
});

test("without a runner a launch fails closed, and a runner that appears late is used", linuxOnly, async (t) => {
  const { root, directory } = await scratch(t);
  const marker = join(root, "pids");
  const unavailable = supervise(t, directory, { connectTimeoutMs: 300 });
  await assert.rejects(unavailable.start(game(root, "game-a", ["--helper-listener-root", `--runtime-pids-file=${marker}`])),
    (error) => error.exit.error.code === "GAME_RUNNER_UNAVAILABLE");
  await assert.rejects(readFile(marker), { code: "ENOENT" }, "the game must never run beside Nexus instead");
  assert.equal(unavailable.getActiveRuntime(), null);

  const patient = supervise(t, directory);
  const starting = patient.start(game(root, "game-a"));
  await new Promise((done) => setTimeout(done, 300));
  await runner(t, directory);
  assert.equal((await starting).status, "running");
});

test("Nexus refuses a planted control path and an unresponsive runner never looks stopped", linuxOnly, async (t) => {
  const { root, directory } = await scratch(t);
  const elsewhere = join(root, "elsewhere.sock");
  let contacted = 0;
  const decoy = createServer(() => { contacted += 1; });
  await new Promise((done) => decoy.listen(elsewhere, done));
  t.after(() => decoy.close());
  await symlink(elsewhere, controlSocketPath(directory));
  await assert.rejects(supervise(t, directory, { connectTimeoutMs: 200 }).start(game(root, "game-a")), /exited before becoming ready/);
  assert.equal(contacted, 0);
  await rm(controlSocketPath(directory));

  const sockets = [];
  const stuck = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    writeMessage(socket, { type: "hello", protocol: 1 });
    socket.once("data", () => writeMessage(socket, { type: "launched" }));
  });
  await new Promise((done) => stuck.listen(controlSocketPath(directory), done));
  t.after(() => { for (const socket of sockets) socket.destroy(); stuck.close(); });
  const supervisor = supervise(t, directory, { startupTimeoutMs: 200, stopTimeoutMs: 100, stopGracePeriodMs: 50 });
  await assert.rejects(supervisor.start(game(root, "game-a")), { code: "GAME_READINESS_TIMEOUT" });
  assert.equal(supervisor.getState("game-a").status, "failed");
  assert.match(supervisor.getState("game-a").error, /did not confirm that the game stopped/);
  assert.notEqual(supervisor.getActiveRuntime(), null, "an unconfirmed game keeps the active slot");
  for (const socket of sockets) socket.destroy();
});

test("the runner rejects malformed launches and stays available", linuxOnly, async (t) => {
  const { directory } = await scratch(t);
  await runner(t, directory);
  const good = launchRequest("a", 45_997);
  for (const bad of [
    { type: "stop" }, { ...good, id: "../../etc/x" }, { ...good, id: "A".repeat(32) },
    { ...good, spec: { ...good.spec, cwd: "relative" } }, { ...good, spec: { ...good.spec, args: [1] } },
    { ...good, spec: { ...good.spec, environment: { ...good.spec.environment, HOST: "0.0.0.0" } } },
    { ...good, spec: { ...good.spec, environment: { ...good.spec.environment, PORT: "0" } } }, { ...good, spec: null },
  ]) {
    const client = rawControl(directory);
    writeMessage(client.socket, bad);
    await client.next("rejected");
    client.socket.destroy();
  }
  const garbage = rawControl(directory);
  const closed = new Promise((done) => garbage.socket.once("close", done));
  garbage.socket.write("not json\n");
  await closed;
  await probeGameRunner(directory);
});

test("game output reaches host diagnostics with tokens redacted; runner settings stay out of the game", linuxOnly, async (t) => {
  const { root, directory } = await scratch(t);
  process.env.NEXUS_RUNNER_PRIVATE_TEST = "runner-only-setting";
  t.after(() => { delete process.env.NEXUS_RUNNER_PRIVATE_TEST; });
  await runner(t, directory);
  const diagnostics = new RuntimeDiagnostics();
  const supervisor = supervise(t, directory, { diagnostics });
  const noisy = game(root, "noisy");
  noisy.manifest.runtime.args = ["-e", "console.log('ENV ' + JSON.stringify(process.env)); console.error('bye'); process.exitCode = 7;"];
  await assert.rejects(supervisor.start(noisy), { code: "GAME_EXITED_BEFORE_READY" });
  const [launch] = diagnostics.snapshot().launches;
  assert.equal(launch.exit.code, 7);
  assert.equal(launch.stderr.text, "bye\n");
  assert.match(launch.stdout.text, /"NEXUS_LAUNCH_TOKEN":"\[redacted\]"/);
  assert.match(launch.stdout.text, /"NEXUS_LIFECYCLE_TOKEN":"\[redacted\]"/);
  assert.doesNotMatch(launch.stdout.text, /runner-only-setting/);
});

test("exclusive mode refuses to run outside its own container", linuxOnly, async (t) => {
  const { directory } = await scratch(t);
  if (process.ppid === 1) return t.skip("this test process is itself a container's direct child");
  await assert.rejects(startGameRunner({ directory, exclusive: true }), /dedicated container/);
});
