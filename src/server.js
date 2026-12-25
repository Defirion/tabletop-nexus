import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openAuditLog } from "./audit-log.js";
import { coverMetadata, loadCover } from "./covers.js";
import { PROXY_HOP_HEADER, createGameProxy, endSocket, parsePublicGameRoute } from "./game-proxy.js";
import { CLOSED_PAGE, createPlayerAccess, sendPage, TABLE_HEADER, wantsPage } from "./player-access.js";
import { PLAYER_MAX_CONNECTIONS, PLAYER_SERVER_OPTIONS, createPlayerLimits } from "./player-limits.js";
import { openMetrics } from "./metrics.js";
import { loadLibrary, loadLibraryConfiguration, toPublicGame } from "./registry.js";
import { createIsolatedGameLauncher } from "./runtime/isolated-launcher.js";
import { FileOwnershipJournal } from "./runtime/ownership-journal.js";
import { FileDiagnosticWriter, RuntimeDiagnostics } from "./runtime/diagnostics.js";
import { RuntimeSupervisor } from "./runtime/supervisor.js";
import { readSplitConfiguration, splitOriginHost } from "./split-config.js";
import { listenOnProtectedSocket } from "./unix-socket.js";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const publicRoot = resolve(moduleDir, "../public");

const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/qr.js", { file: "qr.js", type: "text/javascript; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  // Browsers that do not take an SVG icon, and pages without a link to one, ask for the .ico by themselves.
  ["/favicon.svg", { file: "favicon.svg", type: "image/svg+xml" }],
  ["/favicon.ico", { file: "favicon.ico", type: "image/x-icon" }],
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

// Nothing about the library or the running game is revealed while closed.
function sendClosed(request, response) {
  response.setHeader("retry-after", "30");
  response.setHeader(TABLE_HEADER, "closed");
  if (wantsPage(request)) sendPage(request, response, 503, CLOSED_PAGE);
  else sendJson(response, 503, { error: "PLAYERS_CLOSED" }, request.method);
}

// Asked for by browsers, search engines and chat apps on their own.
const ROUTINE_PATHS = /^\/(?:healthz|api\/games|covers\/[a-z0-9-]+|robots\.txt|sitemap\.xml|ads\.txt|manifest\.json|browserconfig\.xml|favicon[\w.-]*|apple-touch-icon[\w.-]*|\.well-known\/.*)$/;

/** A request for something Nexus never had: how scanners look for other products' weak spots. */
function isProbe({ method, url }) {
  // Game addresses and unreadable ones are judged, and counted, elsewhere.
  if (parsePublicGameRoute(url).kind !== "not-game" || !URL.canParse(url ?? "/", "http://localhost")) return false;
  const path = (url ?? "/").split("?", 1)[0];
  return !["GET", "HEAD"].includes(method) || !(STATIC_FILES.has(path) || ROUTINE_PATHS.test(path));
}

const closeUpgradedByServer = new WeakMap();

/**
 * Requests sent back to back on one connection are answered in turn, and Node never
 * emits "close" for an answer still waiting its turn when that connection drops. Its
 * slot, stream and game request would then be held until Nexus restarts.
 */
function trackUnfinishedResponses(server) {
  const unfinished = new WeakMap();
  server.on("connection", (socket) => {
    const responses = new Set();
    unfinished.set(socket, responses);
    // Runs after Node has closed the answer that did have the connection.
    socket.once("close", () => setImmediate(() => {
      for (const response of responses) {
        response.destroy();
        response.emit("close");
      }
    }));
  });
  return (request, response) => {
    const responses = unfinished.get(request.socket);
    responses?.add(response);
    response.once("close", () => responses?.delete(response));
  };
}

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

// Cloudflare and Tailscale Funnel add these to traffic from the public internet.
// Administration must never arrive that way, even if a tunnel is misconfigured.
const PUBLIC_INGRESS_HEADERS = ["cf-connecting-ip", "cf-ray", "tailscale-funnel-request"];
const isPublicIngress = (request) => PUBLIC_INGRESS_HEADERS.some((name) => request.headers[name] !== undefined);

