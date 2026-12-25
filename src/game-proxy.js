import { request as httpRequest } from "node:http";

import { NO_GAME_PAGE, sendPage, TABLE_HEADER, wantsPage } from "./player-access.js";
import { WebSocketGuard } from "./player-limits.js";

const GAME_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
// Client attribution and URL overrides that proxies set and frameworks may trust.
// Nexus derives none of them, so any copy came from the client.
const UNTRUSTED_FORWARDING_HEADERS = new Set([
  "forwarded",
  "true-client-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "x-original-url",
  "x-real-ip",
  "x-rewrite-url",
]);
// Marks every request Nexus sends to a game. Nexus refuses it on arrival, so a
// compromised game cannot point its socket back at a Nexus listener.
export const PROXY_HOP_HEADER = "x-nexus-hop";
// Would let one game's service worker control the portal and the other games, and stay
// in a player's browser after that game is stopped. Only Nexus says what is on the table.
const WITHHELD_RESPONSE_HEADERS = new Set(["sec-websocket-extensions", "service-worker-allowed", TABLE_HEADER]);
// Set on the player address by Cloudflare Access: a signed login with the player's
// e-mail address. The header copy starts with "cf-"; no game may see the cookie either.
const ACCESS_COOKIES = new Set(["CF_Authorization", "CF_AppSession", "CF_Binding"]);
const UNTRUSTED_FORWARDING_PREFIXES = ["cf-", "x-forwarded-", "x-original-forwarded-"];

