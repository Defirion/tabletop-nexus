import { randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { connect } from "node:net";

import { assertSocketPath } from "../unix-socket.js";
import { GAME_LAUNCH_SECURITY_BOUNDARY, createLocalGameProcessLauncher } from "./process-launcher.js";
import { NEXUS_LAUNCH_TOKEN_ENV } from "./readiness.js";
import {
  OUTPUT_CHUNK_BYTES, RUNNER_PROTOCOL, controlSocketPath, deserializeError, gameSocketPath,
  readMessages, writeMessage,
} from "./runner-protocol.js";

const MAX_RESPONSE_BYTES = OUTPUT_CHUNK_BYTES * 2;
const RETRY_MS = 100;
const STREAMS = new Set(["stdout", "stderr"]);

function runnerError(code, message) {
  return Object.assign(new Error(message), { code });
}

class IsolatedRuntime {
  #controlPath;
  #spec;
  #output;
  #deadline;
  #stopTimeoutMs;
  #socket = null;
  #launched = false;
  #settled = false;
  #retry = null;
  #lastProblem = "no response";
  #resolveExit;
  #stop = null;
  exit = new Promise((resolve) => { this.#resolveExit = resolve; });

  constructor({ directory, spec, output, connectTimeoutMs, stopTimeoutMs }) {
    this.id = randomBytes(16).toString("hex");
    this.socketPath = gameSocketPath(directory, this.id);
    this.#controlPath = controlSocketPath(directory);
    this.#spec = spec;
    this.#output = output;
    this.#deadline = Date.now() + connectTimeoutMs;
    this.#stopTimeoutMs = stopTimeoutMs;
    void this.#connect();
  }

  #settle({ code = null, signal = null, error = null, forced = false }) {
    if (this.#settled) return;
    this.#settled = true;
    clearTimeout(this.#retry);
    this.#socket?.destroy();
    const exit = Object.freeze({ code, signal, error });
    this.#stop?.resolve(Object.freeze({ ...exit, forced }));
    this.#resolveExit(exit);
  }

  // The runner container may still be starting, or restarting after a game left
  // processes behind. Nothing has been launched until it says so, so retrying is
  // safe: the runner finishes an abandoned launch before admitting another.
  #retryOrFail(problem) {
    this.#socket = null;
    this.#lastProblem = problem;
    if (this.#settled) return;
    if (Date.now() >= this.#deadline) {
      this.#settle({ error: runnerError("GAME_RUNNER_UNAVAILABLE", `the isolated game runner is unavailable (${this.#lastProblem})`) });
      return;
    }
    this.#retry = setTimeout(() => void this.#connect(), RETRY_MS);
  }

  async #connect() {
    try {
      // The runner's identity can write this directory. Refuse anything but a
      // socket so a planted link cannot point Nexus elsewhere.
      if (!(await lstat(this.#controlPath)).isSocket()) throw runnerError("NOT_A_SOCKET", "runner path is not a socket");
    } catch (error) {
      this.#retryOrFail(error.code ?? error.message);
      return;
    }
    if (this.#settled) return;
    const socket = connect({ path: this.#controlPath });
    this.#socket = socket;
    let problem = "connection closed";
    socket.on("error", (error) => { problem = error.code ?? error.message; });
    socket.once("close", () => {
      if (this.#settled) return;
      if (!this.#launched) { this.#retryOrFail(problem); return; }
      // The runner ends a game whose connection closes, or its container is
      // dying with the game inside. Either way it admits no other game first.
      this.#settle({ error: runnerError("GAME_RUNNER_LOST", "the isolated game runner stopped responding") });
    });
    readMessages(socket, {
      maxBytes: MAX_RESPONSE_BYTES,
      onInvalid: () => socket.destroy(),
      onMessage: (message) => { if (!this.#settled) this.#receive(message); },
    });
  }

  #receive(message) {
    switch (message.type) {
      case "hello":
        if (message.protocol !== RUNNER_PROTOCOL) {
          this.#settle({ error: runnerError("GAME_RUNNER_MISMATCH", "the game runner is a different Nexus version; recreate both containers") });
          return;
        }
        writeMessage(this.#socket, { type: "launch", id: this.id, output: this.#output !== undefined, spec: this.#spec });
        return;
      case "rejected":
        this.#settle({ error: runnerError("GAME_RUNNER_REJECTED", `the game runner refused the launch: ${String(message.reason).slice(0, 500)}`) });
        return;
      case "launched":
        this.#launched = true;
        return;
      case "exit":
        this.#settle({
          code: Number.isInteger(message.code) ? message.code : null,
          signal: typeof message.signal === "string" ? message.signal.slice(0, 20) : null,
          error: deserializeError(message.error),
          forced: message.forced === true,
        });
        return;
      case "stop-failed":
        this.#stop?.reject(deserializeError(message.error) ?? new Error("the game runner could not stop the game"));
        return;
      default:
        this.#receiveOutput(message);
    }
  }

  #receiveOutput(message) {
    const call = (method, ...args) => {
      // Diagnostics are optional and must never affect lifecycle handling.
      try { this.#output?.[method]?.(...args); } catch { /* keep reading */ }
    };
    if (message.type === "output-available") call("available");
    if (message.type === "secrets" && Array.isArray(message.values)) {
      call("addSecrets", message.values.slice(0, 4).filter((value) => typeof value === "string" && value.length >= 16));
    }
    if (!STREAMS.has(message.stream)) return;
    if (message.type === "output" && typeof message.data === "string") call("write", message.stream, Buffer.from(message.data, "base64"));
    if (message.type === "output-end") call("end", message.stream);
    if (message.type === "output-error") call("error", message.stream, new Error(String(message.message).slice(0, 500)));
  }

  stop(gracePeriodMs) {
    if (this.#settled) return this.exit.then((exit) => Object.freeze({ ...exit, forced: false }));
    if (!this.#launched) {
      // Closing before confirmation abandons the launch at the runner.
      this.#settle({ error: runnerError("GAME_LAUNCH_CANCELLED", "the launch was cancelled") });
      return this.stop(gracePeriodMs);
    }
    if (this.#stop !== null) return this.#stop.promise;
    const stop = {};
    stop.promise = new Promise((resolve, reject) => { stop.resolve = resolve; stop.reject = reject; });
    // An unresponsive runner must not look like a stopped game.
    const timer = setTimeout(
      () => stop.reject(runnerError("GAME_RUNNER_TIMEOUT", "the game runner did not confirm that the game stopped")),
      gracePeriodMs + this.#stopTimeoutMs,
    );
    const clear = () => { clearTimeout(timer); if (this.#stop === stop) this.#stop = null; };
    stop.promise.then(clear, clear);
    this.#stop = stop;
    writeMessage(this.#socket, { type: "stop", gracePeriodMs });
    return stop.promise;
  }
}

/**
 * Launches games through the isolated runner at `directory`. A leftover runtime
 * needs no ownership record: the runner ends a game when its Nexus connection
 * closes, and finishes that before admitting another.
 */
export function createIsolatedGameLauncher({ directory, connectTimeoutMs = 15_000, stopTimeoutMs = 10_000 } = {}) {
  if (process.platform !== "linux") throw new Error("The isolated game runner requires Linux");
  assertSocketPath(directory, "game runner directory");
  assertSocketPath(gameSocketPath(directory, "0".repeat(32)), "game socket");
  const known = new WeakSet();
  const checked = (runtime) => {
    if (!known.has(runtime)) throw new TypeError("unknown isolated game handle");
    return runtime;
  };
  return Object.freeze({
    securityBoundary: GAME_LAUNCH_SECURITY_BOUNDARY.DISTINCT_SECURITY_BOUNDARY,
    recoverable: false,
    // A record can still exist from an earlier run without isolation.
    inspectRecovery: createLocalGameProcessLauncher().inspectRecovery,
    launch(spec, { output } = {}) {
      try { output?.addSecrets?.([spec.environment[NEXUS_LAUNCH_TOKEN_ENV]]); } catch { /* diagnostics only */ }
      const runtime = new IsolatedRuntime({ directory, spec, output, connectTimeoutMs, stopTimeoutMs });
      known.add(runtime);
      return runtime;
    },
    socketPathFor: (runtime) => checked(runtime).socketPath,
    waitForExit: (runtime) => checked(runtime).exit,
    async stop(runtime, { gracePeriodMs = 5_000 } = {}) {
      if (!Number.isFinite(gracePeriodMs) || gracePeriodMs < 0) {
        throw new TypeError("gracePeriodMs must be a non-negative finite number");
      }
      return checked(runtime).stop(gracePeriodMs);
    },
  });
}
