// Runs games on behalf of Nexus in a separate security context (its own
// container: other uid, no network, no Nexus configuration or credentials).
// Nexus connects in; the runner never connects to Nexus.
import { readdirSync, readFileSync } from "node:fs";
import { chmod, lstat, readdir, unlink } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { SOCKET_BACKLOG, assertSocketPath, listenOnProtectedSocket } from "../unix-socket.js";
import { PRIVATE_GAME_HOST } from "./private-ports.js";
import { createLocalGameProcessLauncher } from "./process-launcher.js";
import {
  LAUNCH_ID_PATTERN, OUTPUT_CHUNK_BYTES, RUNNER_PROTOCOL, controlSocketPath, gameSocketPath,
  readMessages, serializeError, writeMessage,
} from "./runner-protocol.js";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_QUEUED_OUTPUT_BYTES = 1024 * 1024;
const FIRST_MESSAGE_TIMEOUT_MS = 10_000;
const MAX_GRACE_PERIOD_MS = 60_000;
const STRAY_SETTLE_MS = 500;
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

function parseLaunch(message) {
  const { id, spec } = message;
  const port = Number(spec?.environment?.PORT);
  if (typeof id !== "string" || !LAUNCH_ID_PATTERN.test(id)
    || typeof spec?.command !== "string" || spec.command === ""
    || !Array.isArray(spec.args) || spec.args.some((arg) => typeof arg !== "string")
    || typeof spec.cwd !== "string" || !isAbsolute(spec.cwd)
    || Object.values(spec.environment).some((value) => typeof value !== "string")
    || spec.environment.HOST !== PRIVATE_GAME_HOST
    || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("malformed launch request");
  }
  return { id, port, output: message.output === true,
    spec: { command: spec.command, args: spec.args, cwd: spec.cwd, environment: spec.environment } };
}

// Joins one Nexus connection to the game's loopback port, preserving half-close.
function bridge(client, port, open) {
  const game = connect({ host: PRIVATE_GAME_HOST, port, allowHalfOpen: true });
  for (const [socket, peer] of [[client, game], [game, client]]) {
    open.add(socket);
    socket.on("error", () => { socket.destroy(); peer.destroy(); });
    socket.once("close", (failed) => {
      open.delete(socket);
      if (failed) peer.destroy(); else peer.destroySoon();
    });
    socket.pipe(peer);
  }
}

/**
 * Processes left in this container that are neither the runner, its init, nor
 * something entered from outside (`docker exec`, health checks: their ancestry
 * reaches pid 0 without passing through init).
 */
function strayProcesses() {
  const parents = new Map();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try { stat = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; }
    const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (state !== "Z" && state !== "X") parents.set(Number(entry), Number(parent));
  }
  return [...parents.keys()].filter((pid) => {
    if (pid === 1 || pid === process.pid) return false;
    let ancestor = pid;
    while (ancestor !== undefined && ancestor > 1) ancestor = parents.get(ancestor);
    return ancestor !== 0;
  });
}

