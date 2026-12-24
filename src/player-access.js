/**
 * The host's own switch for the player surface. It starts closed, so a restart
 * or power cut never puts players back online without the host deciding to.
 * Closing refuses new requests and drops every open player connection at once.
 */
export function createPlayerAccess() {
  const connections = new Set();
  let open = false;
  let version = 0;
  return {
    get isOpen() { return open; },
    get version() { return version; },
    track(socket) {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    },
    /** Refused when the switch was used since `expected`: a slow Open never undoes a later Close. */
    open(expected = version) {
      if (expected !== version) return false;
      version += 1;
      open = true;
      return true;
    },
    close() {
      version += 1;
      open = false;
      for (const socket of connections) socket.destroy();
    },
  };
}

/** Tells a page that is still open why its game is gone. See "When a game leaves the table" in GAME-CONTRACT.md. */
export const TABLE_HEADER = "x-nexus-table";

/**
 * Self-contained, so it needs no other request to a site that may be closed. It looks
 * again by itself, without a script, for old browsers inside chat apps. The refresh names
 * no address on purpose: the browser keeps the one it is on, with a game's `?room=`.
 */
const page = (title, heading, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="10">
<title>${title}</title>
<style>body{box-sizing:border-box;margin:0;min-height:100vh;display:grid;place-content:center;padding:1.5rem;text-align:center;background:#2f5d50;color:#f4ebdd;font:1.1rem/1.5 Georgia,serif}a{color:inherit}</style>
</head><body><h1>${heading}</h1><p>${body}</p></body></html>
`;

export const CLOSED_PAGE = page("Tabletop Nexus", "The table is closed",
  "The host has not opened it yet, or game night is over. Leave this page open: the game opens by itself when the host lets everyone in.");

/** For a player who opens or reloads a game that was stopped, switched or lost. It opens by itself when that game is back. */
export const NO_GAME_PAGE = page("Game not available", "This game is not on the table",
  'The host may have stopped it or switched to another game. If it comes back, it opens here by itself. <a href="/">See what is being played</a>.');

/** True when a person is opening the address, rather than a page or game fetching it. */
export function wantsPage(request) {
  return ["GET", "HEAD"].includes(request.method) && (request.headers.accept ?? "").includes("text/html");
}

export function sendPage(request, response, status, content) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(content),
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
  });
  response.end(request.method === "HEAD" ? undefined : content);
}
