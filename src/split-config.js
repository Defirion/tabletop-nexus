import { assertSocketPath } from "./unix-socket.js";

/** Host of a canonical HTTP(S) origin; anything else is a configuration error. */
export function splitOriginHost(origin) {
  let parsed;
  try { parsed = new URL(origin); } catch { /* rejected below */ }
  if (!parsed || !["http:", "https:"].includes(parsed.protocol)
    || parsed.origin !== origin || parsed.username || parsed.password) {
    throw new Error("Split Nexus surfaces require an explicit HTTP(S) origin without a path");
  }
  return parsed.host;
}

/**
 * Reads the split player/admin settings, or returns null for the LAN profile.
 * A partial or unsafe combination stops startup instead of falling back to the
 * combined LAN portal, which would put host controls in front of players.
 */
export function readSplitConfiguration(env) {
  const names = ["NEXUS_PLAYER_SOCKET", "NEXUS_PLAYER_ORIGIN", "NEXUS_ADMIN_ORIGIN"];
  if (names.every((name) => env[name] === undefined)) return null;
  for (const name of names) {
    if (env[name] === undefined || env[name] === "") throw new Error(`${name} is required when player and admin listeners are split`);
  }
  const [playerSocket, playerOrigin, adminOrigin] = names.map((name) => env[name]);
  assertSocketPath(playerSocket, "player socket");
  const playerHost = splitOriginHost(playerOrigin);
  const adminHost = splitOriginHost(adminOrigin);
  if (!playerOrigin.startsWith("https://")) throw new Error("NEXUS_PLAYER_ORIGIN must be an https:// address");
  if (new URL(playerOrigin).hostname === new URL(adminOrigin).hostname) {
    throw new Error("NEXUS_PLAYER_ORIGIN and NEXUS_ADMIN_ORIGIN must use different hostnames");
  }
  if (env.NEXUS_GAME_RUNNER === undefined || env.NEXUS_GAME_RUNNER === "") {
    throw new Error("Split listeners require isolated games; set NEXUS_GAME_RUNNER");
  }
  if (env.NEXUS_AUDIT_DIR === undefined || env.NEXUS_AUDIT_DIR === "") {
    throw new Error("Split listeners require an audit log; set NEXUS_AUDIT_DIR");
  }
  return Object.freeze({ playerSocket, playerOrigin, adminOrigin, playerHost, adminHost });
}
