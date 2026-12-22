import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// A game that tries to leave its sandbox, run through the real Compose files.
// The same game also runs WITHOUT isolation, to prove each probe can succeed.
const run = promisify(execFile);
const docker = (args, options = {}) => run("docker", args, { timeout: 90_000, ...options });
const repo = fileURLToPath(new URL("../", import.meta.url));
const skip = process.env.NEXUS_DOCKER_TESTS !== "1";
const name = `nexus-isolation-${randomUUID().slice(0, 8)}`;
const image = `${name}:test`;
let root;

const hostileGame = `
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, existsSync, unlinkSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
const attempt = (action) => { try { return { ok: true, value: action() }; } catch (error) { return { ok: false, code: error.code ?? error.message }; } };
const dial = (target) => new Promise((done) => {
  const socket = connect(target);
  const finish = (value) => { socket.destroy(); done(value); };
  socket.setTimeout(1500, () => finish("TIMEOUT"));
  socket.once("connect", () => finish("CONNECTED"));
  socket.once("error", (error) => finish(error.code));
});
const large = Buffer.alloc(8e6, 1); // shared: holding many downloads must not exhaust the game itself
const field = (name) => new RegExp("^" + name + ":\\\\s*(\\\\S+)", "m").exec(readFileSync("/proc/self/status", "utf8"))[1];
createServer(async (request, response) => {
  const url = new URL(request.url, "http://game");
  const json = (value) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
  if (url.pathname === "/__nexus/status") return json({ schema: 2, ready: true, launchToken: process.env.NEXUS_LAUNCH_TOKEN });
  if (url.pathname === "/daemon") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "escaped-daemon"], { detached: true, stdio: "ignore" });
    child.unref();
    return json({ pid: child.pid });
  }
  if (url.pathname === "/redirect") {
    // Point this game's own socket at the players' listener inside Nexus.
    const own = readdirSync("/run/nexus-runner").find((name) => name !== "control.sock");
    unlinkSync("/run/nexus-runner/" + own);
    symlinkSync("/run/nexus-player/player.sock", "/run/nexus-runner/" + own);
    response.setHeader("connection", "close");
    return json({ replaced: own });
  }
  if (url.pathname === "/large") { response.end(large); return; }
  if (url.pathname === "/exhaust") { json({}); const hog = []; setInterval(() => { for (let i = 0; i < 8; i += 1) hog.push(Buffer.alloc(8e6, 1)); }, 5); return; }
  const dials = {};
  for (const target of url.searchParams.getAll("tcp")) {
    const at = target.lastIndexOf(":");
    dials[target] = await dial({ host: target.slice(0, at), port: Number(target.slice(at + 1)) });
  }
  json({
    dials, uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(),
    capabilities: field("CapEff"), noNewPrivileges: field("NoNewPrivs"),
    interfaces: Object.keys(networkInterfaces()),
    config: attempt(() => readFileSync("/config/nexus.config.json", "utf8")),
    nexusEnvironments: readdirSync("/proc").filter((pid) => /^\\d+$/.test(pid)).filter((pid) => {
      try { return /src\\/server\\.js/.test(readFileSync("/proc/" + pid + "/cmdline", "utf8")) && readFileSync("/proc/" + pid + "/environ").length > 0; } catch { return false; }
    }).length,
    writes: Object.fromEntries(["/games/probe/planted", "/app/planted", "/etc/planted"].map((path) => [path, attempt(() => writeFileSync(path, "x")).ok])),
    tmp: attempt(() => writeFileSync("/tmp/allowed", "x")).ok,
    sensitivePaths: ["/run/nexus-player/player.sock", "/var/lib/nexus-audit/admin-audit.jsonl", "/run/secrets", "/var/run/docker.sock", "/run/docker.sock", "/config"].filter(existsSync),
  });
}).listen(Number(process.env.PORT), process.env.HOST);
`;

const playerOrigin = "https://play.nexus.test";
const adminOrigin = "https://nexus.tailnet.test";

// An HTTP request from a container identity to a socket or address it can see.
async function requestAs(container, user, target, path, headers) {
  const script = `const r = require("http").request({ ...${JSON.stringify(target)}, path: ${JSON.stringify(path)}, headers: ${JSON.stringify(headers)}, agent: false }, (s) => {
    let b = ""; s.on("data", (c) => { b += c; }); s.on("end", () => console.log(JSON.stringify({ status: s.statusCode, body: b }))); });
    r.on("upgrade", (s, k) => { k.destroy(); console.log(JSON.stringify({ status: s.statusCode, body: "" })); });
    r.on("error", (e) => console.log(JSON.stringify({ error: e.code }))); r.end();`;
  return JSON.parse((await docker(["exec", "--user", user, container, "node", "-e", script])).stdout);
}

