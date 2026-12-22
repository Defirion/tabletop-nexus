import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGameProxy, parsePublicGameRoute } from "./game-proxy.js";
import { loadLibrary, loadLibraryConfiguration, toPublicGame } from "./registry.js";
import { FileOwnershipJournal } from "./runtime/ownership-journal.js";
import { FileDiagnosticWriter, RuntimeDiagnostics } from "./runtime/diagnostics.js";
import { RuntimeSupervisor } from "./runtime/supervisor.js";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const publicRoot = resolve(moduleDir, "../public");

const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/qr.js", { file: "qr.js", type: "text/javascript; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  // Bundled portal fonts (SIL Open Font License; see public/fonts/LICENSE-*.txt).
  ["/fonts/alfa-slab-one-latin-400-normal.woff2", { file: "fonts/alfa-slab-one-latin-400-normal.woff2", type: "font/woff2" }],
  ["/fonts/caveat-latin-600-normal.woff2", { file: "fonts/caveat-latin-600-normal.woff2", type: "font/woff2" }],
  ["/fonts/caveat-latin-700-normal.woff2", { file: "fonts/caveat-latin-700-normal.woff2", type: "font/woff2" }],
  ["/fonts/libre-baskerville-latin-400-normal.woff2", { file: "fonts/libre-baskerville-latin-400-normal.woff2", type: "font/woff2" }],
  ["/fonts/libre-baskerville-latin-400-italic.woff2", { file: "fonts/libre-baskerville-latin-400-italic.woff2", type: "font/woff2" }],
  ["/fonts/libre-baskerville-latin-700-normal.woff2", { file: "fonts/libre-baskerville-latin-700-normal.woff2", type: "font/woff2" }],
]);

function sendJson(response, status, body, method = "GET") {
  const content = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(content),
    "cache-control": "no-store",
  });
  response.end(method === "HEAD" ? undefined : content);
}

const closeUpgradedByServer = new WeakMap();

function publicRuntime(supervisor) {
  const runtime = supervisor.getActiveRuntime();
  return runtime === null ? null : {
    gameId: runtime.gameId,
    revision: runtime.revision,
    status: runtime.status,
    ...(runtime.recovered === true ? { recovered: true } : {}),
  };
}

// Host-facing wording for a runtime left behind by a previous Nexus process.
// Process ids, paths and ownership evidence stay in the host console.
function recoveredMessage(status) {
  return status === "failed"
    ? "Nexus restarted while this game was running, and its leftover processes could not be confirmed stopped. Nexus will not start another game until they are gone. Stop them on the Nexus host (see its console); this clears by itself once they exit."
    : "Nexus restarted while this game was running. Nexus is waiting for the leftover session to finish shutting down; this ends the old session for its players.";
}

function publicGame(game, supervisor) {
  const metadata = toPublicGame(game);
  const state = supervisor.getState(metadata.id);
  const runtime = supervisor.acquireActiveRuntime(game);
  const ready = runtime !== null;
  runtime?.release();
  const basePath = `/games/${metadata.id}/`;
  const failureReason = supervisor.getActiveRuntime()?.gameId === metadata.id ? "cleanup"
    : ["startup", "runtime-exit"].includes(state.failureReason) ? state.failureReason : null;
  return {
    ...metadata,
    status: state.status,
    ...(state.recovered === true && (state.status === "failed" || state.status === "stopping") ? {
      message: recoveredMessage(state.status),
    } : state.status === "failed" ? {
      ...(failureReason === null ? {} : { failureReason }),
      message: failureReason === "cleanup"
        ? "Cleanup could not be confirmed. Retry Stop game. If it still fails, check the Nexus host console before restarting."
        : failureReason === "runtime-exit"
          ? "The game stopped unexpectedly. Start it again to begin a new session; if it keeps stopping, check the Nexus host console."
          : "The game could not run. Try starting it again; if it still fails, check its setup on the Nexus host.",
    } : {}),
    ...(state.status === "running" && !ready ? {
      message: "The game configuration changed. Restart the game to open it again.",
    } : {}),
    ...(ready ? {
      playUrl: basePath,
      ...(metadata.capabilities.dedicatedDisplay === true ? { boardUrl: `${basePath}board/` } : {}),
    } : {}),
  };
}

