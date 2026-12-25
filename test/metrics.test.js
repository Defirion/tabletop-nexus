import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { openAuditLog, SECURITY_LOG } from "../src/audit-log.js";
import { createMetrics, describePath, METRICS_LOG, openMetrics } from "../src/metrics.js";
import { readReport } from "../src/metrics-report.js";
import { createPlayerAccess } from "../src/player-access.js";
import { createNexusServer } from "../src/server.js";

const origin = "https://play.nexus.test";
const SEAT = "secretSeatToken_123";

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "nexus-metrics-"));
  const audit = await openAuditLog({ directory });
  const metrics = await openMetrics({ directory });
  const big = "x".repeat(1_500_000);
  const game = createServer((incoming, response) => {
    if (incoming.url.startsWith("/events")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: hi\n\n");
    } else if (incoming.url === "/broken") response.writeHead(500).end();
    else response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(big);
  });
  await new Promise((done) => game.listen(0, "127.0.0.1", done));
  const configPath = join(directory, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const supervisor = {
    getActiveRuntime: () => ({ gameId: "runtime-fixture", status: "running" }), getState: () => ({ status: "running" }),
    acquireActiveRuntime: () => ({ host: "127.0.0.1", port: game.address().port, release() {} }),
  };
  const playerAccess = createPlayerAccess();
  playerAccess.open();
  const server = createNexusServer(configPath, { supervisor, surface: "player", origin, audit, metrics, playerAccess });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    for (const entry of [server, game]) { entry.closeAllConnections(); await new Promise((done) => entry.close(done)); }
    await metrics.close();
    await audit.close();
    await rm(directory, { recursive: true, force: true });
  });
  const send = (path, { method = "GET", source = "203.0.113.7", hangUp = false } = {}) => new Promise((done, reject) => {
    const outgoing = request({ host: "127.0.0.1", port: server.address().port, method, path, agent: false,
      headers: { host: "play.nexus.test", "cf-connecting-ip": source } }, (response) => {
      response.on("data", () => { if (hangUp) { outgoing.destroy(); done(response.statusCode); } });
      response.on("end", () => done(response.statusCode));
      response.on("error", () => undefined);
    });
    outgoing.on("error", (error) => { if (!hangUp) reject(error); });
    outgoing.end();
  });
  return { directory, audit, metrics, playerAccess, send };
}

test("a played game, a scanner and waste end up in the log and the report, without private data", async (t) => {
  const { directory, audit, metrics, playerAccess, send } = await setup(t);
  assert.equal(await send(`/games/runtime-fixture/app.js?sessionToken=${SEAT}`), 200);
  assert.equal(await send("/games/runtime-fixture/broken", { source: "203.0.113.8" }), 500);
  assert.equal(await send(`/games/runtime-fixture/events?sessionToken=${SEAT}`, { hangUp: true }), 200);
  for (const path of ["/", "/healthz", "/robots.txt", "/api/games", "/?room=ABCD"]) await send(path);
  assert.equal(await send("/wp-login.php?user=admin", { source: "198.51.100.9" }), 404);
  assert.equal(await send("/", { method: "POST", source: "198.51.100.9" }), 404);
  playerAccess.close();
  assert.equal(await send("/.env", { source: "198.51.100.9" }), 503, "scanners are noticed while the site is closed too");
  await new Promise((done) => setTimeout(done, 50)); // the dropped stream's close
  await metrics.flush();
  await audit.flush();

  const text = await readFile(join(directory, METRICS_LOG), "utf8");
  const [record] = text.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(record.requests, 10, "everything but the health check");
  assert.equal(record.visitors, 3);
  assert.equal(record.failed, 1);
  assert.deepEqual(record.live, { peak: 1, opened: 1, short: 1 });
  const game = record.games["runtime-fixture"];
  assert.deepEqual([game.n, game.failed, game.bytes, game.plain, game.reload], [2, 1, 1_500_000, 1_500_000, 1_500_000]);
  assert.equal(game.ms.reduce((total, count) => total + count), 2);
  assert.deepEqual(record.probes, { n: 3, paths: { "/wp-login.php": 1, "/": 1, "/.env": 1 } });
  assert.doesNotMatch(text, /secretSeat|sessionToken|user=admin|203\.0\.113|198\.51\.100/);

  const security = JSON.parse((await readFile(join(directory, SECURITY_LOG), "utf8")).trim());
  assert.deepEqual([security.event, security.count, security.sources], ["player.unknown-path", 3, [{ source: "198.51.100.9", count: 3 }]]);

  const report = await readReport(directory, 1);
  assert.match(report, /runtime-fixture: PROBLEM\. 2 answers.*1 failed/);
  assert.match(report, /3 odd requests/);
  assert.match(report, /mostly 198\.51\.100\.9 \(3\)/);
  assert.match(report, /\/wp-login\.php \(1\)/);
  assert.match(report, /1\.5 MB of text sent without compression/);
  assert.match(report, /Big file: runtime-fixture:\/app\.js/);
  assert.match(await readReport(directory, 1, Date.now() + 3 * 86_400_000), /No game was played[\s\S]*Nothing seen[\s\S]*Nothing stands out/);
});

test("paths lose whatever may identify a room, seat or person", () => {
  assert.equal(describePath("/api/rooms/SVVQQ/events?sessionToken=x"), "/api/rooms/:id/events");
  assert.equal(describePath("/assets/index-B7x_2.js"), "/assets/index-B7x_2.js");
  assert.equal(describePath("/players/Anna%20B/hand"), "/players/:id/hand");
  assert.equal(describePath("/"), "/");
});

test("quiet minutes are not written, and a full disk is reported once and harms nothing", async () => {
  const written = [];
  const errors = [];
  let full = false;
  const metrics = createMetrics({ windowMs: 1e6, idleWindows: 3, logger: { error: (line) => errors.push(line) },
    write: async (record) => { if (full) throw Object.assign(new Error("full"), { code: "ENOSPC" }); written.push(record); } });
  for (let round = 0; round < 7; round += 1) await metrics.flush();
  assert.equal(written.length, 3, "the first, then one in three");
  full = true;
  for (let round = 0; round < 2; round += 1) {
    metrics.request(Object.assign(new EventEmitter(), { statusCode: 200 }), "a");
    await metrics.flush();
  }
  assert.deepEqual(errors, ["Metrics could not be recorded (ENOSPC)."]);
  await metrics.close();
});
