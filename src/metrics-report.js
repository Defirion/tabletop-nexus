// Answers three questions from the logs, in plain words: do the games run smoothly,
// is anyone poking at the site, and what is wasteful. Only reads.
//   docker exec tabletop-nexus node src/metrics-report.js [days]
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ADMIN_LOG, SECURITY_LOG } from "./audit-log.js";
import { METRICS_LOG, TIME_BUCKETS } from "./metrics.js";

const KEPT_FILES = 5;
const SLOW_MS = 500;
// Refusals a friend can also cause, by a slow phone or many people behind one address.
const FRIENDLY = new Map([
  ["player.request-rate", "too many requests at once"],
  ["player.active-requests", "too many requests open at once"],
  ["player.stream-count", "too many live connections"],
  ["player.unread-connection", "live connection not keeping up (weak signal or a sleeping phone)"],
  ["player.connection-count", "too many connections in total"],
  ["player.websocket-message-rate", "a game page sent messages too fast"],
  ["player.websocket-message-size", "a game page sent a message that was too large"],
  ["player.body-size", "an upload that was too large"],
]);
const HOSTILE = new Map([
  ["player.unknown-path", "asked for pages Nexus never had"],
  ["player.invalid-route", "asked for games that do not exist, or malformed game addresses"],
  ["player.reserved-route", "tried the private management address of a game"],
  ["player.forbidden-request", "used a wrong site name"],
  ["player.forbidden-upgrade", "tried to open a live connection from another site"],
  ["player.cross-site-request", "another website tried to act through a visitor"],
  ["player.malformed-request", "sent something that is not a proper web request"],
  ["player.websocket-protocol", "sent broken live-connection data"],
  ["admin.forbidden-request", "reached for the host page in a way that is not allowed"],
  ["admin.forbidden-action", "tried to start, stop, open or close something without permission"],
]);