function isPortalAction(request, origin = `http://${request.headers.host}`) {
  // No CORS grant: cross-origin browsers cannot supply this custom header.
  // An Origin, when present, must match the configured origin (or LAN origin).
  return request.headers["x-nexus-action"] === "1"
    && (request.headers.origin === undefined
      || request.headers.origin === origin)
    && (request.headers["sec-fetch-site"] === undefined
      || request.headers["sec-fetch-site"] === "same-origin");
}

// DNS rebinding: a website can point its own hostname at this LAN address, so its
// Origin and Host agree and the origin check alone passes. A browser reaching
// Nexus by address, localhost, a dotless local name or the configured public
// hostname cannot be on such a site; any other hostname is refused.
async function isLanActionHost(request, configPath) {
  const host = request.headers.host ?? "";
  let hostname;
  try {
    if (/[^a-z0-9.:[\]_-]/i.test(host)) return false;
    hostname = new URL(`http://${host}`).hostname.replace(/\.$/, "");
  } catch {
    return false;
  }
  if (hostname === "") return false;
  if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0 || !hostname.includes(".")
    || hostname.endsWith(".localhost")) return true;
  try {
    const { publicOrigin } = await loadLibraryConfiguration(configPath);
    return publicOrigin !== undefined
      && new URL(publicOrigin).hostname.replace(/\.$/, "") === hostname;
  } catch {
    // An unreadable library names no trusted hostname; addresses still work.
    return false;
  }
}