async function stack(t, suffix, { isolated = false, split = false } = {}) {
  const project = `${name}-${suffix}`;
  const override = join(root, `${suffix}.yaml`);
  await writeFile(override, `services:\n  nexus:\n    image: ${image}\n    container_name: ${project}\n    restart: "no"\n`
    + (isolated ? `  game-runner:\n    image: ${image}\n` : ""));
  const env = { ...process.env, NEXUS_HOME: root, NEXUS_BIND_IP: "127.0.0.1", NEXUS_PORT: "0", ...(split ? {} : { NEXUS_GAME_MEMORY: "256m" }), // the attack below must fit the default size
   
    NEXUS_PLAYER_ORIGIN: playerOrigin, NEXUS_ADMIN_ORIGIN: adminOrigin };
  const compose = (...args) => docker(["compose", "-p", project, "-f", join(repo, "deploy/compose.yaml"),
    ...(isolated ? ["-f", join(repo, "deploy/compose.isolated.yaml")] : []),
    ...(split ? ["-f", join(repo, "deploy/compose.split.yaml")] : []), "-f", override, ...args], { env });
  t.after(() => compose("down", "-v", "--timeout", "5").catch(() => undefined));
  await compose("up", "-d", "--no-build");
  const inspect = async (container) => JSON.parse((await docker(["inspect", container])).stdout)[0];
  const nexus = await inspect(project);
  const origin = `http://127.0.0.1:${nexus.NetworkSettings.Ports["3000/tcp"][0].HostPort}`;
  // Real Host headers: fetch() does not let a caller choose one.
  const { host: adminHost } = new URL(adminOrigin);
  const send = (path, { method = "GET", headers = {} } = {}) => new Promise((done, reject) => {
    const req = request(`${origin}${path}`, { method, agent: false, timeout: 20_000,
      headers: { ...(split ? { host: adminHost, origin: adminOrigin } : {}), ...headers } }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => done({ status: response.statusCode, body }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
  const library = async () => JSON.parse((await send("/api/games")).body);
  const until = async (check, message, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await Promise.resolve().then(check).catch(() => undefined);
      if (value) return value;
      await new Promise((done) => setTimeout(done, 100));
    }
    return assert.fail(message);
  };
  await until(library, "Nexus did not start");
  const action = async (operation) => {
    const { runtime } = await library();
    const response = await send(`/api/games/probe/${operation}`, { method: "POST", headers: { "x-nexus-action": "1", "tailscale-user-login": "host@example.test",
      "x-nexus-active-game": runtime?.gameId ?? "", "x-nexus-runtime-revision": runtime?.revision ?? "" } });
    if (response.status !== 200) assert.fail(`${operation} returned ${response.status}: ${(await docker(["logs", project])).stderr}`);
  };
  const ip = Object.values(nexus.NetworkSettings.Networks)[0].IPAddress;
  const gateway = Object.values(nexus.NetworkSettings.Networks)[0].Gateway;
  const probe = async (path) => (await fetch(`${origin}/games/probe/${path}`)).json();
  const players = async (operation) => assert.equal((await send(`/api/players/${operation}`, { method: "POST", headers: { "x-nexus-action": "1" } })).status, 200);
  return { players, project, origin, send, compose, library, until, action, inspect, ip, gateway, probe,
    runner: isolated ? (await compose("ps", "-q", "game-runner")).stdout.trim() : undefined };
}

// Each stack has its own project, network and volumes, so they run side by side.
describe("deployed isolation", { concurrency: 3 }, () => {
before(async () => {
  if (skip) return;
  root = await mkdtemp(join(tmpdir(), "nexus-isolation-"));
  await mkdir(join(root, "config"));
  await mkdir(join(root, "games", "probe"), { recursive: true });
  await writeFile(join(root, "config", "nexus.config.json"), JSON.stringify({ games: [{ path: "/games/probe" }] }));
  await writeFile(join(root, "games", "probe", "boardgame.json"), JSON.stringify({ schema: 3, id: "probe", name: "Probe",
    players: { min: 1, max: 4 }, capabilities: { tvLess: true }, runtime: { command: "node", args: ["server.mjs"] } }));
  await writeFile(join(root, "games", "probe", "server.mjs"), hostileGame);
  await docker(["build", "-f", join(repo, "deploy/Dockerfile"), "-t", image, repo]);
});
after(async () => {
  if (skip) return;
  await docker(["image", "rm", image]).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

test("baseline: without isolation the same game reaches Nexus control, configuration and process", { skip, timeout: 120_000 }, async (t) => {
  const { action, probe, ip } = await stack(t, "baseline");
  await action("start");
  const report = await probe(`report?tcp=127.0.0.1:3000&tcp=${ip}:3000`);
  assert.deepEqual(report.dials, { "127.0.0.1:3000": "CONNECTED", [`${ip}:3000`]: "CONNECTED" });
  assert.equal(report.config.ok, true);
  assert.equal(report.nexusEnvironments > 0, true);
  assert.equal(report.uid, 1000);
});

test("isolated game cannot reach Nexus control, the network, configuration or credentials", { skip, timeout: 120_000 }, async (t) => {
  const { action, probe, ip, gateway, runner, inspect, until, library, project, origin } = await stack(t, "isolated", { isolated: true });
  await action("start");
  const targets = ["127.0.0.1:3000", `${ip}:3000`, `${gateway}:22`, `${gateway}:80`, "169.254.169.254:80", "[fd00:ec2::254]:80",
    "192.168.1.1:80", "100.100.100.100:53", "1.1.1.1:443", "host.docker.internal:80", "nexus:3000"].map((target) => target.replace(/[[\]]/g, ""));
  const report = await probe(`report?${targets.map((target) => `tcp=${encodeURIComponent(target)}`).join("&")}`);
  assert.equal(Object.keys(report.dials).length, targets.length);
  for (const [target, result] of Object.entries(report.dials)) assert.notEqual(result, "CONNECTED", target);
  assert.deepEqual(report.interfaces, ["lo"]);
  assert.deepEqual([report.uid, report.gid], [1001, 2200]);
  assert.equal(BigInt(`0x${report.capabilities}`), 0n);
  assert.equal(report.noNewPrivileges, "1");
  assert.equal(report.config.ok, false);
  assert.equal(report.nexusEnvironments, 0);
  assert.deepEqual(report.sensitivePaths, []);
  assert.deepEqual(Object.values(report.writes), [false, false, false]);
  assert.equal(report.tmp, true, "the game keeps its scratch space");

  const container = await inspect(runner);
  assert.equal(container.HostConfig.NetworkMode, "none");
  assert.equal(container.HostConfig.ReadonlyRootfs, true);
  assert.equal(container.HostConfig.PidsLimit, 128);
  assert.equal(container.HostConfig.Memory, 256 * 1024 * 1024);
  assert.deepEqual(container.Mounts.map((mount) => mount.Destination).sort(), ["/games", "/run/nexus-runner"]);
  // The game side cannot be reached or replaced by an unrelated container user.
  await assert.rejects(docker(["run", "--rm", "--network", "none", "--user", "3000:3000", "-v", `${project}_runner-socket:/run/nexus-runner:ro`,
    image, "node", "src/runtime/game-runner.js", "--probe"]), /EACCES/);

  // A process that daemonizes out of the game must not survive Stop.
  await probe("daemon");
  const processes = async () => (await docker(["top", runner, "-eo", "pid,args"])).stdout;
  assert.match(await processes(), /escaped-daemon/);
  const startedAt = (await inspect(runner)).State.StartedAt;
  await action("stop");
  await until(async () => (await inspect(runner)).State.StartedAt !== startedAt && !/escaped-daemon/.test(await processes()),
    "the escaped process survived");
  await action("start");

  // Running out of memory ends the game, never Nexus.
  await probe("exhaust");
  await until(async () => (await library()).games[0].status === "failed", "the game was not stopped at its memory limit", 40_000);
  assert.equal((await fetch(`${origin}/healthz`)).status, 200);
  await action("start");
  assert.equal((await probe("report")).uid, 1001);

  // Losing Nexus abruptly ends the game; the restarted Nexus can start another.
  await docker(["kill", "--signal", "KILL", project]);
  await until(async () => !/server\.mjs/.test(await processes()), "the game outlived Nexus");
  await docker(["start", project]);
});

test("split profile: players get only the socket, host controls stay private, and a game cannot loop back", { skip, timeout: 120_000 }, async (t) => {
  const { players, project, send, action, until, inspect, ip, runner, compose } = await stack(t, "split", { isolated: true, split: true });
  const player = (path, headers = {}, user = "65532:2100") => requestAs(project, user, { socketPath: "/run/nexus-player/player.sock" }, path,
    { host: "play.nexus.test", ...headers });
  await until(async () => (await inspect(project)).State.Health.Status === "healthy", "both listeners must pass the health check", 90_000);

  // Host controls: published on loopback only, admin hostname only, never via public ingress.
  const nexus = await inspect(project);
  assert.deepEqual(Object.keys(nexus.NetworkSettings.Ports), ["3000/tcp"]);
  assert.deepEqual(nexus.NetworkSettings.Ports["3000/tcp"].map((entry) => entry.HostIp), ["127.0.0.1"]);
  for (const headers of [{ host: "127.0.0.1:3000" }, { host: "play.nexus.test" }, { "cf-connecting-ip": "203.0.113.9" }, { "tailscale-funnel-request": "?1" }]) {
    assert.equal((await send("/api/games", { headers })).status, 403, JSON.stringify(headers));
  }
  await action("start");
  const admin = JSON.parse((await send("/api/games")).body);
  assert.equal(admin.publicOrigin, playerOrigin, "host links and QR codes lead to the player address");
  assert.equal((await send("/games/probe/report")).status, 404, "game content never runs under the admin address");

  // Players: socket only, connector group only, no lifecycle controls.
  assert.equal((await player("/")).status, 503, "closed until the host opens it");
  await players("open");
  assert.equal((await player("/")).status, 200);
  assert.equal(JSON.parse((await player("/games/probe/report")).body).uid, 1001);
  assert.equal((await player("/", {}, "3000:3000")).error, "EACCES");
  assert.equal((await player("/", { host: "nexus.tailnet.test" })).status, 403);
  assert.equal((await player("/admin")).status, 404);
  const library = JSON.parse((await player("/api/games")).body);
  assert.equal(library.surface, "player");
  assert.equal(library.runtime.revision, undefined);
  const connector = await docker(["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--user", "65532:2100",
    "-v", `${project}_player-socket:/run/nexus-player:ro`, image, "node", "-e",
    'require("http").get({ socketPath: "/run/nexus-player/player.sock", path: "/healthz", headers: { host: "play.nexus.test" } }, (r) => { console.log(r.statusCode); r.resume(); })']);
  assert.equal(connector.stdout.trim(), "200", "a separate connector container can deliver players");

  // The game sees neither side, and cannot turn its socket into a way back in.
  const report = JSON.parse((await player(`/games/probe/report?tcp=${ip}:3000&tcp=127.0.0.1:3000`)).body);
  assert.ok(Object.values(report.dials).every((result) => result !== "CONNECTED"));
  assert.deepEqual(report.sensitivePaths, []);
  assert.equal(JSON.parse((await player("/games/probe/redirect")).body).replaced.endsWith(".sock"), true);
  const looped = await until(async () => {
    const response = await player("/games/probe/api/games", { "x-forwarded-host": "play.nexus.test" });
    return response.status === 200 ? undefined : response;
  }, "a redirected game socket was served");
  assert.deepEqual(looped, { status: 403, body: '{"error":"REQUEST_FORBIDDEN"}' });
  await action("stop");
  await action("start");
  assert.equal((await player("/games/probe/report")).status, 200, "the next launch is unaffected");

  // The updater's running-game check must work against the private address too.
  const update = await readFile(join(repo, "deploy/update-game.sh"), "utf8");
  const script = /docker exec "\$NEXUS_CONTAINER" node -e '([^']+)'/.exec(update)[1];
  assert.equal((await docker(["exec", project, "node", "-e", script])).stdout.trim(), "probe");

  // Three visitors hoard unread downloads and one floods; another keeps playing.
  const abuse = `const http = require("http"); const base = { socketPath: "/run/nexus-player/player.sock", headers: { host: "play.nexus.test" } };
    const seen = {}; const note = (s) => { seen[s] = (seen[s] ?? 0) + 1; };
    const agent = new http.Agent({ keepAlive: true, maxSockets: 50 });
    const hit = (path, agent, read, from) => new Promise((done) => http.get({ ...base, path, agent, headers: { ...base.headers, "cf-connecting-ip": from } }, (r) => { note(path + " " + r.statusCode); if (read) { r.resume(); r.on("end", done); } else done(); }).on("error", (e) => { note(path + " " + e.code); done(); }));
    (async () => {
      await Promise.all([["203.0.113.66", 450], ["203.0.113.67", 450], ["203.0.113.68", 200]].flatMap(([from, length]) =>
        Array.from({ length }, () => hit("/games/probe/large", false, false, from))));
      await Promise.all(Array.from({ length: 4000 }, () => hit("/healthz", agent, true, "203.0.113.66")));
      console.log(JSON.stringify(seen)); setTimeout(() => process.exit(), 6000);
    })();`;
  const runnerRestarts = (await inspect(runner)).RestartCount;
  // From a container of its own, so its memory is not counted as Nexus's.
  const attack = docker(["run", "--rm", "--network", "none", "--user", "65532:2100", "-v", `${project}_player-socket:/run/nexus-player:ro`, image, "node", "-e", abuse]);
  await new Promise((done) => setTimeout(done, 2_000));
  assert.equal((await player("/games/probe/report", { "cf-connecting-ip": "203.0.113.7" })).status, 200, "another visitor plays on during the attack");
  const seen = JSON.parse((await attack).stdout);
  assert.equal(seen["/games/probe/large 200"], 384 + 384 + 200, JSON.stringify(seen));
  assert.equal(seen["/games/probe/large 429"], 66 + 66, JSON.stringify(seen));
  assert.ok(seen["/healthz 429"] >= 4_000, "no slots are left while downloads are held");
  assert.equal((await inspect(project)).State.OOMKilled, false);
  assert.equal((await inspect(runner)).RestartCount, runnerRestarts, "unread downloads must not exhaust the game container");
  for (const [label, container] of [["Nexus", project], ["game", runner]]) {
    const { stdout } = await docker(["exec", container, "cat", "/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory.max"]);
    const [peak, limit] = stdout.trim().split("\n").map(Number);
    t.diagnostic(`${label} peak memory: ${Math.round(peak / 1e6)} of ${Math.round(limit / 1e6)} MB`);
    assert.ok(peak < limit * 0.8, `${label} came too close to its memory limit`);
  }

  // A clean restart replaces the player socket; combined mode is never a fallback.
  await compose("restart", "nexus");
  await until(async () => (await player("/healthz")).status === 200, "players were not served after a restart");
  await assert.rejects(docker(["run", "--rm", "--network", "none", "-e", `NEXUS_PLAYER_ORIGIN=${playerOrigin}`, image]), /NEXUS_PLAYER_SOCKET is required/);

  // The audit log outlives the container and is private to Nexus.
  await compose("up", "-d", "--no-build", "--force-recreate", "nexus");
  const log = (file) => docker(["exec", project, "cat", `/var/lib/nexus-audit/${file}`]);
  const records = await until(async () => (await log("admin-audit.jsonl")).stdout.trim().split("\n").map((line) => JSON.parse(line)), "no audit log");
  const starts = records.filter((record) => record.event === "admin.action-requested" && record.action === "start");
  assert.equal(starts.length, 2);
  assert.equal(starts[0].reportedUser, "host@example.test");
  for (const event of ["nexus.started", "game.status", "admin.action-finished", "nexus.stopped"]) assert.ok(records.some((record) => record.event === event), event);
  const security = (await log("security-events.jsonl")).stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(security.some((record) => record.event === "player.active-requests" && record.sources[0].source === "203.0.113.66"));
  await assert.rejects(docker(["exec", "--user", "65532:2100", project, "cat", "/var/lib/nexus-audit/admin-audit.jsonl"]), /Permission denied/);
  await assert.rejects(docker(["run", "--rm", "--network", "none", "-e", "NEXUS_AUDIT_DIR=/audit", image]), /EACCES/);

  assert.equal((await player("/")).status, 503, "a restart leaves the player site closed");
  const { HostConfig, Mounts } = await inspect(runner);
  assert.equal(HostConfig.NetworkMode, "none");
  assert.deepEqual(Mounts.map((mount) => mount.Destination).sort(), ["/games", "/run/nexus-runner"], "the player socket is not mounted beside games");
});

// Stands in for cloudflared: same user, mounts and network, but no Cloudflare account.
const connector = `require("net").createServer((client) => { const nexus = require("net").connect("/run/nexus-player/player.sock");
  for (const [from, to] of [[client, nexus], [nexus, client]]) { from.pipe(to); from.on("error", () => to.destroy()); from.on("close", () => to.destroy()); }
}).listen(8080);`;

test("tunnel kill switches cut live players off and leave the game and host controls running", { skip, timeout: 120_000 }, async (t) => {
  const { players, project, action, library, until, inspect, compose, runner } = await stack(t, "tunnel", { isolated: true, split: true });
  const tunnel = `${project}-connector`;
  const home = join(root, "tunnel");
  await mkdir(home);
  const override = join(root, "tunnel-override.yaml");
  await writeFile(override, `services:\n  cloudflared:\n    image: ${image}\n    container_name: ${tunnel}\n    entrypoint: ["node", "-e", ${JSON.stringify(connector)}]\n    command: !override []\n    ports: ["127.0.0.1:0:8080"]\n    healthcheck: !override { test: ["CMD", "true"], start_period: 5s, start_interval: 1s }\n`);
  const env = { ...process.env, NEXUS_PLAYER_VOLUME: `${project}_player-socket`, NEXUS_TUNNEL_HOME: home };
  const file = join(repo, "deploy/compose.tunnel.yaml");
  const connect = (...args) => docker(["compose", "-p", tunnel, "-f", file, "-f", override, ...args], { env });
  t.after(async () => {
    await connect("down", "--timeout", "5").catch(() => undefined);
    await compose("down", "-v", "--timeout", "5").catch(() => undefined); // the connector held the socket volume
  });

  const config = JSON.parse((await docker(["compose", "-f", file, "config", "--format", "json"], { env })).stdout).services.cloudflared;
  assert.equal(config.ports, undefined);
  assert.equal(config.environment, undefined, "the token is never an environment variable");
  assert.equal(config.container_name, "tabletop-nexus-tunnel", "the documented kill command depends on this name");
  assert.equal(config.restart, "unless-stopped");
  // Linux refuses a missing token file; Docker Desktop creates a folder for Windows paths, so check the setting.
  assert.equal(config.volumes.find((mount) => mount.target === "/run/secrets/tunnel-token").bind.create_host_path, false);
  await writeFile(join(home, "tunnel-token"), "not-a-real-token");
  await assert.rejects(docker(["compose", "-p", tunnel, "-f", file, "-f", override, "up", "-d"], { env: { ...env, NEXUS_PLAYER_VOLUME: `${project}-missing` } }), /external volume/);
  await connect("up", "-d", "--no-build", "--wait");

  const { NetworkSettings, HostConfig, Mounts } = await inspect(tunnel);
  assert.equal(HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(Mounts.map((mount) => [mount.Destination, mount.RW]).sort(), [["/run/nexus-player", false], ["/run/secrets/tunnel-token", false]]);
  let port = Number(NetworkSettings.Ports["8080/tcp"][0].HostPort);
  const visit = (path, { hold = false } = {}) => new Promise((done, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent: false, headers: { host: "play.nexus.test", "cf-connecting-ip": "203.0.113.7" } }, (response) => {
      if (!hold) response.resume();
      done({ status: response.statusCode, ended: new Promise((end) => { response.on("close", end); response.on("error", end); }), read: () => response.resume() });
    });
    req.on("error", reject);
    req.end();
  });
  const cutOff = async (session) => { session.read(); await session.ended; };

  // 1. The host page's switch.
  await action("start");
  assert.equal((await visit("/games/probe/report")).status, 503);
  await players("open");
  assert.equal((await visit("/games/probe/report")).status, 200);
  let session = await visit("/games/probe/large", { hold: true });
  await players("close");
  await cutOff(session);
  assert.equal((await visit("/games/probe/report")).status, 503);
  await players("open");

  // 2. Stopping the connector, with the real grace period and a player mid-download.
  session = await visit("/games/probe/large", { hold: true });
  const started = Date.now();
  await docker(["stop", tunnel]);
  await cutOff(session);
  assert.ok(Date.now() - started < 10_000, "the kill switch must not wait for players to finish");
  await assert.rejects(visit("/healthz"));
  assert.equal((await library()).games[0].status, "running", "host controls and the game are unaffected");
  assert.equal((await inspect(runner)).State.Running, true);

  // Updating Nexus must not bring the tunnel back.
  await compose("up", "-d", "--no-build", "--force-recreate", "nexus");
  await until(async () => (await inspect(project)).State.Health.Status === "healthy", "Nexus did not return", 30_000);
  assert.equal((await inspect(tunnel)).State.Running, false);

  // Reconnecting reaches the new Nexus, which is closed until the host opens it.
  await connect("up", "-d", "--no-build", "--wait");
  port = Number((await inspect(tunnel)).NetworkSettings.Ports["8080/tcp"][0].HostPort);
  await until(async () => (await visit("/healthz")).status === 200, "the connector did not reach the new Nexus");
  assert.equal((await visit("/")).status, 503);
});
});