export async function startGameRunner({
  directory,
  launcher = createLocalGameProcessLauncher({
    // Games get the runner's plain environment, not its own settings.
    parentEnv: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("NEXUS_"))),
  }),
  exclusive = false,
  orphanGracePeriodMs = 5_000,
  exit = (code) => process.exit(code),
  logger = console,
}) {
  if (process.platform !== "linux") throw new Error("The isolated game runner requires Linux");
  const controlPath = controlSocketPath(directory);
  assertSocketPath(controlPath, "runner socket");
  assertSocketPath(gameSocketPath(directory, "0".repeat(32)), "game socket");
  // Exclusive mode ends the runner to clear leftovers, relying on the container
  // dying with it. Outside a container of its own that would clear nothing.
  if (exclusive && process.ppid !== 1) {
    throw new Error("Exclusive runner mode requires a dedicated container with an init process");
  }

  let current = null;
  let closing = false;
  const connections = new Set();

  class Session {
    abandoned = false;
    done = false;
    #socket;
    #request;
    #handle = null;
    #stopping = null;
    #forced = false;
    #server = null;
    #open = new Set();
    #finish;
    finished = new Promise((done) => { this.#finish = done; });

    constructor(socket, request) {
      this.#socket = socket;
      this.#request = request;
    }

    send(message) { writeMessage(this.#socket, message); }

    #outputSink() {
      const dropped = new Set();
      return {
        addSecrets: (values) => this.send({ type: "secrets", values }),
        available: () => this.send({ type: "output-available" }),
        write: (stream, chunk) => {
          // Never let a noisy game grow this process while Nexus is slow.
          if (this.#socket.writableLength > MAX_QUEUED_OUTPUT_BYTES) {
            if (!dropped.has(stream)) {
              dropped.add(stream);
              this.send({ type: "output-error", stream, message: "some output was dropped" });
            }
            return;
          }
          for (let start = 0; start < chunk.length; start += OUTPUT_CHUNK_BYTES) {
            this.send({ type: "output", stream, data: chunk.subarray(start, start + OUTPUT_CHUNK_BYTES).toString("base64") });
          }
        },
        end: (stream) => this.send({ type: "output-end", stream }),
        error: (stream, error) => this.send({ type: "output-error", stream, message: String(error.message ?? error) }),
      };
    }

    async run() {
      const { id, port, spec, output } = this.#request;
      let result;
      try {
        const path = gameSocketPath(directory, id);
        this.#server = createServer({ allowHalfOpen: true }, (client) => bridge(client, port, this.#open));
        this.#server.maxConnections = 1024;
        await new Promise((done, reject) => {
          this.#server.once("error", reject);
          this.#server.listen({ path, backlog: SOCKET_BACKLOG }, done);
        });
        await chmod(path, 0o660);
        this.#handle = launcher.launch(spec, output ? { output: this.#outputSink() } : {});
        this.send({ type: "launched" });
        if (this.abandoned) void this.#reap();
        result = await launcher.waitForExit(this.#handle);
        await this.#stopping;
      } catch (error) {
        result = { code: null, signal: null, error };
      }
      this.done = true;
      for (const socket of this.#open) socket.destroy();
      if (this.#server.listening) await new Promise((done) => this.#server.close(done));
      await this.#conclude(result);
    }

    async #conclude(result) {
      // A process that left the game's own process group would outlive it and
      // share this context with the next game.
      let strays = [];
      if (exclusive) {
        const deadline = Date.now() + STRAY_SETTLE_MS;
        while ((strays = strayProcesses()).length > 0 && Date.now() < deadline) await delay(50);
      }
      if (strays.length > 0) {
        closing = true;
        control.close();
      }
      current = null;
      this.#finish();
      this.send({ type: "exit", code: result.code ?? null, signal: result.signal ?? null,
        error: serializeError(result.error), forced: this.#forced });
      const flushed = new Promise((done) => { this.#socket.once("close", done); });
      this.#socket.end();
      if (strays.length > 0) {
        logger.warn(`The game left ${strays.length} process(es) behind; restarting the runner container to remove them.`);
        await Promise.race([flushed, delay(1_000)]);
        exit(0);
      }
    }

    stop(gracePeriodMs) {
      if (this.#handle === null || this.#stopping !== null || this.done) return;
      const grace = Number.isFinite(gracePeriodMs)
        ? Math.min(Math.max(0, gracePeriodMs), MAX_GRACE_PERIOD_MS) : orphanGracePeriodMs;
      this.#stopping = launcher.stop(this.#handle, { gracePeriodMs: grace }).then(
        (result) => { this.#forced = result.forced === true; },
        (error) => {
          this.#stopping = null;
          this.send({ type: "stop-failed", error: serializeError(error) });
        },
      );
    }

    // Nexus is gone or gave up on this launch: nobody can supervise the game.
    abandon() {
      if (this.abandoned) return;
      this.abandoned = true;
      if (this.#handle !== null) void this.#reap();
    }

    async #reap() {
      while (!this.done) {
        try {
          await launcher.stop(this.#handle, { gracePeriodMs: orphanGracePeriodMs });
          return;
        } catch (error) {
          logger.warn(`Could not stop an abandoned game yet: ${error.message}`);
          await delay(250);
        }
      }
    }
  }

  async function admit(session) {
    while (current !== null) {
      if (!current.abandoned) {
        session.send({ type: "rejected", reason: "another Nexus connection is running a game" });
        return;
      }
      await current.finished;
    }
    if (session.abandoned || closing) return;
    current = session;
    await session.run();
  }

  const control = createServer((socket) => {
    connections.add(socket);
    let session = null;
    const idle = setTimeout(() => socket.destroy(), FIRST_MESSAGE_TIMEOUT_MS);
    socket.on("error", () => undefined);
    socket.once("close", () => {
      clearTimeout(idle);
      connections.delete(socket);
      session?.abandon();
    });
    writeMessage(socket, { type: "hello", protocol: RUNNER_PROTOCOL });
    readMessages(socket, {
      maxBytes: MAX_REQUEST_BYTES,
      onInvalid: () => socket.destroy(),
      onMessage: (message) => {
        if (session !== null) {
          if (message.type === "stop") session.stop(message.gracePeriodMs);
          return;
        }
        clearTimeout(idle);
        let request;
        try {
          if (message.type !== "launch") throw new Error("expected a launch request");
          request = parseLaunch(message);
        } catch (error) {
          writeMessage(socket, { type: "rejected", reason: error.message });
          socket.end();
          return;
        }
        session = new Session(socket, request);
        admit(session).catch((error) => { logger.error(error); socket.destroy(); });
      },
    });
  });
  control.maxConnections = 16;
  await listenOnProtectedSocket(control, controlPath);

  // Holding the control socket proves no other runner uses this directory, so
  // game sockets still here belong to a runner that did not exit cleanly.
  for (const name of await readdir(directory)) {
    if (!/^[0-9a-f]{32}\.sock$/.test(name)) continue;
    const path = join(directory, name);
    if ((await lstat(path)).isSocket()) await unlink(path);
  }

  return Object.freeze({
    async close() {
      closing = true;
      const stopped = current?.finished;
      const closed = control.listening ? new Promise((done) => control.close(done)) : undefined;
      for (const socket of connections) socket.destroy();
      await stopped;
      await closed;
    },
  });
}

/** Confirms a live runner speaks this protocol, without launching anything. */
export function probeGameRunner(directory) {
  return new Promise((done, reject) => {
    const socket = connect({ path: controlSocketPath(directory) });
    const finish = (error) => { clearTimeout(timer); socket.destroy(); if (error) reject(error); else done(); };
    const timer = setTimeout(() => finish(new Error("Game runner did not answer")), 3_000);
    socket.once("error", finish);
    socket.once("close", () => finish(new Error("Game runner closed the connection")));
    readMessages(socket, { maxBytes: 4_096,
      onInvalid: () => finish(new Error("Unexpected game runner response")),
      onMessage: (message) => finish(message.type === "hello" && message.protocol === RUNNER_PROTOCOL
        ? undefined : new Error("Unexpected game runner response")) });
  });
}

async function main() {
  const directory = process.env.NEXUS_RUNNER_DIR ?? "/run/nexus-runner";
  if (process.argv[2] === "--probe") { await probeGameRunner(directory); return; }
  const runner = await startGameRunner({ directory, exclusive: process.env.NEXUS_RUNNER_EXCLUSIVE === "1" });
  console.log("Nexus game runner ready.");
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    runner.close().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
