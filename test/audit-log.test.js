import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ADMIN_LOG, SECURITY_LOG, openAuditLog } from "../src/audit-log.js";
import { RuntimeDiagnostics } from "../src/runtime/diagnostics.js";
import { createNexusServer } from "../src/server.js";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";

const posix = process.platform !== "win32";
const adminOrigin = "https://nexus.tailnet.test";

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "nexus-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "audit");
}
const lines = async (path) => (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("records are appended across restarts, stay private, and survive a torn final line", async (t) => {
  const path = await directory(t);
  let log = await openAuditLog({ directory: path });
  await log.record("nexus.started", { profile: "split" });
  await log.close();
  await appendFile(join(path, ADMIN_LOG), '{"event":"torn');
  log = await openAuditLog({ directory: path });
  await Promise.all([1, 2, 3].map((value) => log.record("example", { value })));
  await log.close();
  const text = (await readFile(join(path, ADMIN_LOG), "utf8")).trim().split("\n");
  assert.equal(text.length, 5);
  assert.equal(JSON.parse(text[0]).event, "nexus.started");
  assert.deepEqual(text.slice(2).map((line) => JSON.parse(line).value), [1, 2, 3]);
  assert.match(JSON.parse(text[2]).time, /^\d{4}-\d\d-\d\dT.*Z$/);
  if (posix) {
    assert.equal((await stat(path)).mode & 0o777, 0o700);
    assert.equal((await stat(join(path, ADMIN_LOG))).mode & 0o777, 0o600);
  }
});

test("rotation is bounded, and refused traffic is summarised apart from host actions", async (t) => {
  const path = await directory(t);
  const log = await openAuditLog({ directory: path, maxBytes: 300, keep: 3, windowMs: 60_000 });
  await log.record("admin.action-requested", { action: "start" });
  for (let round = 0; round < 12; round += 1) {
    for (let index = 0; index < 1_000; index += 1) log.count("player.request-rate", `203.0.113.${index % 50}`);
    await log.flush();
  }
  await log.close();
  assert.deepEqual((await readdir(path)).sort(), [ADMIN_LOG, SECURITY_LOG, `${SECURITY_LOG}.1`, `${SECURITY_LOG}.2`].sort());
  const [event] = await lines(join(path, SECURITY_LOG));
  assert.equal(event.event, "player.request-rate");
  assert.equal(event.count, 1_000);
  assert.equal(event.sources.length, 10);
  assert.equal((await lines(join(path, ADMIN_LOG)))[0].action, "start", "a flood must not push out host actions");
});

test("an unusable audit location stops startup", async (t) => {
  await assert.rejects(openAuditLog({ directory: "relative" }), /absolute/);
  if (!posix) return;
  const path = await directory(t);
  await mkdir(path, { mode: 0o755 });
  await assert.rejects(openAuditLog({ directory: path }), /private/);
  await chmod(path, 0o700);
  await symlink("/etc/passwd", join(path, ADMIN_LOG));
  await assert.rejects(openAuditLog({ directory: path }), (error) => error.code === "ELOOP");
});

test("each game status change is reported once, without game output", () => {
  const seen = [];
  const sink = new RuntimeDiagnostics({ onStatus: (state) => seen.push(state) }).begin("probe");
  sink.update({ status: "running" });
  sink.update({ status: "running" });
  sink.update({ status: "failed", failureReason: "runtime-exit", error: "secret detail" });
  assert.deepEqual(seen.map(({ launchId, ...rest }) => { assert.ok(launchId); return rest; }), [
    { gameId: "probe", status: "running" }, { gameId: "probe", status: "failed", failureReason: "runtime-exit" },
  ]);
});

test("host actions are recorded with who asked; Start needs the record, Stop does not", async (t) => {
  const path = await directory(t);
  const audit = await openAuditLog({ directory: path });
  t.after(() => audit.close());
  const configPath = join(path, "..", "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const calls = [];
  const supervisor = {
    getActiveRuntime: () => null, acquireActiveRuntime: () => null, getState: () => ({ status: "stopped" }),
    async start() { calls.push("start"); }, async stop() { calls.push("stop"); },
  };
  const serve = async (log) => {
    const server = createNexusServer(configPath, { supervisor, surface: "admin", origin: adminOrigin, audit: log });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
    return (operation, headers = {}, game = "runtime-fixture") => new Promise((done, reject) => {
      request({ host: "127.0.0.1", port: server.address().port, method: "POST", agent: false, path: `/api/games/${game}/${operation}`,
        headers: { host: "nexus.tailnet.test", origin: adminOrigin, "x-nexus-action": "1", cookie: "private=1",
          "tailscale-user-login": "host@example.test", "x-forwarded-for": "100.64.0.7", ...headers } }, (response) => {
        let body = "";
        response.on("data", (chunk) => { body += chunk; });
        response.on("end", () => done({ status: response.statusCode, body: JSON.parse(body) }));
      }).on("error", reject).end();
    });
  };
  const send = await serve(audit);
  assert.equal((await send("start")).status, 200);
  assert.equal((await send("stop", { "x-forwarded-for": "not an address" })).status, 200);
  assert.equal((await send("start", {}, "missing")).status, 404);
  assert.equal((await send("start", { origin: "https://evil.example" })).status, 403);
  await audit.flush();
  await audit.record("end");
  const records = (await lines(join(path, ADMIN_LOG))).slice(0, -1);
  assert.deepEqual(records.map((record) => [record.event, record.action, record.outcome]), [
    ["admin.action-requested", "start", undefined], ["admin.action-finished", "start", "succeeded"],
    ["admin.action-requested", "stop", undefined], ["admin.action-finished", "stop", "succeeded"],
    ["admin.action-requested", "start", undefined], ["admin.action-finished", "start", "GAME_NOT_FOUND"],
  ]);
  assert.equal(records[0].requestId, records[1].requestId);
  assert.equal(records[0].reportedUser, "host@example.test");
  assert.equal(records[0].address, "100.64.0.7");
  assert.equal(records[2].address, "127.0.0.1");
  assert.doesNotMatch(JSON.stringify(records), /private=1/);
  assert.deepEqual((await lines(join(path, SECURITY_LOG))).map(({ event, count }) => [event, count]), [["admin.forbidden-action", 1]]);

  calls.length = 0;
  const broken = await serve({ count() {}, record: async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); } });
  assert.deepEqual(await broken("start"), { status: 503, body: { error: "AUDIT_UNAVAILABLE" } });
  assert.deepEqual(calls, []);
  assert.equal((await broken("stop")).status, 200);
  assert.deepEqual(calls, ["stop"]);
});
