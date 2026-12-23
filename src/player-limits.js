// Limits for the public player surface. They bound what one visitor, or all
// visitors together, can hold or demand; they do not identify anyone.
import { isIP, isIPv4 } from "node:net";
import { Transform } from "node:stream";

/**
 * Sized for a whole table behind ONE home address: a current game loads about 240
 * files, so eight phones opening it together need roughly 2,000 requests at once.
 */
export const PLAYER_LIMITS = Object.freeze({
  requestBurst: 3_000,
  requestsPerSecond: 50,
  invalidRequestCost: 20, // probing for routes drains the allowance 20 times faster
  upgradeCost: 10,
  activeRequestsPerSource: 384,
  activeRequests: 1_024,
  streamsPerSource: 32, // WebSockets and event streams together
  streams: 128,
  bodyBytes: 256 * 1024,
  messageBytes: 64 * 1024,
  messageBurst: 240,
  messagesPerSecond: 60,
  // Cloudflare itself gives up after about 100 seconds of silence.
  idleMs: 150_000,
  stalledDownloadMs: 30_000, // a started response its visitor has stopped reading
  trackedSources: 4_096,
});

/** HTTP server settings. Keep-alive must outlast cloudflared's 90 s idle pool. */
export const PLAYER_SERVER_OPTIONS = Object.freeze({
  maxHeaderSize: 16 * 1024,
  headersTimeout: 10_000,
  requestTimeout: 30_000,
  keepAliveTimeout: 120_000,
  connectionsCheckingInterval: 5_000,
});
export const PLAYER_MAX_CONNECTIONS = 2_048;

/**
 * Visitor address set by Cloudflare. Trustworthy only because the player socket
 * admits nothing but the tunnel connector. One IPv6 customer can hold up to a /48,
 * so that is one source: counted by /64, a single home line could take every live
 * connection. Anything unclear shares a single allowance.
 */
export function clientSource(headers) {
  const value = headers["cf-connecting-ip"];
  if (typeof value !== "string" || isIP(value) === 0) return "unattributed";
  if (isIPv4(value)) return value;
  const canonical = new URL(`http://[${value.split("%")[0]}]`).hostname.slice(1, -1);
  const [head, tail] = canonical.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") {
    const [high, low] = [parseInt(groups[6], 16), parseInt(groups[7], 16)];
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `${groups.slice(0, 3).join(":")}::/48`;
}

function createBucket(capacity, perSecond, now) {
  let tokens = capacity;
  let updated = now();
  const refill = () => {
    const time = now();
    tokens = Math.min(capacity, tokens + (Math.max(0, time - updated) * perSecond) / 1_000);
    updated = time;
  };
  return {
    take(cost) { refill(); if (tokens < cost) return false; tokens -= cost; return true; },
    drain(cost) { refill(); tokens = Math.max(0, tokens - cost); },
    full() { refill(); return tokens >= capacity; },
  };
}