function asciiEqualsIgnoreCase(value, expected) {
  if (value.length !== expected.length) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const folded = code >= 65 && code <= 90 ? code + 32 : code;
    if (folded !== expected.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

function encodePath(segments, trailingSlash) {
  if (segments.length === 0) {
    return "/";
  }
  const path = `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
  return trailingSlash ? `${path}/` : path;
}

export function parsePublicGameRoute(requestTarget) {
  if (typeof requestTarget !== "string" || !requestTarget.startsWith("/games/")) {
    return { kind: "not-game" };
  }

  const queryIndex = requestTarget.indexOf("?");
  const rawPath = queryIndex === -1 ? requestTarget : requestTarget.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : requestTarget.slice(queryIndex);
  if (rawPath.includes("#") || /[\u0000-\u0020\u007f]/u.test(query)) {
    return { kind: "invalid" };
  }

  // Split before decoding. Decoding the entire path first would turn an encoded
  // slash into a route separator and change the game-visible route boundary.
  if (rawPath.includes("\\") || rawPath.includes("//")) {
    return { kind: "invalid" };
  }
  const rawSegments = rawPath.split("/");
  let segments;
  try {
    segments = rawSegments.map((segment) => decodeURIComponent(segment));
  } catch {
    return { kind: "invalid" };
  }
  // An encoded separator, backslash, control, or a second encoded escape has
  // different meanings in common backend routers, so fail closed. A lone
  // decoded percent (for example, `100%25`) remains valid path data.
  if (segments.some((segment) => (
    segment.includes("/")
    || segment.includes("\\")
    || /[\u0000-\u001f\u007f]/u.test(segment)
    || /%[0-9a-f]{2}/iu.test(segment)
  ))) {
    return { kind: "invalid" };
  }

  const trailingSlash = rawPath.endsWith("/");
  if (
    segments[0] !== ""
    || segments[1] !== "games"
    || !GAME_ID_PATTERN.test(segments[2] ?? "")
    || rawSegments[2] !== segments[2]
  ) {
    return { kind: "invalid" };
  }

  const gameSegments = segments.slice(3);
  if (trailingSlash) {
    gameSegments.pop();
  }
  // A backend may discard matrix parameters before doing normal path
  // canonicalization.  Reject them on every post-prefix segment: otherwise a
  // matrix-qualified dot or empty segment could normalize into __nexus.
  if (gameSegments.some((segment) => (
    segment === "" || segment === "." || segment === ".." || segment.includes(";")
  ))) {
    return { kind: "invalid" };
  }
  if (
    gameSegments[0] !== undefined
    && asciiEqualsIgnoreCase(gameSegments[0], "__nexus")
  ) {
    return { kind: "reserved" };
  }

  return {
    kind: "game",
    gameId: segments[2],
    backendPath: `${encodePath(gameSegments, trailingSlash)}${query}`,
    canonicalRootLocation: gameSegments.length === 0 && !trailingSlash
      ? `/games/${segments[2]}/${query}`
      : undefined,
  };
}

function connectionHeaderNames(headers) {
  const names = new Set();
  const connection = headers.connection;
  const values = Array.isArray(connection) ? connection : [connection];
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    for (const name of value.split(",")) {
      names.add(name.trim().toLowerCase());
    }
  }
  return names;
}

/** The Cookie header without Cloudflare's login, otherwise unchanged; undefined when nothing is left. */
function gameCookies(value) {
  const parts = value.split(";");
  const kept = parts.filter((part) => !ACCESS_COOKIES.has(part.split("=", 1)[0].trim()));
  if (kept.length === parts.length) return value;
  return kept.join(";").trim() || undefined;
}

function proxyRequestHeaders(headers, upgrade) {
  const connectionNames = connectionHeaderNames(headers);
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (
      value === undefined
      || HOP_BY_HOP_HEADERS.has(lowerName)
      || connectionNames.has(lowerName)
      || UNTRUSTED_FORWARDING_HEADERS.has(lowerName)
      || UNTRUSTED_FORWARDING_PREFIXES.some((prefix) => lowerName.startsWith(prefix))
      || lowerName === "sec-websocket-extensions"
    ) {
      continue;
    }
    result[lowerName] = value;
  }
  if (result.cookie !== undefined) {
    result.cookie = gameCookies(result.cookie);
    if (result.cookie === undefined) delete result.cookie;
  }
  result[PROXY_HOP_HEADER] = "1";
  // Always tell the game exactly where this request ends. Node sends a GET, DELETE
  // or OPTIONS body bare unless it is given framing, and the game would then read
  // that body as the next request on a connection shared by every player.
  delete result["content-length"];
  if (upgrade) {
    // No body is forwarded with an upgrade, so none may be announced either.
    result.connection = "Upgrade";
    result.upgrade = headers.upgrade;
  } else if (headers["transfer-encoding"] !== undefined) {
    result["transfer-encoding"] = "chunked";
  } else if (headers["content-length"] !== undefined) {
    result["content-length"] = headers["content-length"];
  }
  return result;
}

function proxyResponseHeaders(headers, upgrade = false) {
  const connectionNames = connectionHeaderNames(headers);
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (value === undefined) {
      continue;
    }
    const hopByHop = HOP_BY_HOP_HEADERS.has(lowerName) || connectionNames.has(lowerName);
    const requiredUpgradeHeader = upgrade && (lowerName === "connection" || lowerName === "upgrade");
    if ((hopByHop && !requiredUpgradeHeader) || WITHHELD_RESPONSE_HEADERS.has(lowerName)) {
      continue;
    }
    result[lowerName] = value;
  }
  return result;
}

function sendJson(response, status, body, method = "GET") {
  const content = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(content),
    "cache-control": "no-store",
  });
  response.end(method === "HEAD" ? undefined : content);
}

/**
 * Ends an upgrade connection with a final answer. HTTP timeouts no longer apply to
 * it, so a client that never hangs up is disconnected after a moment to read it.
 */
export function endSocket(socket, answer) {
  socket.end(answer);
  socket.resume();
  const timer = setTimeout(() => socket.destroy(), 2_000);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
}

// People see a page that leads back to the library; a game's own requests get JSON.
function sendNoGame(request, response, status, error) {
  if (wantsPage(request)) sendPage(request, response, status, NO_GAME_PAGE);
  else sendJson(response, status, { error }, request.method);
}

function sendSocketResponse(socket, status, reason, body = "") {
  if (socket.destroyed) {
    return;
  }
  const content = Buffer.from(body);
  endSocket(
    socket,
    `HTTP/1.1 ${status} ${reason}\r\n`
      + "Connection: close\r\n"
      + "Content-Type: application/json; charset=utf-8\r\n"
      + `Content-Length: ${content.length}\r\n\r\n`
      + body,
  );
}

function writeUpgradeHead(socket, response) {
  const headers = proxyResponseHeaders(response.headers, true);
  const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage ?? "Switching Protocols"}`];
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      lines.push(`${name}: ${item}`);
    }
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
}

/**
 * Drops a visitor of the player surface who leaves a live connection unread. New
 * messages keep such a connection from ever looking silent, and the game's unsent
 * messages to that visitor would pile up in its memory. Call it after piping
 * `source` into `target`.
 */
function limitUnread(source, target, visit, drop) {
  if (!visit) return;
  let unread = null;
  const caughtUp = () => { clearTimeout(unread); unread = null; };
  source.on("data", () => {
    if (unread !== null || !target.writableNeedDrain) return;
    unread = setTimeout(() => {
      visit.report("player.unread-connection");
      drop();
    }, visit.limits.stalledDownloadMs);
  });
  target.on("drain", caughtUp).once("close", caughtUp);
}

