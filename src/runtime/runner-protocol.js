// Control protocol between Nexus and the isolated game runner: one JSON object
// per line over the runner's control socket. One connection owns one launch;
// closing it ends that game. Nexus treats everything it reads as untrusted,
// because a compromised game shares the runner's identity.
import { join } from "node:path";

export const RUNNER_PROTOCOL = 1;
export const CONTROL_SOCKET = "control.sock";
export const LAUNCH_ID_PATTERN = /^[0-9a-f]{32}$/;
export const OUTPUT_CHUNK_BYTES = 64 * 1024;

export const controlSocketPath = (directory) => join(directory, CONTROL_SOCKET);
export const gameSocketPath = (directory, launchId) => join(directory, `${launchId}.sock`);

export function writeMessage(socket, message) {
  if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`);
}

/** Calls `onMessage` per object; an oversized or malformed line ends reading. */
export function readMessages(socket, { maxBytes, onMessage, onInvalid }) {
  let pending = Buffer.alloc(0);
  let stopped = false;
  const fail = () => { stopped = true; pending = Buffer.alloc(0); onInvalid(); };
  socket.on("data", (chunk) => {
    if (stopped) return;
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let newline;
    while (!stopped && (newline = pending.indexOf(10)) !== -1) {
      if (newline > maxBytes) { fail(); return; }
      let message;
      try { message = JSON.parse(pending.subarray(0, newline).toString("utf8")); } catch { fail(); return; }
      if (message === null || typeof message !== "object" || Array.isArray(message)) { fail(); return; }
      pending = pending.subarray(newline + 1);
      onMessage(message);
    }
    if (!stopped && pending.length > maxBytes) fail();
  });
}

export function serializeError(error) {
  if (error === null || error === undefined) return null;
  return { message: String(error.message ?? error), ...(typeof error.code === "string" ? { code: error.code } : {}) };
}

export function deserializeError(value) {
  if (value === null || value === undefined) return null;
  const error = new Error(String(value.message ?? "game runner error").slice(0, 4_096));
  if (typeof value.code === "string") error.code = value.code.slice(0, 100);
  return error;
}