// Who asked, for the audit log. Tailscale Serve sets these headers and drops any
// sent by the browser, but they are reported identity: nothing is authorised by them.
function reportedActor(request, surface) {
  const single = (name) => {
    const value = request.headers[name];
    return typeof value === "string" ? value.slice(0, 200) : undefined;
  };
  if (surface !== "admin") return { address: request.socket.remoteAddress };
  const forwarded = single("x-forwarded-for");
  return {
    ...(single("tailscale-user-login") === undefined ? {} : { reportedUser: single("tailscale-user-login") }),
    address: isIP(forwarded ?? "") === 0 ? request.socket.remoteAddress : forwarded,
  };
}

/**
 * A request that changes something, sent by another website through a visitor's
 * browser. Upgrades have the same rule; following a link here stays possible.
 */
function isCrossSiteChange({ method, headers }, origin) {
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return false;
  return headers["sec-fetch-site"] === "cross-site"
    || (headers.origin !== undefined && headers.origin !== "null" && headers.origin !== origin);
}

function isWebSocketUpgrade({ method, headers }) {
  return method === "GET" && headers.upgrade?.toLowerCase() === "websocket"
    && headers["sec-websocket-version"] === "13" && typeof headers["sec-websocket-key"] === "string";
}

export function createNexusServer(configPath, {
  supervisor = new RuntimeSupervisor(),
  loadGameLibrary = loadLibrary,
  surface = "lan",
  origin,
  playerOrigin,
  audit = null,
  playerLimits,
  playerAccess = null,
  metrics = null,
} = {}) {
  if (!["lan", "admin", "player"].includes(surface)) throw new Error("Invalid Nexus surface");
  // Split surfaces are an opt-in construction seam, not a supported remote profile.
  // Origins are host-owned configuration; never infer them from forwarding headers.
  const expectedHost = surface === "lan" ? undefined : splitOriginHost(origin);
  const acceptsRequest = (request) => request.headers[PROXY_HOP_HEADER] === undefined
    && !(surface === "admin" && isPublicIngress(request))
    && (surface === "lan" || (
    request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "host").length === 1
    && request.headers.host?.toLowerCase() === expectedHost
    && (request.url ?? "").startsWith("/") && !request.url.startsWith("//")
  ));
  const proxy = createGameProxy({ configPath, loadLibrary: loadGameLibrary, supervisor, metrics });
  const report = (event, source) => audit?.count(event, source);
  // Only the public surface is limited; the LAN and admin surfaces are private.
  const limits = surface === "player" ? createPlayerLimits({ limits: playerLimits, report }) : null;
  let busy = false;
  // On the player surface this gates every request; on the admin surface it is operated.
  const closed = () => surface === "player" && playerAccess !== null && !playerAccess.isOpen;
  const server = createServer(surface === "player" ? PLAYER_SERVER_OPTIONS : {}, async (request, response) => {
    trackResponse(request, response);
    try {
      const method = request.method ?? "GET";
      let visit;
      if (limits !== null) {
        visit = limits.admit(request);
        if (visit === null) {
          response.setHeader("retry-after", "5");
          sendJson(response, 429, { error: "TOO_MANY_REQUESTS" }, method);
          return;
        }
        response.once("close", visit.release);
        // Ends a request whose answer never comes; downloads get a shorter limit.
        response.setTimeout(limits.limits.idleMs);
      }
      if (!acceptsRequest(request)) {
        if (visit) visit.invalid("player.forbidden-request");
        else if (surface === "admin") report("admin.forbidden-request", reportedActor(request, surface).address);
        sendJson(response, 403, { error: "REQUEST_FORBIDDEN" }, method);
        return;
      }
      if (request.url !== "/healthz") metrics?.request(response, visit?.source);
      if (visit && isProbe(request)) {
        visit.report("player.unknown-path");
        metrics?.probe(request.url);
      }
      if (closed() && request.url !== "/healthz") {
        sendClosed(request, response);
        return;
      }
      const gameRoute = parsePublicGameRoute(request.url);
      if (gameRoute.kind !== "not-game") {
        if (surface === "admin") sendJson(response, 404, { error: "NOT_FOUND" }, method);
        else if (surface === "player" && isCrossSiteChange(request, origin)) {
          visit.report("player.cross-site-request");
          sendJson(response, 403, { error: "REQUEST_FORBIDDEN" }, method);
        } else await proxy.handleHttp(request, response, gameRoute, visit);
        return;
      }
      if (surface !== "lan") {
        response.setHeader("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        response.setHeader("x-frame-options", "DENY");
        response.setHeader("x-content-type-options", "nosniff");
        response.setHeader("referrer-policy", "no-referrer");
      }
      if (!URL.canParse(request.url ?? "/", "http://localhost")) {
        visit?.invalid("player.invalid-route");
        sendJson(response, 404, { error: "NOT_FOUND" }, method);
        return;
      }
      const url = new URL(request.url ?? "/", "http://localhost");

      if ((method === "GET" || method === "HEAD") && url.pathname === "/healthz") {
        sendJson(response, 200, { ok: true }, method);
        return;
      }

      if ((method === "GET" || method === "HEAD") && url.pathname === "/api/games") {
        const { games, publicOrigin } = await loadLibraryConfiguration(configPath);
        // Links on the admin surface lead to the player surface, never to itself.
        const shareOrigin = playerOrigin ?? publicOrigin;
        const covers = await Promise.all(games.map(coverMetadata));
        if (surface === "player") {
          const playerGames = games.map((game, index) => {
            const metadata = toPublicGame(game);
            const runtime = supervisor.acquireActiveRuntime(game);
            const ready = runtime !== null;
            runtime?.release();
            const basePath = `/games/${metadata.id}/`;
            return {
              ...metadata,
              ...covers[index],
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
          games: games.map((game, index) => ({ ...publicGame(game, supervisor), ...covers[index] })),
          ...(shareOrigin === undefined ? {} : { publicOrigin: shareOrigin }),
          runtime: publicRuntime(supervisor),
          ...((supervisor.getRecovery?.() ?? null) === null ? {} : {
            recovery: {
              status: "blocked",
              message: "Nexus found a runtime record from a previous run that it cannot interpret, so it will not start a game. Check the Nexus host console for what to clear.",
            },
          }),
          busy,
          ...(surface === "admin" && playerAccess !== null ? { players: { open: playerAccess.isOpen } } : {}),
        }, method);
        return;
      }

      const access = surface === "admin" && playerAccess !== null && method === "POST"
        ? /^\/api\/players\/(open|close)$/.exec(request.url ?? "") : null;
      if (access !== null) {
        const actor = reportedActor(request, surface);
        if (!isPortalAction(request, origin)) {
          report("admin.forbidden-action", actor.address);
          sendJson(response, 403, { error: "ACTION_FORBIDDEN" });
          return;
        }
        // Never waits for a game action, and closing never waits for the log.
        const { version } = playerAccess;
        const opening = access[1] === "open";
        if (!opening) playerAccess.close();
        try {
          await audit?.record(opening ? "player-access.open-requested" : "player-access.closed", actor);
        } catch (error) {
          console.error(`Player access change could not be recorded (${error.code ?? error.message}).`);
          if (opening) {
            sendJson(response, 503, { error: "AUDIT_UNAVAILABLE" });
            return;
          }
        }
        if (opening && !playerAccess.open(version)) {
          sendJson(response, 409, { error: "PLAYERS_CHANGED" });
          return;
        }
        sendJson(response, 200, { players: { open: playerAccess.isOpen } });
        return;
      }

      // Match the raw target: encoded IDs, dot segments and path aliases must
      // never normalize into a lifecycle action.
      const action = /^\/api\/games\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(start|stop)$/.exec(request.url ?? "");
      if (surface !== "player" && method === "POST" && action !== null) {
        if (!isPortalAction(request, surface === "admin" ? origin : undefined)
          || (surface === "lan" && (isPublicIngress(request) || !await isLanActionHost(request, configPath)))) {
          report("admin.forbidden-action", reportedActor(request, surface).address);
          sendJson(response, 403, { error: "ACTION_FORBIDDEN" });
          return;
        }
        if (busy) {
          sendJson(response, 409, { error: "LIFECYCLE_BUSY" });
          return;
        }
        busy = true;
        const [, gameId, operation] = action;
        const requestId = randomUUID();
        let outcome = "failed";
        let recorded = false;
        try {
          try {
            await audit?.record("admin.action-requested", { requestId, action: operation, gameId, surface, ...reportedActor(request, surface) });
            recorded = audit !== null;
          } catch (error) {
            // An unrecorded game must not start. Stopping always stays possible.
            console.error(`Host action could not be recorded (${error.code ?? error.message}).`);
            if (operation === "start") {
              sendJson(response, 503, { error: "AUDIT_UNAVAILABLE" });
              return;
            }
          }
          const expectedRuntime = {
            gameId: request.headers["x-nexus-active-game"],
            revision: request.headers["x-nexus-runtime-revision"],
          };
          if (operation === "start") {
            const games = await loadLibrary(configPath);
            const game = games.find((entry) => entry.manifest.id === gameId);
            if (game === undefined) {
              outcome = "GAME_NOT_FOUND";
              sendJson(response, 404, { error: "GAME_NOT_FOUND" });
              return;
            }
            await supervisor.start(game, { expectedRuntime, reuseRunning: true });
            outcome = "succeeded";
            sendJson(response, 200, { game: publicGame(game, supervisor) });
          } else {
            // Stop remains available even if local configuration is now invalid
            // or the active registration was removed. Check inside the queue.
            await supervisor.stop(gameId, expectedRuntime);
            outcome = "succeeded";
            sendJson(response, 200, { gameId, status: "stopped" });
          }
        } catch (error) {
          const changed = error?.code === "RUNTIME_CHANGED";
          const blocked = error?.code === "RECOVERY_BLOCKED";
          if (!changed) console.error(error);
          outcome = changed ? "RUNTIME_CHANGED" : blocked ? "RECOVERY_BLOCKED" : "LIFECYCLE_FAILED";
          sendJson(response, changed || blocked ? 409 : 503, { error: outcome });
        } finally {
          busy = false;
          if (recorded) {
            audit.record("admin.action-finished", { requestId, action: operation, gameId, outcome })
              .catch((error) => console.error(`Host action result could not be recorded (${error.code ?? error.message}).`));
          }
        }
        return;
      }

      const coverId = /^\/covers\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(url.pathname)?.[1];
      if ((method === "GET" || method === "HEAD") && coverId !== undefined) {
        const game = (await loadLibrary(configPath)).find((entry) => entry.manifest.id === coverId);
        const cover = game?.manifest.cover === undefined ? null : await loadCover(game).catch(() => null);
        if (cover !== null) {
          response.writeHead(200, {
            "content-type": cover.type,
            "content-length": cover.content.length,
            "x-content-type-options": "nosniff",
            // Private: a shared cache would go on showing it while the player site is closed.
            "cache-control": url.searchParams.get("v") === cover.version ? "private, max-age=31536000, immutable" : "no-cache",
          });
          response.end(method === "HEAD" ? undefined : cover.content);
          return;
        }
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
  const trackResponse = trackUnfinishedResponses(server);
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => undefined);
    let visit;
    if (limits !== null) {
      visit = limits.admit(request, { upgrade: true });
      // An open connection counts as a stream, not as a request in progress.
      visit?.release();
      const releaseStream = visit?.openStream() ?? null;
      if (releaseStream === null) {
        endSocket(socket, "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 5\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      socket.once("close", releaseStream);
      socket.setTimeout(limits.limits.idleMs, () => socket.destroy());
    }
    if (!acceptsRequest(request) || surface === "admin"
      || (surface === "player" && (request.headers.origin !== origin || !isWebSocketUpgrade(request)))) {
      visit?.invalid("player.forbidden-upgrade");
      endSocket(socket, "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (closed()) {
      endSocket(socket, "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 30\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const route = parsePublicGameRoute(request.url);
    proxy.handleUpgrade(request, socket, head, route, visit).catch((error) => {
      console.error(error);
      if (!socket.destroyed) {
        endSocket(
          socket,
          "HTTP/1.1 500 Internal Server Error\r\n"
          + "Connection: close\r\n"
          + "Content-Length: 0\r\n\r\n",
        );
      }
    });
  });
  if (surface === "player" && playerAccess !== null) server.on("connection", (socket) => playerAccess.track(socket));
  if (limits !== null) {
    server.maxConnections = PLAYER_MAX_CONNECTIONS;
    server.on("drop", () => report("player.connection-count", "unknown"));
    server.on("clientError", (error, socket) => {
      // Several visitors share a connector connection, so there is no source to name.
      if (error.code === "ECONNRESET" || !socket.writable) { socket.destroy(); return; }
      report("player.malformed-request", "unknown");
      const status = error.code === "HPE_HEADER_OVERFLOW" ? "431 Request Header Fields Too Large"
        : error.code === "ERR_HTTP_REQUEST_TIMEOUT" ? "408 Request Timeout" : "400 Bad Request";
      endSocket(socket, `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
  }
  closeUpgradedByServer.set(server, proxy.closeUpgraded);
  return server;
}

export async function startNexusServer({
  host = process.env.HOST ?? "0.0.0.0",
  port = Number(process.env.PORT ?? "3000"),
  configPath = resolve(process.env.NEXUS_CONFIG ?? "nexus.config.json"),
  supervisor = new RuntimeSupervisor(),
  audit = null,
  metrics = null,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${port}`);
  }

  // Establish what a previous Nexus process left behind before serving any
  // lifecycle state, so the portal's first answer is already truthful.
  await supervisor.recover?.();
  const server = createNexusServer(resolve(configPath), { supervisor, audit, metrics });
  await listenOnTcp(server, port, host);
  return server;
}

function listenOnTcp(server, port, host) {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolveListen(); });
  });
}

/**
 * Serves players on a protected Unix socket and host controls on TCP. Both
 * share one supervisor. Players have no TCP listener at all: only a tunnel
 * connector in the socket's group can deliver their traffic.
 */
export async function startSplitNexusServers({
  host, port, configPath, supervisor, playerSocket, playerOrigin, adminOrigin, audit = null, metrics = null,
}) {
  await supervisor.recover?.();
  const playerAccess = createPlayerAccess();
  const player = createNexusServer(configPath, { supervisor, surface: "player", origin: playerOrigin, audit, playerAccess, metrics });
  const admin = createNexusServer(configPath, { supervisor, surface: "admin", origin: adminOrigin, playerOrigin, audit, playerAccess });
  try {
    await listenOnProtectedSocket(player, playerSocket);
    await listenOnTcp(admin, port, host);
  } catch (error) {
    for (const server of [player, admin]) if (server.listening) server.close();
    throw error;
  }
  return { player, admin };
}

/**
 * Orderly shutdown: stop accepting connections, end the active game through the
 * normal supervised stop (so no runtime is left behind), then drop connections.
 * A game that cannot be confirmed stopped is reported; the next start verifies
 * it against its ownership record. Accepts one server, or both split servers.
 */
export async function shutdownNexus(server, supervisor, { closeTimeoutMs = 1_000 } = {}) {
  const servers = Array.isArray(server) ? server : [server];
  const closed = Promise.all(servers.map((entry) => new Promise((resolveClose) => entry.close(resolveClose))));
  for (const entry of servers) entry.closeIdleConnections?.();
  // A keep-alive request may start a game while the first stop is running, so
  // the stop is repeated once the queue has drained.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await supervisor.stop();
    } catch (error) {
      console.error("Could not confirm the active game stopped during shutdown:", error);
    }
  }
  for (const entry of servers) {
    entry.closeAllConnections?.();
    closeUpgradedByServer.get(entry)?.();
  }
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
  const auditDirectory = process.env.NEXUS_AUDIT_DIR;
  const audit = auditDirectory === undefined ? null : await openAuditLog({ directory: auditDirectory });
  // Unlike the audit log, a missing metrics file never keeps Nexus from starting.
  const metrics = auditDirectory === undefined ? null : await openMetrics({ directory: auditDirectory }).catch((error) => {
    console.error(`Metrics are off (${error.code ?? error.message}).`);
    return null;
  });
  const recordEvent = async (event, fields) => {
    try { await audit?.record(event, fields); } catch (error) {
      console.error(`${event} could not be recorded (${error.code ?? error.message}).`);
    }
  };
  const diagnostics = new RuntimeDiagnostics({
    writer: diagnosticWriter, onStatus: (state) => { void recordEvent("game.status", state); },
  });
  // With a runner configured, games may only run there. There is no fallback to
  // launching them beside Nexus when the runner is unavailable.
  const runnerDirectory = process.env.NEXUS_GAME_RUNNER;
  const split = readSplitConfiguration(process.env);
  const supervisor = new RuntimeSupervisor({
    ...(runnerDirectory === undefined ? {} : {
      launcher: createIsolatedGameLauncher({ directory: runnerDirectory }),
      requireDistinctSecurityBoundary: true,
    }),
    journal: new FileOwnershipJournal(),
    logger: console,
    diagnostics,
  });
  const servers = split === null
    ? [await startNexusServer({ host, port, configPath, supervisor, audit, metrics })]
    : Object.values(await startSplitNexusServers({ host, port, configPath, supervisor, audit, metrics, ...split }));
  await recordEvent("nexus.started", { profile: split === null ? "lan" : "split", isolatedGames: runnerDirectory !== undefined });
  let shuttingDown = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`Received ${signal}; stopping the active game before exit.`);
      const finish = async (clean) => {
        await diagnostics.flush();
        await recordEvent("nexus.stopped", { signal, clean });
        await metrics?.close().catch(() => undefined);
        await audit?.close().catch(() => undefined);
        process.exit(clean ? 0 : 1);
      };
      shutdownNexus(servers, supervisor).then(
        () => finish(true),
        (error) => {
          console.error(error);
          return finish(false);
        },
      );
    });
  }
  if (split === null) {
    console.log(`Tabletop Nexus listening on http://${host}:${port}`);
  } else {
    console.log(`Host controls for ${split.adminOrigin} listening on http://${host}:${port}`);
    console.log(`Players for ${split.playerOrigin} listening on ${split.playerSocket}`);
    console.log("Player site: closed until the host opens it");
  }
  console.log(`Configuration: ${configPath}`);
  console.log(`Game isolation: ${runnerDirectory === undefined ? "off (games share the Nexus identity)" : `runner at ${runnerDirectory}`}`);
  console.log(`Audit log: ${auditDirectory ?? "off"}`);
  console.log(`Metrics: ${metrics === null ? "off" : "on, beside the audit log"}`);
  console.log(`Host runtime diagnostics: ${diagnosticWriter.path}`);
}

const invoked = process.argv[1] === undefined ? undefined : pathToFileURL(resolve(process.argv[1])).href;
if (invoked === import.meta.url) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