/**
 * Releases the runtime reference once the backend connection is established, or
 * when connecting fails. Backend requests use the shared keep-alive agent, so the
 * socket outlives the request: listeners must not outlive the connect/error race
 * they cover, or every proxied request would leave one behind on a pooled socket.
 */
function releaseWhenConnected(backendSocket, release) {
  if (!backendSocket.connecting) {
    queueMicrotask(release);
    return;
  }
  const settle = () => {
    backendSocket.off("connect", settle);
    backendSocket.off("error", settle);
    release();
  };
  backendSocket.once("connect", settle);
  backendSocket.once("error", settle);
}

export function createGameProxy({ configPath, loadLibrary, supervisor, metrics = null }) {
  const upgraded = new Set();
  if (typeof loadLibrary !== "function") {
    throw new TypeError("loadLibrary must be a function");
  }
  if (!supervisor || typeof supervisor.acquireActiveRuntime !== "function") {
    throw new TypeError("supervisor.acquireActiveRuntime must be a function");
  }

  /**
   * What an open page of a game that cannot be reached may be told: "empty", "other",
   * or undefined while its own game is starting, stopping or running.
   */
  function tableWithout(gameId) {
    const active = supervisor.getActiveRuntime();
    const alive = ["starting", "running"].includes(active?.status);
    if (active?.gameId === gameId) return alive || active.status === "stopping" ? undefined : "empty";
    return alive ? "other" : "empty";
  }

  async function resolveTarget(route) {
    // Another game's broken manifest must not refuse players of the running game, so
    // that game is checked first, by the config and its own manifest alone. Whatever
    // does not lead to it is judged by the whole library, like any other request.
    const onlyRoot = supervisor.getRunningRoot?.(route.gameId);
    if (onlyRoot !== undefined) {
      const target = findTarget(await loadLibrary(configPath, { onlyRoot }), route);
      if (target.kind === "target") return target;
    }
    return findTarget(await loadLibrary(configPath), route);
  }

  // The supervisor compares folder, id and command with what it started.
  function findTarget(library, route) {
    const game = library.find((candidate) => candidate.manifest.id === route.gameId);
    if (game === undefined) {
      return { kind: "not-found" };
    }
    const runtime = supervisor.acquireActiveRuntime(game);
    if (runtime === null) {
      return { kind: "unavailable" };
    }
    return { kind: "target", runtime };
  }

  // `visit` carries the player surface's limits; the LAN surface passes none.
  async function handleHttp(request, response, route, visit) {
    if (route.kind !== "game") {
      visit?.invalid(route.kind === "reserved" ? "player.reserved-route" : "player.invalid-route");
      sendJson(response, route.kind === "invalid" ? 400 : 404, {
        error: route.kind === "invalid" ? "INVALID_GAME_ROUTE" : "NOT_FOUND",
      }, request.method);
      return;
    }
    if (route.canonicalRootLocation !== undefined) {
      response.writeHead(308, { location: route.canonicalRootLocation });
      response.end();
      return;
    }

    if (visit && Number(request.headers["content-length"] ?? 0) > visit.limits.bodyBytes) {
      visit.report("player.body-size");
      response.setHeader("connection", "close");
      sendJson(response, 413, { error: "REQUEST_TOO_LARGE" }, request.method);
      return;
    }

    let backendRequest;
    let backendResponse;
    let downstreamClosed = false;
    let refused = false;
    let releaseTarget = () => undefined;
    const cancelUpstream = () => {
      backendResponse?.destroy();
      backendRequest?.destroy();
      releaseTarget();
    };
    // A complete incoming request can still have a disconnected response. This
    // listener must exist before asynchronous target resolution begins.
    response.once("close", () => {
      downstreamClosed = true;
      cancelUpstream();
    });
    request.once("aborted", () => {
      downstreamClosed = true;
      cancelUpstream();
    });

    const target = await resolveTarget(route);
    if (downstreamClosed || response.destroyed) {
      if (target.kind === "target") {
        target.runtime.release();
      }
      return;
    }
    if (target.kind === "not-found") {
      visit?.invalid("player.invalid-route");
      sendNoGame(request, response, 404, "NOT_FOUND");
      return;
    }
    if (target.kind === "unavailable") {
      const table = tableWithout(route.gameId);
      if (table !== undefined) response.setHeader(TABLE_HEADER, table);
      sendNoGame(request, response, 503, "GAME_UNAVAILABLE");
      return;
    }
    releaseTarget = target.runtime.release;
    const answered = metrics?.gameRequest(route.gameId, route.backendPath);

    try {
      backendRequest = httpRequest({
        host: target.runtime.host,
        port: target.runtime.port,
        socketPath: target.runtime.socketPath,
        method: request.method,
        path: route.backendPath,
        headers: proxyRequestHeaders(request.headers, false),
      });
    } catch {
      releaseTarget();
      sendJson(response, 400, { error: "INVALID_GAME_ROUTE" }, request.method);
      return;
    }

    const refuse = (status, code) => {
      refused = true;
      request.unpipe(backendRequest);
      if (response.headersSent) {
        response.destroy();
      } else {
        response.setHeader("connection", "close");
        sendJson(response, status, { error: code }, request.method);
      }
      cancelUpstream();
    };

    backendRequest.once("socket", (backendSocket) => {
      releaseWhenConnected(backendSocket, releaseTarget);
    });

    backendRequest.once("response", (incomingResponse) => {
      backendResponse = incomingResponse;
      if (downstreamClosed || response.destroyed) {
        backendResponse.destroy();
        return;
      }
      const eventStream = /^\s*text\/event-stream/i.test(backendResponse.headers["content-type"] ?? "");
      if (visit && !eventStream) response.setTimeout(visit.limits.stalledDownloadMs);
      if (visit && eventStream) {
        const releaseStream = visit.openStream();
        if (releaseStream === null) {
          refuse(429, "TOO_MANY_CONNECTIONS");
          return;
        }
        response.once("close", releaseStream);
      }
      try {
        // Nobody asked to switch protocols, yet writeHead would pass a 101 on.
        if (backendResponse.statusCode === 101) throw new Error("Unrequested protocol switch");
        response.writeHead(
          backendResponse.statusCode ?? 502,
          proxyResponseHeaders(backendResponse.headers),
        );
      } catch {
        // For example a status below 100. Thrown here, it would end Nexus itself.
        refuse(502, "GAME_UNAVAILABLE");
        return;
      }
      backendResponse.pipe(response);
      if (eventStream) metrics?.openLive(response);
      else answered?.(response.statusCode, backendResponse.headers, backendResponse);
      if (eventStream) limitUnread(backendResponse, response, visit, () => response.destroy());
      const destroyDownstream = () => {
        if (!response.destroyed) {
          response.destroy();
        }
      };
      backendResponse.once("aborted", destroyDownstream);
      backendResponse.once("error", destroyDownstream);
      backendResponse.once("close", () => {
        if (!backendResponse.complete) {
          destroyDownstream();
        }
      });
    });
    const failBackend = () => {
      releaseTarget();
      if (downstreamClosed || refused || response.destroyed) {
        return;
      }
      if (!response.headersSent) {
        refused = true; // answered: the "close" that follows an error must not undo it
        sendNoGame(request, response, 502, "GAME_UNAVAILABLE");
      } else {
        response.destroy();
      }
    };
    backendRequest.once("error", failBackend);
    // An unrequested protocol switch closes the request without an error or response.
    backendRequest.once("close", () => { if (backendResponse === undefined) failBackend(); });
    if (downstreamClosed || response.destroyed) {
      releaseTarget();
      backendRequest.destroy();
      return;
    }
    if (visit) {
      // Content-Length was checked above; a chunked body is counted as it arrives.
      let received = 0;
      request.on("data", (chunk) => {
        received += chunk.length;
        if (received > visit.limits.bodyBytes && !refused) {
          visit.report("player.body-size");
          refuse(413, "REQUEST_TOO_LARGE");
        }
      });
    }
    request.pipe(backendRequest);
  }

  async function handleUpgrade(request, socket, head, route, visit) {
    let backendRequest;
    let backendResponse;
    let backendSocket;
    let releaseTarget = () => undefined;
    let cancelled = false;
    const cancelUpstream = () => {
      cancelled = true;
      backendResponse?.destroy();
      backendSocket?.destroy();
      backendRequest?.destroy();
      releaseTarget();
    };
    socket.on("error", () => {
      cancelUpstream();
      socket.destroy();
    });
    socket.pause();
    const dropUnread = () => {
      cancelUpstream();
      socket.destroy();
    };
    const connection = { socket, cancelUpstream };
    upgraded.add(connection);
    socket.once("close", () => {
      upgraded.delete(connection);
      cancelUpstream();
    });
    if (route.kind !== "game") {
      visit?.invalid(route.kind === "reserved" ? "player.reserved-route" : "player.invalid-route");
      sendSocketResponse(
        socket,
        route.kind === "invalid" ? 400 : 404,
        route.kind === "invalid" ? "Bad Request" : "Not Found",
        JSON.stringify({ error: route.kind === "invalid" ? "INVALID_GAME_ROUTE" : "NOT_FOUND" }),
      );
      return;
    }

    let target;
    try {
      target = await resolveTarget(route);
    } catch {
      sendSocketResponse(socket, 500, "Internal Server Error", JSON.stringify({ error: "INTERNAL_ERROR" }));
      return;
    }
    if (cancelled || socket.destroyed) {
      if (target.kind === "target") target.runtime.release();
      return;
    }
    if (target.kind === "not-found") {
      visit?.invalid("player.invalid-route");
      sendSocketResponse(socket, 404, "Not Found", JSON.stringify({ error: "NOT_FOUND" }));
      return;
    }
    if (target.kind === "unavailable") {
      sendSocketResponse(socket, 503, "Service Unavailable", JSON.stringify({ error: "GAME_UNAVAILABLE" }));
      return;
    }
    let released = false;
    releaseTarget = () => {
      if (released) return;
      released = true;
      target.runtime.release();
    };

    try {
      backendRequest = httpRequest({
        host: target.runtime.host,
        port: target.runtime.port,
        socketPath: target.runtime.socketPath,
        method: request.method,
        path: route.backendPath,
        headers: proxyRequestHeaders(request.headers, true),
        agent: false, // never share this connection with ordinary requests
      });
    } catch {
      releaseTarget();
      sendSocketResponse(socket, 400, "Bad Request", JSON.stringify({ error: "INVALID_GAME_ROUTE" }));
      return;
    }

    backendRequest.once("socket", (backendConnection) => {
      releaseWhenConnected(backendConnection, releaseTarget);
    });

    backendRequest.once("upgrade", (upgradeResponse, upgradeSocket, backendHead) => {
      backendResponse = upgradeResponse;
      backendSocket = upgradeSocket;
      backendSocket.on("error", () => {
        cancelUpstream();
        socket.destroy();
      });
      backendSocket.once("close", () => socket.destroy());
      if (socket.destroyed) {
        cancelUpstream();
        return;
      }
      writeUpgradeHead(socket, backendResponse);
      metrics?.openLive(socket);
      let fromClient = backendSocket;
      if (visit) {
        fromClient = new WebSocketGuard(visit.limits);
        fromClient.once("error", (error) => {
          visit.report(error.event);
          cancelUpstream();
          socket.destroy();
        });
        fromClient.pipe(backendSocket);
      }
      if (head.length > 0) {
        fromClient.write(head);
      }
      if (backendHead.length > 0) {
        socket.write(backendHead);
      }
      socket.pipe(fromClient);
      backendSocket.pipe(socket);
      limitUnread(backendSocket, socket, visit, dropUnread);
      socket.resume();
      backendSocket.resume();
    });
    backendRequest.once("response", (incomingResponse) => {
      backendResponse = incomingResponse;
      if (socket.destroyed) {
        backendResponse.destroy();
        return;
      }
      const status = backendResponse.statusCode ?? 502;
      const reason = backendResponse.statusMessage ?? "Bad Gateway";
      const headers = proxyResponseHeaders(backendResponse.headers);
      // The connector shares its connections between players, and this one ends here.
      const lines = [`HTTP/1.1 ${status} ${reason}`, "connection: close"];
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          lines.push(`${name}: ${item}`);
        }
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      backendResponse.pipe(socket);
      limitUnread(backendResponse, socket, visit, dropUnread);
      // Once the whole answer is sent, a visitor who never hangs up is disconnected.
      socket.once("finish", () => endSocket(socket));
      const destroySocket = () => {
        if (!socket.destroyed) {
          socket.destroy();
        }
      };
      backendResponse.once("aborted", destroySocket);
      backendResponse.once("error", destroySocket);
      backendResponse.once("close", () => {
        if (!backendResponse.complete) {
          destroySocket();
        }
      });
      socket.resume();
    });
    backendRequest.once("error", () => {
      releaseTarget();
      // Never a second answer behind one that has already begun.
      if (backendResponse !== undefined) socket.destroy();
      else if (!socket.destroyed) {
        sendSocketResponse(socket, 502, "Bad Gateway", JSON.stringify({ error: "GAME_UNAVAILABLE" }));
      }
    });
    if (socket.destroyed) {
      releaseTarget();
      backendRequest.destroy();
      return;
    }
    backendRequest.end();
  }

  function closeUpgraded() {
    for (const { socket, cancelUpstream } of upgraded) {
      cancelUpstream();
      socket.destroy();
    }
  }

  return Object.freeze({ handleHttp, handleUpgrade, closeUpgraded });
}
