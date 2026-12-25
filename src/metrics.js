// How fast games answer, how much they send and what strangers ask for: one summary
// line a minute. Never a visitor's address, a query string or an identifier in a path.
// Metrics are optional: they never delay, change or fail a request.
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { JsonLines } from "./audit-log.js";

export const METRICS_LOG = "metrics.jsonl";
/** Upper bounds of the answer-time buckets, in milliseconds; the last bucket has none. */
export const TIME_BUCKETS = Object.freeze([10, 25, 50, 100, 250, 500, 1_000, 2_500]);
const SHORT_LIVE_MS = 10_000; // a live connection this short usually means trouble
const MAX_PATHS = 500;
const TOP_PATHS = 15;
const MAX_PROBES = 20;
const COMPRESSIBLE = /^\s*(?:text\/(?!event-stream)|application\/(?:javascript|json|manifest\+json|xml|wasm)|image\/svg\+xml)/i;

/** A path fit to keep: no query, and anything that may be a room, seat or name becomes ":id". */
export function describePath(target) {
  const segments = target.split("?", 1)[0].split("/").slice(1);
  return `/${segments.map((segment, index) => {
    if (segment === "" || /^[a-z][a-z-]{0,30}$/.test(segment)) return segment;
    const isFile = index === segments.length - 1 && /^[\w.-]{1,80}\.[a-z][a-z0-9]{1,5}$/i.test(segment);
    return isFile || /^v?\d{1,3}$/.test(segment) ? segment : ":id";
  }).join("/")}`.slice(0, 160);
}

const describeProbe = (target) => target.split("?", 1)[0].replace(/[^\x21-\x7e]/g, "?").slice(0, 80);

// A browser keeps such a file, or at least asks whether it changed, instead of loading it again.
const isReusable = (headers) => /max-age=[1-9]|immutable/i.test(headers["cache-control"] ?? "")
  || (!/no-store/i.test(headers["cache-control"] ?? "") && (headers.etag ?? headers["last-modified"]) !== undefined);

const emptyWindow = () => ({ requests: 0, failed: 0, visitors: new Set(), games: new Map(), paths: new Map(),
  live: { peak: 0, opened: 0, short: 0 }, probes: 0, probePaths: new Map() });

export function createMetrics({ write, windowMs = 60_000, idleWindows = 60, now = () => performance.now(), logger = console }) {
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let window = emptyWindow();
  let live = 0;
  let cpu = process.cpuUsage();
  let since = now();
  let quiet = idleWindows; // the first window is always written
  let failing = false;

  function gameStats(gameId) {
    let stats = window.games.get(gameId);
    if (stats === undefined) {
      stats = { n: 0, failed: 0, ms: Array(TIME_BUCKETS.length + 1).fill(0), max: 0, bytes: 0, plain: 0, reload: 0 };
      window.games.set(gameId, stats);
    }
    return stats;
  }

  /** Counts a visitor's request to any page. The source is only used to count different visitors. */
  function request(response, source) {
    window.requests += 1;
    if (source !== undefined && window.visitors.size < 10_000) window.visitors.add(source);
    response.once("close", () => { if (response.statusCode === 500 || response.statusCode === 502) window.failed += 1; });
  }

  /** Follows one request to a game. Call the result when the game begins its answer. */
  function gameRequest(gameId, target) {
    const startedAt = now();
    return (status, headers, body) => {
      const ms = Math.round(now() - startedAt);
      const stats = gameStats(gameId);
      stats.n += 1;
      if (status >= 500) stats.failed += 1;
      const bucket = TIME_BUCKETS.findIndex((limit) => ms <= limit);
      stats.ms[bucket === -1 ? TIME_BUCKETS.length : bucket] += 1;
      stats.max = Math.max(stats.max, ms);
      // What a wrong address is called was chosen by whoever asked for it.
      const name = `${gameId}:${status === 404 ? "(not found)" : describePath(target)}`;
      const known = window.paths.get(name);
      const path = known ?? { p: name, n: 0, ms: 0, max: 0, bytes: 0 };
      if (known === undefined && window.paths.size < MAX_PATHS) window.paths.set(name, path);
      path.n += 1;
      path.ms += ms;
      path.max = Math.max(path.max, ms);
      const plain = headers["content-encoding"] === undefined && COMPRESSIBLE.test(headers["content-type"] ?? "");
      const reload = status === 200 && /\.\w+$/.test(name) && !isReusable(headers);
      body.on("data", (chunk) => {
        stats.bytes += chunk.length;
        path.bytes += chunk.length;
        if (plain) stats.plain += chunk.length;
        if (reload) stats.reload += chunk.length;
      });
    };
  }

  /** Follows a live connection (WebSocket or event stream) until `connection` closes. */
  function openLive(connection) {
    const startedAt = now();
    live += 1;
    window.live.opened += 1;
    window.live.peak = Math.max(window.live.peak, live);
    connection.once("close", () => {
      live -= 1;
      if (now() - startedAt < SHORT_LIVE_MS) window.live.short += 1;
    });
  }

  /** A request for something Nexus never had, such as another product's login page. */
  function probe(target) {
    window.probes += 1;
    const path = describeProbe(target);
    if (window.probePaths.has(path) || window.probePaths.size < MAX_PROBES) {
      window.probePaths.set(path, (window.probePaths.get(path) ?? 0) + 1);
    }
  }

  async function flush() {
    const done = window;
    const seconds = Math.max(0.001, (now() - since) / 1_000);
    const used = process.cpuUsage(cpu);
    window = emptyWindow();
    window.live.peak = live;
    cpu = process.cpuUsage();
    since = now();
    const lagMs = lag.count === 0 ? 0 : Math.round(lag.percentile(99) / 1e6);
    lag.reset();
    quiet += 1;
    if (done.requests === 0 && done.live.peak === 0 && done.probes === 0 && quiet < idleWindows) return;
    quiet = 0;
    const paths = [...done.paths.values()];
    const top = (key) => [...paths].sort((a, b) => b[key] - a[key]).slice(0, TOP_PATHS);
    try {
      await write({
        time: new Date().toISOString(), seconds: Math.round(seconds),
        requests: done.requests, failed: done.failed, visitors: done.visitors.size, live: done.live,
        games: Object.fromEntries(done.games), paths: [...new Set([...top("bytes"), ...top("max")])],
        probes: { n: done.probes, paths: Object.fromEntries(done.probePaths) },
        nexus: { cpu: Math.round((used.user + used.system) / seconds / 100) / 100,
          rssMb: Math.round(process.memoryUsage.rss() / 1_048_576), lagMs },
      });
      failing = false;
    } catch (error) {
      if (!failing) logger.error(`Metrics could not be recorded (${error.code ?? error.message}).`);
      failing = true;
    }
  }

  const timer = setInterval(() => { void flush(); }, windowMs);
  timer.unref();
  return Object.freeze({
    request, gameRequest, openLive, probe, flush,
    async close() { clearInterval(timer); await flush(); lag.disable(); },
  });
}

/** Metrics beside the audit log, whose directory has already been checked. At most 50 MB. */
export async function openMetrics({ directory, maxBytes = 10 * 1024 * 1024, keep = 5, ...options }) {
  const file = new JsonLines(join(directory, METRICS_LOG), { maxBytes, keep });
  await file.open();
  const metrics = createMetrics({ write: (record) => file.append(record), ...options });
  return Object.freeze({ ...metrics, async close() { await metrics.close(); await file.close(); } });
}
