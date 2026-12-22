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

/** Self-contained, so it needs no other request to a site that is closed. */
export const CLOSED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tabletop Nexus is closed</title>
<style>body{box-sizing:border-box;margin:0;min-height:100vh;display:grid;place-content:center;padding:1.5rem;text-align:center;background:#2f5d50;color:#f4ebdd;font:1.1rem/1.5 Georgia,serif}</style>
</head><body><h1>The table is closed</h1><p>The host has not opened it yet. Reload this page when game night starts.</p></body></html>
`;
