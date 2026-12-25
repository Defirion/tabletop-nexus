// Durable, append-only records of host actions and refused player traffic.
import { constants } from "node:fs";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export const ADMIN_LOG = "admin-audit.jsonl";
export const SECURITY_LOG = "security-events.jsonl";
const MAX_SOURCES = 10;

// O_NOFOLLOW does not exist on Windows, where this log has no owner check either.
const APPEND = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);

/** One JSON object per line, flushed to disk before append() resolves. */
export class JsonLines {
  #path;
  #maxBytes;
  #keep;
  #file = null;
  #size = 0;
  #queue = Promise.resolve();

  constructor(path, { maxBytes, keep }) {
    this.#path = path;
    this.#maxBytes = maxBytes;
    this.#keep = keep;
  }

  open() { return this.#enqueue(() => this.#ensureOpen()); }
  append(record) { return this.#enqueue(() => this.#write(`${JSON.stringify(record)}\n`)); }
  close() { return this.#enqueue(() => this.#discard()); }

  #enqueue(work) {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #discard() {
    const file = this.#file;
    this.#file = null;
    await file?.close();
  }

  async #ensureOpen() {
    if (this.#file !== null) return;
    const file = await open(this.#path, APPEND, 0o600);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1
        || (typeof process.getuid === "function" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
        throw new Error("audit log must be a regular file private to the Nexus user");
      }
      this.#size = stat.size;
      // A crash mid-write leaves an unfinished line; keep it from swallowing the next record.
      if (stat.size > 0) {
        const { buffer } = await file.read(Buffer.alloc(1), 0, 1, stat.size - 1);
        if (buffer[0] !== 0x0a) { await file.write("\n"); this.#size += 1; }
      }
      this.#file = file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async #rotate() {
    await this.#discard();
    for (let index = this.#keep - 1; index >= 1; index -= 1) {
      const from = index === 1 ? this.#path : `${this.#path}.${index - 1}`;
      await rename(from, `${this.#path}.${index}`).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
  }

  async #write(line) {
    const bytes = Buffer.byteLength(line);
    try {
      await this.#ensureOpen();
      if (this.#size > 0 && this.#size + bytes > this.#maxBytes) {
        await this.#rotate();
        await this.#ensureOpen();
      }
      await this.#file.writeFile(line);
      await this.#file.datasync();
      this.#size += bytes;
    } catch (error) {
      await this.#discard().catch(() => undefined); // reopen and repair next time
      throw error;
    }
  }
}

/**
 * Opens both logs, or throws: a configured audit log that cannot be written must
 * stop startup. Refused traffic goes to its own file, summarised once per window,
 * so an attacker can neither fill the disk nor push host actions out of rotation.
 */
export async function openAuditLog({
  directory, windowMs = 60_000, maxBytes = 5 * 1024 * 1024, keep = 5, now = Date.now, logger = console,
}) {
  if (typeof directory !== "string" || !isAbsolute(directory)) throw new Error("NEXUS_AUDIT_DIR must be an absolute path");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()
    || (typeof process.getuid === "function" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
    throw new Error("NEXUS_AUDIT_DIR must be a real directory owned by and private to the Nexus user");
  }
  const admin = new JsonLines(join(directory, ADMIN_LOG), { maxBytes, keep });
  const security = new JsonLines(join(directory, SECURITY_LOG), { maxBytes, keep });
  await admin.open();
  await security.open();

  let window = new Map();
  let startedAt;
  let timer = null;
  const flush = async () => {
    clearTimeout(timer);
    timer = null;
    const events = window;
    window = new Map();
    const from = new Date(startedAt ?? now()).toISOString();
    const time = new Date(now()).toISOString();
    try {
      for (const [event, { count, sources }] of events) {
        await security.append({ time, event, from, count,
          sources: [...sources].map(([source, seen]) => ({ source, count: seen })) });
      }
    } catch (error) {
      logger.error(`Security events could not be recorded (${error.code ?? error.message}).`);
    }
  };

  return Object.freeze({
    directory,
    /** Resolves once the record is on disk; rejects if it could not be stored. */
    record: (event, fields = {}) => admin.append({ time: new Date(now()).toISOString(), event, ...fields }),
    /** Counts refused traffic. Never waits, throws or affects the request. */
    count(event, source = "unknown") {
      if (window.size === 0) startedAt = now();
      const entry = window.get(event) ?? { count: 0, sources: new Map() };
      window.set(event, entry);
      entry.count += 1;
      if (entry.sources.has(source) || entry.sources.size < MAX_SOURCES) {
        entry.sources.set(source, (entry.sources.get(source) ?? 0) + 1);
      }
      if (timer === null) {
        timer = setTimeout(() => { void flush(); }, windowMs);
        timer.unref();
      }
    },
    flush,
    async close() { await flush(); await admin.close(); await security.close(); },
  });
}