export function createPlayerLimits({ limits: overrides = {}, now = Date.now, report = () => undefined } = {}) {
  const limits = Object.freeze({ ...PLAYER_LIMITS, ...overrides });
  const sources = new Map();
  let activeRequests = 0;
  let streams = 0;
  let sweptAt = -Infinity;
  const create = () => ({ bucket: createBucket(limits.requestBurst, limits.requestsPerSecond, now), requests: 0, streams: 0 });
  const overflow = create();

  function stateFor(source) {
    const known = sources.get(source);
    if (known !== undefined) return known;
    if (sources.size >= limits.trackedSources) {
      // Forget visitors who are idle and fully refilled, at most once a second.
      if (now() - sweptAt >= 1_000) {
        sweptAt = now();
        for (const [key, state] of sources) {
          if (state.requests === 0 && state.streams === 0 && state.bucket.full()) sources.delete(key);
        }
      }
      if (sources.size >= limits.trackedSources) return overflow;
    }
    const state = create();
    sources.set(source, state);
    return state;
  }

  const once = (release) => { let done = false; return () => { if (!done) { done = true; release(); } }; };

  /** Admits one request or upgrade, or returns null when it must be refused. */
  function admit(request, { upgrade = false } = {}) {
    const source = clientSource(request.headers);
    const state = stateFor(source);
    const refuse = (event) => { report(event, source); return null; };
    if (!state.bucket.take(upgrade ? limits.upgradeCost : 1)) return refuse("player.request-rate");
    if (activeRequests >= limits.activeRequests || state.requests >= limits.activeRequestsPerSource) {
      return refuse("player.active-requests");
    }
    activeRequests += 1;
    state.requests += 1;
    return Object.freeze({
      source,
      limits,
      release: once(() => { activeRequests -= 1; state.requests -= 1; }),
      report: (event) => report(event, source),
      /** Records a request no legitimate page makes, and charges for it. */
      invalid(event) { state.bucket.drain(limits.invalidRequestCost); report(event, source); },
      /** Reserves a long-lived connection; returns its release, or null. */
      openStream() {
        if (streams >= limits.streams || state.streams >= limits.streamsPerSource) return refuse("player.stream-count");
        streams += 1;
        state.streams += 1;
        return once(() => { streams -= 1; state.streams -= 1; });
      },
    });
  }

  return Object.freeze({ admit, limits, report, usage: () => ({ activeRequests, streams, sources: sources.size }) });
}

/**
 * Checks client WebSocket frames as they pass, without buffering or decoding
 * payloads. Errors carry the event name to report; the connection then closes.
 */
export class WebSocketGuard extends Transform {
  #limits;
  #bucket;
  #header = Buffer.alloc(0);
  #payload = 0;
  #message = 0;
  #open = false;

  constructor(limits = PLAYER_LIMITS, { now = Date.now } = {}) {
    super();
    this.#limits = limits;
    this.#bucket = createBucket(limits.messageBurst, limits.messagesPerSecond, now);
  }

  _transform(chunk, _encoding, callback) {
    const violation = this.#inspect(chunk);
    if (violation === null) callback(null, chunk);
    else callback(Object.assign(new Error("WebSocket limit"), { event: `player.websocket-${violation}` }));
  }

  #inspect(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.#payload > 0) {
        const skipped = Math.min(this.#payload, chunk.length - offset);
        this.#payload -= skipped;
        offset += skipped;
        continue;
      }
      this.#header = Buffer.concat([this.#header, chunk.subarray(offset, offset + 1)]);
      offset += 1;
      const header = this.#header;
      if (header.length < 2) continue;
      const length = header[1] & 0x7f;
      if (header.length < 2 + (length === 126 ? 2 : length === 127 ? 8 : 0) + 4) {
        // Refuse an unmasked frame now: its header is shorter than a masked one.
        if ((header[1] & 0x80) === 0) return "protocol";
        continue;
      }
      this.#header = Buffer.alloc(0);
      const violation = this.#frame(header, length === 126 ? header.readUInt16BE(2)
        : length === 127 ? Number(header.readBigUInt64BE(2)) : length);
      if (violation !== null) return violation;
    }
    return null;
  }

  #frame(header, size) {
    const final = (header[0] & 0x80) !== 0;
    const opcode = header[0] & 0x0f;
    // Nexus strips extension offers, so no reserved bit has a meaning.
    if ((header[0] & 0x70) !== 0) return "protocol";
    if (opcode >= 0x8) {
      if (opcode > 0xa || !final || size > 125) return "protocol";
    } else {
      if (opcode > 0x2 || (opcode === 0) !== this.#open) return "protocol";
      this.#message = opcode === 0 ? this.#message + size : size;
      if (this.#message > this.#limits.messageBytes) return "message-size";
      this.#open = !final;
    }
    if (!this.#bucket.take(1)) return "message-rate";
    this.#payload = size;
    return null;
  }
}
