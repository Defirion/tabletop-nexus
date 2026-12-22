// Shared rules for the Unix sockets Nexus services expose to one another.
import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";

// A Unix socket refuses clients at once when its queue is full, and Node's default
// of 511 is less than several tables opening a large game together.
export const SOCKET_BACKLOG = 2_048;
const MAX_SOCKET_PATH_BYTES = 107; // sockaddr_un.sun_path, less its terminator

export function assertSocketPath(socketPath, label = "socket") {
  if (typeof socketPath !== "string" || !isAbsolute(socketPath) || resolve(socketPath) !== socketPath
    || Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`Invalid absolute ${label} path`);
  }
}

// True only for a definite ECONNREFUSED. A connection, a timeout or any other
// error (for example a listener with a full backlog) counts as possibly live.
function refusesConnections(socketPath) {
  return new Promise((done) => {
    const socket = connect({ path: socketPath });
    const finish = (stale) => { clearTimeout(timer); socket.destroy(); done(stale); };
    const timer = setTimeout(() => finish(false), 1_000);
    socket.once("connect", () => finish(false));
    socket.once("error", (error) => finish(error.code === "ECONNREFUSED"));
  });
}

/**
 * Binds `server` to a group-accessible socket inside a directory only this
 * uid can write. A socket left by an unclean exit is replaced; anything else
 * already at the path is refused.
 */
export async function listenOnProtectedSocket(server, socketPath) {
  const directory = dirname(socketPath);
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory
    || stat.uid !== process.getuid() || stat.gid !== process.getgid()
    || ![0o700, 0o750].includes(stat.mode & 0o777)) {
    throw new Error("Socket directory must be a real directory owned by the current uid/gid with mode 0700 or 0750");
  }
  // Never unlink a live listener, file or symlink. A socket we own that refuses
  // connections was left by an unclean exit (crash, OOM kill, power loss); the
  // directory check above means only this UID could have created it.
  let existing;
  try { existing = await lstat(socketPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (existing !== undefined) {
    if (!existing.isSocket() || existing.uid !== process.getuid() || !await refusesConnections(socketPath)) {
      throw new Error("Socket path already exists; inspect it with this service stopped");
    }
    await unlink(socketPath);
  }
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen({ path: socketPath, backlog: SOCKET_BACKLOG }, () => { server.off("error", reject); resolveListen(); });
  });
  await chmod(socketPath, 0o660);
}