export function createNexusServer(configPath, {
  supervisor = new RuntimeSupervisor(),
  loadGameLibrary = loadLibrary,
  surface = "lan",
  origin,
} = {}) {
  if (!["lan", "admin", "player"].includes(surface)) throw new Error("Invalid Nexus surface");
  // Split surfaces are an opt-in construction seam, not a supported remote profile.
  // Origins are host-owned configuration; never infer them from forwarding headers.
  let expectedHost;
  if (surface !== "lan") {
    let parsed;
    try { parsed = new URL(origin); } catch { /* rejected below */ }
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)
      || parsed.origin !== origin || parsed.username || parsed.password) {
      throw new Error("Split Nexus surfaces require an explicit HTTP(S) origin without a path");
    }
    expectedHost = parsed.host;
  }
  const acceptsRequest = (request) => surface === "lan" || (
    request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "host").length === 1
    && request.headers.host?.toLowerCase() === expectedHost
    && (request.url ?? "").startsWith("/") && !request.url.startsWith("//")
  );
  const proxy = createGameProxy({ configPath, loadLibrary: loadGameLibrary, supervisor });
  let busy = false;
  const server = createServer(async (request, response) => {
    try {
      const method = request.method ?? "GET";
      if (!acceptsRequest(request)) {
        sendJson(response, 403, { error: "REQUEST_FORBIDDEN" }, method);
        return;
      }
      const gameRoute = parsePublicGameRoute(request.url);
      if (gameRoute.kind !== "not-game") {
        if (surface === "admin") sendJson(response, 404, { error: "NOT_FOUND" }, method);
        else await proxy.handleHttp(request, response, gameRoute);
        return;
      }
      if (surface !== "lan") {
        response.setHeader("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        response.setHeader("x-frame-options", "DENY");
        response.setHeader("x-content-type-options", "nosniff");
        response.setHeader("referrer-policy", "no-referrer");
      }
      const url = new URL(request.url ?? "/", "http://localhost");

      if ((method === "GET" || method === "HEAD") && url.pathname === "/healthz") {
        sendJson(response, 200, { ok: true }, method);
        return;
      }

      if ((method === "GET" || method === "HEAD") && url.pathname === "/api/games") {
        const { games, publicOrigin } = await loadLibraryConfiguration(configPath);
        if (surface === "player") {
          const playerGames = games.map((game) => {
            const metadata = toPublicGame(game);
            const runtime = supervisor.acquireActiveRuntime(game);
            const ready = runtime !== null;
            runtime?.release();
            const basePath = `/games/${metadata.id}/`;
            return {
              ...metadata,
              status: ready ? "running" : "unavailable",
              ...(ready ? { playUrl: basePath,
                ...(metadata.capabilities.dedicatedDisplay === true ? { boardUrl: `${basePath}board/` } : {}),
              } : { message: "Waiting for the host to open this game." }),
            };
          });
          const running = playerGames.find((game) => game.playUrl);
          sendJson(response, 200, {
            surface: "player", games: playerGames, publicOrigin: origin, busy: false,
            runtime: running ? { gameId: running.id, status: "running" } : null,
          }, method);
          return;
        }
        sendJson(response, 200, {
          games: games.map((game) => publicGame(game, supervisor)),
          ...(publicOrigin === undefined ? {} : { publicOrigin }),
          runtime: publicRuntime(supervisor),
          ...((supervisor.getRecovery?.() ?? null) === null ? {} : {
            recovery: {
              status: "blocked",
              message: "Nexus found a runtime record from a previous run that it cannot interpret, so it will not start a game. Check the Nexus host console for what to clear.",
            },
          }),
          busy,
        }, method);
        return;
      }

      // Match the raw target: encoded IDs, dot segments and path aliases must
      // never normalize into a lifecycle action.
      const action = /^\/api\/games\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(start|stop)$/.exec(request.url ?? "");
      if (surface !== "player" && method === "POST" && action !== null) {
        if (!isPortalAction(request, surface === "admin" ? origin : undefined)
          || (surface === "lan" && !await isLanActionHost(request, configPath))) {
          sendJson(response, 403, { error: "ACTION_FORBIDDEN" });
          return;
        }
        if (busy) {
          sendJson(response, 409, { error: "LIFECYCLE_BUSY" });
          return;
        }
        busy = true;
        try {
          const [, gameId, operation] = action;
          const expectedRuntime = {
            gameId: request.headers["x-nexus-active-game"],
            revision: request.headers["x-nexus-runtime-revision"],
          };
          if (operation === "start") {
            const games = await loadLibrary(configPath);
            const game = games.find((entry) => entry.manifest.id === gameId);
            if (game === undefined) {
              sendJson(response, 404, { error: "GAME_NOT_FOUND" });
              return;
            }
            await supervisor.start(game, { expectedRuntime, reuseRunning: true });
            sendJson(response, 200, { game: publicGame(game, supervisor) });
          } else {
            // Stop remains available even if local configuration is now invalid
            // or the active registration was removed. Check inside the queue.
            await supervisor.stop(gameId, expectedRuntime);
            sendJson(response, 200, { gameId, status: "stopped" });
          }
        } catch (error) {
          const changed = error?.code === "RUNTIME_CHANGED";
          const blocked = error?.code === "RECOVERY_BLOCKED";
          if (!changed) console.error(error);
          sendJson(response, changed || blocked ? 409 : 503, {
            error: changed ? "RUNTIME_CHANGED" : blocked ? "RECOVERY_BLOCKED" : "LIFECYCLE_FAILED",
          });
        } finally {
          busy = false;
        }
        return;
      }

      if (method === "GET" || method === "HEAD") {
        const asset = STATIC_FILES.get(url.pathname);
        if (asset !== undefined) {
          let content = await readFile(resolve(publicRoot, asset.file));
          if (surface === "player" && asset.file === "index.html") {
            content = Buffer.from(content.toString().replace(
              "House rule: one game runs at a time. Stopping or switching ends its current session for everyone.",
              "The host opens one game at a time. Choose Open game when it is ready.",
            ));
          }
          response.writeHead(200, {
            "content-type": asset.type,
            "content-length": content.length,
            "cache-control": "no-cache",
          });
          response.end(method === "HEAD" ? undefined : content);
          return;
        }
      }

      sendJson(response, 404, { error: "NOT_FOUND" }, method);
    } catch (error) {
      console.error(error);
      sendJson(response, 500, { error: "INTERNAL_ERROR" }, request.method);
    }
  });
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => undefined);
    if (!acceptsRequest(request) || surface === "admin"
      || (surface === "player" && request.headers.origin !== origin)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const route = parsePublicGameRoute(request.url);
    proxy.handleUpgrade(request, socket, head, route).catch((error) => {
      console.error(error);
      if (!socket.destroyed) {
        socket.end(
          "HTTP/1.1 500 Internal Server Error\r\n"
          + "Connection: close\r\n"
          + "Content-Length: 0\r\n\r\n",
        );
      }
    });
  });
  closeUpgradedByServer.set(server, proxy.closeUpgraded);
  return server;
}

