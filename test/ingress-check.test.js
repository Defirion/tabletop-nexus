import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeIngressCheck, createIngressCheckServer, ingressHost, probeIngressCheck,
  startIngressCheck } from "../src/ingress-check.js";

const origin = "https://play.nexus.test";
function send(target, path, { method = "GET", headers = {} } = {}) {
  return new Promise((done, reject) => {
    const req = request({ ...target, path, method, agent: false,
      headers: Object.entries({ host: "play.nexus.test", ...(method === "POST" ? { "content-length": "0" } : {}), ...headers }).flatMap(([key, value]) =>
        (Array.isArray(value) ? value : [value]).flatMap((item) => [key, item])) }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("upgrade", (_res, socket) => { socket.destroy(); reject(new Error("Unexpected upgrade")); });
    req.on("error", reject);
    req.setTimeout(5_000, () => req.destroy(new Error("request timed out")));
    req.end();
  });
}

test("ingress connection check serves only its static page and health, never games or host controls", async (t) => {
  const server = createIngressCheckServer(origin);
  t.after(() => closeIngressCheck(server));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const target = { host: "127.0.0.1", port: server.address().port };
  const page = await send(target, "/");
  assert.equal(page.status, 200);
  assert.match(page.body, /Gameplay is not enabled/);
  assert.match(page.headers["content-security-policy"], /default-src 'none'/);
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.equal(page.headers["cache-control"], "no-store");
  const head = await send(target, "/", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers["content-length"], page.headers["content-length"]);
  assert.deepEqual(JSON.parse((await send(target, "/healthz")).body), {
    ok: true, mode: "ingress-check", gameplayEnabled: false,
  });
  for (const path of ["/api/games", "/admin", "/api/admin", "/games/runtime-fixture/",
    "/games/runtime-fixture/__NEXUS/status", "/../", "/?x=1", "http://play.nexus.test/", "//play.nexus.test/"]) {
    assert.equal((await send(target, path)).status, 404, path);
  }
  assert.equal((await send(target, "/api/games/runtime-fixture/start", { method: "POST",
    headers: { "x-nexus-action": "1", origin } })).status, 404);
  assert.equal((await send(target, "/", { headers: { host: "attacker.test", "x-forwarded-host": "play.nexus.test" } })).status, 403);
  assert.equal((await send(target, "/", { headers: { host: ["play.nexus.test", "attacker.test"] } })).status, 403);
  assert.equal((await send(target, "/", { headers: { connection: "Upgrade", upgrade: "websocket" } })).status, 404);
});

test("ingress setup rejects missing, noncanonical and non-HTTPS public origins", () => {
  assert.equal(ingressHost(origin), "play.nexus.test");
  for (const value of [undefined, "", "http://play.nexus.test", "https://play.nexus.test/",
    "https://user@play.nexus.test", "https://play.nexus.test/a", "https://play.nexus.test?x=1"]) {
    assert.throws(() => ingressHost(value), /canonical HTTPS origin/);
  }
});

test("Linux player socket enforces ownership/mode, refuses existing paths and is removed on orderly stop", {
  skip: process.platform !== "linux",
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nexus-ingress-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, "player.sock");
  await chmod(directory, 0o755);
  await assert.rejects(startIngressCheck({ origin, socketPath }), /Socket directory/);
  await chmod(directory, 0o750);
  await writeFile(socketPath, "keep this file");
  await assert.rejects(startIngressCheck({ origin, socketPath }), /already exists/);
  assert.equal((await lstat(socketPath)).isFile(), true);
  await rm(socketPath);
  await symlink(join(directory, "missing"), socketPath);
  await assert.rejects(startIngressCheck({ origin, socketPath }), /already exists/);
  await rm(socketPath);
  const server = await startIngressCheck({ origin, socketPath });
  t.after(async () => { if (server.listening) await closeIngressCheck(server); });
  assert.equal(server.address(), socketPath, "production start must bind a socket, never TCP");
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o660);
  await probeIngressCheck({ origin, socketPath });
  await assert.rejects(startIngressCheck({ origin, socketPath }), /already exists/);
  assert.equal((await send({ socketPath }, "/")).status, 200, "existing listener remains intact");
  await closeIngressCheck(server);
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
  const restarted = await startIngressCheck({ origin, socketPath });
  await closeIngressCheck(restarted);
});

test("Linux player socket replaces only a stale socket left by a killed listener", {
  skip: process.platform !== "linux",
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nexus-ingress-stale-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o750);
  const socketPath = join(directory, "player.sock");
  // A real listener process killed without cleanup, as after an OOM kill or power loss.
  const child = spawn(process.execPath, ["-e",
    `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("ready"))`]);
  await once(child.stdout, "data");
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal((await lstat(socketPath)).isSocket(), true, "killed listener must leave its socket behind");
  const server = await startIngressCheck({ origin, socketPath });
  t.after(async () => { if (server.listening) await closeIngressCheck(server); });
  await probeIngressCheck({ origin, socketPath });
  await assert.rejects(startIngressCheck({ origin, socketPath }), /already exists/);
  assert.equal((await send({ socketPath }, "/healthz")).status, 200, "live replacement listener remains intact");
});

test("Linux player socket refuses symlinked parent directories", { skip: process.platform !== "linux" }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nexus-ingress-link-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const alias = join(directory, "alias");
  await symlink(directory, alias);
  await assert.rejects(startIngressCheck({ origin, socketPath: join(alias, "player.sock") }), /Socket directory/);
});