async function readLog(directory, name, from) {
  const records = [];
  for (let index = KEPT_FILES - 1; index >= 0; index -= 1) {
    const text = await readFile(join(directory, index === 0 ? name : `${name}.${index}`), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    for (const line of text.split("\n")) {
      if (line === "") continue;
      try {
        const record = JSON.parse(line);
        if (Date.parse(record.time) >= from) records.push(record);
      } catch { /* a line cut off by a crash */ }
    }
  }
  return records;
}

const size = (bytes) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} KB`);
const percent = (part, whole) => (whole === 0 ? 0 : Math.round((part / whole) * 100));
const sum = (list, pick) => list.reduce((total, entry) => total + pick(entry), 0);
const most = (list, pick) => list.reduce((highest, entry) => Math.max(highest, pick(entry)), 0);

/** The time within which `share` of the answers came, as far as the buckets can tell. */
function within(buckets, max, share) {
  const total = sum(buckets, (count) => count);
  let seen = 0;
  for (const [index, count] of buckets.entries()) {
    seen += count;
    if (seen >= total * share) return Math.min(TIME_BUCKETS[index] ?? max, max);
  }
  return max;
}

function mergeGames(records) {
  const games = new Map();
  for (const record of records) for (const [id, part] of Object.entries(record.games)) {
    const game = games.get(id) ?? { id, n: 0, failed: 0, ms: part.ms.map(() => 0), max: 0, bytes: 0, plain: 0, reload: 0 };
    for (const key of ["n", "failed", "bytes", "plain", "reload"]) game[key] += part[key];
    game.ms = game.ms.map((count, index) => count + part.ms[index]);
    game.max = Math.max(game.max, part.max);
    games.set(id, game);
  }
  return [...games.values()].sort((a, b) => b.n - a.n);
}

function mergePaths(records) {
  const paths = new Map();
  for (const { paths: parts } of records) for (const part of parts) {
    const path = paths.get(part.p) ?? { p: part.p, n: 0, ms: 0, max: 0, bytes: 0 };
    for (const key of ["n", "ms", "bytes"]) path[key] += part[key];
    path.max = Math.max(path.max, part.max);
    paths.set(part.p, path);
  }
  return [...paths.values()];
}

function mergeEvents(records) {
  const events = new Map();
  for (const { event, count, sources } of records) {
    const entry = events.get(event) ?? { count: 0, sources: new Map() };
    entry.count += count;
    for (const { source, count: seen } of sources) entry.sources.set(source, (entry.sources.get(source) ?? 0) + seen);
    events.set(event, entry);
  }
  return events;
}

export function describeReport({ metrics, security, admin, days }) {
  const lines = [];
  const say = (line = "") => lines.push(line);
  const games = mergeGames(metrics);
  const events = mergeEvents(security);
  const busy = metrics.filter((record) => record.requests > 0 || record.live.peak > 0);
  say(`Nexus, last ${days} day${days === 1 ? "" : "s"}: ${busy.length} minutes with visitors, at most ${most(busy, (record) => record.visitors)} at the same time.`);

  say("\n1. DO THE GAMES RUN SMOOTHLY?");
  if (games.length === 0) say("   No game was played in this time.");
  for (const game of games) {
    const usual = within(game.ms, game.max, 0.95);
    const slow = sum(game.ms.slice(TIME_BUCKETS.indexOf(SLOW_MS) + 1), (count) => count);
    const verdict = game.failed / game.n > 0.01 || usual > SLOW_MS ? "PROBLEM" : usual > 100 || game.failed > 0 || slow / game.n > 0.01 ? "look at it" : "good";
    say(`   ${game.id}: ${verdict}. ${game.n} answers, 95% within ${usual} ms, slowest ${game.max} ms, ${slow} over half a second, ${game.failed} failed.`);
  }
  const opened = sum(busy, (record) => record.live.opened);
  const short = sum(busy, (record) => record.live.short);
  if (opened > 0) say(`   Live connections: ${opened} opened, ${short} lasted under 10 seconds${short / opened > 0.3 ? " (many: look for dropouts or quick reloads)" : ""}.`);
  const crashes = admin.filter((record) => record.event === "game.status" && record.status === "failed");
  if (crashes.length > 0) say(`   GAME FAILURES: ${crashes.map((record) => `${record.gameId} ${record.time.slice(0, 16)} (${record.failureReason ?? "unknown"})`).join(", ")}`);
  const failed = sum(busy, (record) => record.failed);
  if (failed > 0) say(`   ${failed} requests ended in an error of Nexus or the game.`);
  for (const [event, words] of FRIENDLY) {
    if (events.has(event)) say(`   Refused ${events.get(event).count} times: ${words}.`);
  }

  say("\n2. IS ANYONE POKING AT THE SITE?");
  const hostile = [...HOSTILE].filter(([event]) => events.has(event));
  if (hostile.length === 0) say("   Nothing seen.");
  else say(`   ${sum(hostile, ([event]) => events.get(event).count)} odd requests. All of them were turned away.`);
  for (const [event, words] of hostile) {
    const { count, sources } = events.get(event);
    const top = [...sources].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([source, seen]) => `${source} (${seen})`);
    say(`   ${count} times ${words}. From at least ${sources.size} address${sources.size === 1 ? "" : "es"}, mostly ${top.join(", ")}.`);
  }
  const probed = new Map();
  for (const { probes } of metrics) for (const [path, count] of Object.entries(probes.paths)) probed.set(path, (probed.get(path) ?? 0) + count);
  if (probed.size > 0) say(`   Asked for most: ${[...probed].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([path, count]) => `${path} (${count})`).join(", ")}`);

  say("\n3. WHAT IS WASTEFUL?");
  const before = lines.length;
  for (const game of games) {
    if (game.plain > 1e6 && game.plain / game.bytes > 0.1) say(`   ${game.id}: ${size(game.plain)} of text sent without compression (${percent(game.plain, game.bytes)}% of its traffic).`);
    if (game.reload > 1e6 && game.reload / game.bytes > 0.1) say(`   ${game.id}: ${size(game.reload)} of files that browsers may not keep, so they load again on every visit.`);
  }
  const paths = mergePaths(metrics);
  const heavy = paths.filter((path) => path.bytes / path.n > 1e6).sort((a, b) => b.bytes - a.bytes).slice(0, 5);
  for (const path of heavy) say(`   Big file: ${path.p}, ${size(path.bytes / path.n)} each, sent ${path.n} times.`);
  const slow = paths.filter((path) => path.max > SLOW_MS).sort((a, b) => b.max - a.max).slice(0, 5);
  for (const path of slow) say(`   Slow: ${path.p}, ${Math.round(path.ms / path.n)} ms on average, ${path.max} ms at worst.`);
  const cpu = most(metrics, (record) => record.nexus.cpu);
  const lag = most(metrics, (record) => record.nexus.lagMs);
  if (cpu > 50 || lag > 200) say(`   Nexus itself was busy: ${cpu}% of one processor, held up for ${lag} ms at worst.`);
  if (lines.length === before) say("   Nothing stands out.");
  say(`   For scale: ${size(sum(games, (game) => game.bytes))} sent by games; Nexus used at most ${most(metrics, (record) => record.nexus.rssMb)} MB of memory and ${cpu}% of one processor.`);
  return lines.join("\n");
}

export async function readReport(directory, days, now = Date.now()) {
  const from = now - days * 86_400_000;
  const [metrics, security, admin] = await Promise.all([METRICS_LOG, SECURITY_LOG, ADMIN_LOG].map((name) => readLog(directory, name, from)));
  return describeReport({ metrics, security, admin, days });
}

async function main() {
  const directory = process.env.NEXUS_AUDIT_DIR;
  const days = Number(process.argv[2] ?? "7");
  if (directory === undefined) throw new Error("NEXUS_AUDIT_DIR is not set, so Nexus keeps no metrics here.");
  if (!(days > 0)) throw new Error("Usage: metrics-report.js [days]");
  console.log(await readReport(directory, days));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