export async function startNexusServer({
  host = process.env.HOST ?? "0.0.0.0",
  port = Number(process.env.PORT ?? "3000"),
  configPath = resolve(process.env.NEXUS_CONFIG ?? "nexus.config.json"),
  supervisor = new RuntimeSupervisor(),
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${port}`);
  }

  // Establish what a previous Nexus process left behind before serving any
  // lifecycle state, so the portal's first answer is already truthful.
  await supervisor.recover?.();
  const server = createNexusServer(resolve(configPath), { supervisor });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolveListen);
  });
  return server;
}

/**
 * Orderly shutdown: stop accepting connections, end the active game through the
 * normal supervised stop (so no runtime is left behind), then drop connections.
 * A game that cannot be confirmed stopped is reported; the next start verifies
 * it against its ownership record.
 */
export async function shutdownNexus(server, supervisor, { closeTimeoutMs = 1_000 } = {}) {
  const closed = new Promise((resolveClose) => server.close(resolveClose));
  server.closeIdleConnections?.();
  // A keep-alive request may start a game while the first stop is running, so
  // the stop is repeated once the queue has drained.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await supervisor.stop();
    } catch (error) {
      console.error("Could not confirm the active game stopped during shutdown:", error);
    }
  }
  server.closeAllConnections?.();
  closeUpgradedByServer.get(server)?.();
  let timer;
  try {
    await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Nexus server close timed out")), closeTimeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const host = process.env.HOST ?? "0.0.0.0";
  const port = Number(process.env.PORT ?? "3000");
  const configPath = resolve(process.env.NEXUS_CONFIG ?? "nexus.config.json");
  const diagnosticWriter = new FileDiagnosticWriter();
  const diagnostics = new RuntimeDiagnostics({ writer: diagnosticWriter });
  const supervisor = new RuntimeSupervisor({
    journal: new FileOwnershipJournal(),
    logger: console,
    diagnostics,
  });
  const server = await startNexusServer({ host, port, configPath, supervisor });
  let shuttingDown = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`Received ${signal}; stopping the active game before exit.`);
      shutdownNexus(server, supervisor).then(
        async () => { await diagnostics.flush(); process.exit(0); },
        async (error) => {
          console.error(error);
          await diagnostics.flush();
          process.exit(1);
        },
      );
    });
  }
  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  console.log(`Tabletop Nexus listening on http://${host}:${actualPort}`);
  console.log(`Configuration: ${configPath}`);
  console.log(`Host runtime diagnostics: ${diagnosticWriter.path}`);
}

const invoked = process.argv[1] === undefined ? undefined : pathToFileURL(resolve(process.argv[1])).href;
if (invoked === import.meta.url) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
