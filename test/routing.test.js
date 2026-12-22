import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, globalAgent, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadLibrary } from "../src/registry.js";
import { verifyPublicGameCompatibility } from "../src/game-compatibility.js";
import { RuntimeSupervisor } from "../src/runtime/supervisor.js";
import { createNexusServer } from "../src/server.js";
import { createGameProxy, parsePublicGameRoute } from "../src/game-proxy.js";

const fixtureRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "runtime-game",
);

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  if (!server.listening) {
    return;
  }
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function startRoutingFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nexus-routing-"));
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fixtureRoot }] }));
  const [game] = await loadLibrary(configPath);
  const supervisor = new RuntimeSupervisor({
    startupTimeoutMs: 3_000,
    pollIntervalMs: 20,
    requestTimeoutMs: 200,
    stopGracePeriodMs: 500,
  });
  await supervisor.start(game);
  const server = createNexusServer(configPath, { supervisor });
  const origin = await listen(server);

  t.after(async () => {
    await close(server);
    await supervisor.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  return { origin, supervisor };
}

function rawGet(origin, path) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: url.hostname,
      port: url.port,
      method: "GET",
      path,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("error", reject);
    request.end();
  });
}

async function waitForStreamCount(origin, expected) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${origin}/games/runtime-fixture/stream-state`);
    const state = await response.json();
    if (state.activeStreams === expected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`stream count did not become ${expected}`);
}

async function waitForDelayedHeaders(origin, expected) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${origin}/games/runtime-fixture/stream-state`);
    const state = await response.json();
    if (state.delayedHeaders === expected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`delayed-header count did not become ${expected}`);
}

function requestThatMustClose(origin, path, expectedBody, headers = {}) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: url.hostname,
      port: url.port,
      path,
      headers,
    });
    const timeout = setTimeout(() => {
      request.destroy();
      reject(new Error(`timed out waiting for ${path} to close`));
    }, 1_000);
    request.once("response", (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk.toString("utf8"); });
      const assertPartialResponse = () => {
        assert.equal(response.statusCode, 200);
        assert.match(body, expectedBody);
      };
      response.once("end", () => {
        clearTimeout(timeout);
        reject(new Error(`${path} unexpectedly completed`));
      });
      response.once("aborted", () => {
        clearTimeout(timeout);
        assertPartialResponse();
        resolve();
      });
      response.once("error", () => {
        clearTimeout(timeout);
        assertPartialResponse();
        resolve();
      });
    });
    request.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    request.end();
  });
}

test("single-port HTTP routing strips BASE_PATH and preserves ordinary game routes", async (t) => {
  const { origin, supervisor } = await startRoutingFixture(t);
  const active = supervisor.getActiveRuntime();

  const rootResponse = await fetch(`${origin}/games/runtime-fixture/`);
  assert.equal(rootResponse.status, 200);
  assert.deepEqual(await rootResponse.json(), {
    host: active.host,
    port: active.port,
    basePath: "/games/runtime-fixture",
    method: "GET",
    url: "/",
    forwarded: null,
    xForwardedFor: null,
    xForwardedPrefix: null,
    xForwardedPort: null,
    body: "",
  });

  const apiResponse = await fetch(`${origin}/games/runtime-fixture/api/echo?room=blue`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      forwarded: "for=attacker.example",
      "x-forwarded-for": "203.0.113.4",
      "x-forwarded-prefix": "/attacker",
      "x-forwarded-port": "443",
    },
    body: JSON.stringify({ move: "north" }),
  });
  assert.equal(apiResponse.status, 200);
  const api = await apiResponse.json();
  assert.equal(api.method, "POST");
  assert.equal(api.url, "/api/echo?room=blue");
  assert.equal(api.forwarded, null);
  assert.equal(api.xForwardedFor, null);
  assert.equal(api.xForwardedPrefix, null);
  assert.equal(api.xForwardedPort, null);
  assert.equal(api.body, JSON.stringify({ move: "north" }));

  for (const path of ["__nexusx/status", "__nexus-status"]) {
    const response = await fetch(`${origin}/games/runtime-fixture/${path}`);
    assert.equal(response.status, 200, `${path} must remain game-owned`);
    assert.equal((await response.json()).url, `/${path}`);
  }

  assert.equal((await fetch(`${origin}/games/not-registered/`)).status, 404);
});

test("client-supplied attribution and URL-override headers never reach a game over HTTP or WebSocket", async (t) => {
  const seen = [];
  const backend = createServer((request, response) => { seen.push(request.headers); response.end("ok"); });
  backend.on("upgrade", (request, socket) => {
    seen.push(request.headers);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  const { port } = new URL(await listen(backend));
  t.after(() => close(backend));
  const proxy = createGameProxy({
    configPath: "unused",
    loadLibrary: async () => [{ manifest: { id: "game" } }],
    supervisor: { acquireActiveRuntime: () => ({ host: "127.0.0.1", port: Number(port), release() {} }) },
  });
  const front = createServer((request, response) => proxy.handleHttp(request, response, parsePublicGameRoute(request.url)));
  front.on("upgrade", (request, socket, head) => proxy.handleUpgrade(request, socket, head, parsePublicGameRoute(request.url)));
  const origin = await listen(front);
  t.after(() => close(front));

  const spoofed = Object.fromEntries([
    "Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Original-Forwarded-For", "X-Real-IP", "X-Client-IP",
    "X-Cluster-Client-IP", "True-Client-IP", "CF-Connecting-IP", "CF-Connecting-IPv6", "CF-Pseudo-IPv4",
    "CF-IPCountry", "CF-Visitor", "CF-Ray", "X-Original-URL", "X-Rewrite-URL",
  ].map((name) => [name, "spoofed"]));
  const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  for (const extra of [{}, upgrade]) {
    await new Promise((resolve, reject) => {
      const request = httpRequest(`${origin}/games/game/`, { agent: false,
        headers: { ...spoofed, "x-real-ipx": "kept", "x-game-token": "kept", cookie: "seat=1", ...extra } }, (response) => {
        response.resume();
        response.once("end", resolve);
      });
      request.once("error", reject);
      request.end();
    });
  }
  assert.equal(seen.length, 2);
  for (const headers of seen) {
    assert.equal(Object.values(headers).includes("spoofed"), false, JSON.stringify(headers));
    assert.equal(headers["x-game-token"], "kept");
    assert.equal(headers["x-real-ipx"], "kept");
    assert.equal(headers.cookie, "seat=1");
  }
  assert.equal(seen[1].upgrade, "websocket");
});

test("proxied requests leave no listeners behind on pooled backend sockets", async (t) => {
  const { origin } = await startRoutingFixture(t);
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning);
  process.on("warning", onWarning);
  t.after(() => process.off("warning", onWarning));

  const pooledSockets = () => Object.values(globalAgent.freeSockets).flat();
  const pooledErrorListeners = () => Math.max(
    0,
    ...pooledSockets().map((socket) => socket.listenerCount("error")),
  );

  await rawGet(origin, "/games/runtime-fixture/");
  const poolDeadline = Date.now() + 1_000;
  while (pooledSockets().length === 0 && Date.now() < poolDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(pooledSockets().length > 0, "expected the backend connection to be pooled for reuse");
  const afterFirst = pooledErrorListeners();

  // More than Node's default MaxListeners (10), so a per-request leak is visible.
  for (let index = 0; index < 25; index += 1) {
    assert.equal((await rawGet(origin, `/games/runtime-fixture/api/echo?n=${index}`)).status, 200);
  }
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(
    pooledErrorListeners(),
    afterFirst,
    "pooled backend sockets accumulated listeners across proxied requests",
  );
  assert.deepEqual(
    warnings.filter((warning) => warning.name === "MaxListenersExceededWarning"),
    [],
  );
});

test("reusable public compatibility check verifies the landing and advertised board routes", async (t) => {
  const { origin } = await startRoutingFixture(t);
  const result = await verifyPublicGameCompatibility({
    origin,
    game: { manifest: {
      id: "runtime-fixture",
      capabilities: { tvLess: true, dedicatedDisplay: true },
    } },
  });
  assert.deepEqual(result, {
    playerLanding: {
      url: `${origin}/games/runtime-fixture/`,
      status: 200,
    },
    dedicatedDisplay: {
      url: `${origin}/games/runtime-fixture/board/`,
      status: 200,
    },
  });
});

test("reserved management namespace and ambiguous canonicalization variants never reach the runtime", async (t) => {
  const { origin, supervisor } = await startRoutingFixture(t);
  const routes = [
    ["/games/runtime-fixture/__nexus/status", 404],
    ["/games/runtime-fixture/__NEXUS/status", 404],
    ["/games/runtime-fixture/__Nexus/status", 404],
    ["/games/runtime-fixture/%5f%5fNe%58uS/status", 404],
    ["/games/runtime-fixture/%5F%5FNEXUS/status", 404],
    ["/games/runtime-fixture%2f__NeXuS/status", 400],
    ["/games/runtime-fixture/%255f%255fNexus/status", 400],
    ["/games/runtime-fixture/%2e/__nexus/status", 400],
    ["/games/runtime-fixture/safe/%2e%2e/__nexus/status", 400],
    ["/games/runtime-fixture//__nexus/status", 400],
    ["/games/runtime-fixture/%2f__nexus/status", 400],
    ["/games/runtime-fixture/__nexus%3Bv/status", 400],
    ["/games/runtime-fixture/.;v/__nexus/status", 400],
    ["/games/runtime-fixture/%2e%3bv/__nexus/status", 400],
    ["/games/runtime-fixture/..;v/__nexus/status", 400],
    ["/games/runtime-fixture/;v/__nexus/status", 400],
  ];

  for (const [path, expectedStatus] of routes) {
    const response = await rawGet(origin, path);
    assert.equal(response.status, expectedStatus, path);
    assert.equal(response.body.includes("launchToken"), false, path);
  }

  const active = supervisor.getActiveRuntime();
  const privateResponse = await fetch(`http://${active.host}:${active.port}/__nexus/status`);
  assert.equal(privateResponse.status, 200);
  const privateStatus = await privateResponse.json();
  assert.equal(privateStatus.schema, 2);
  assert.equal(privateStatus.ready, true);
  assert.equal(typeof privateStatus.launchToken, "string");
  assert.ok(privateStatus.launchToken.length > 0);
});

test("a reloaded game ID with a different installed identity is unavailable to the active runtime", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nexus-routing-reload-"));
  const configPath = join(root, "nexus.config.json");
  const replacementRoot = join(root, "replacement-game");
  await mkdir(replacementRoot);
  await writeFile(configPath, JSON.stringify({ games: [{ path: fixtureRoot }] }));
  const [runningGame] = await loadLibrary(configPath);
  const supervisor = new RuntimeSupervisor({
    startupTimeoutMs: 3_000,
    pollIntervalMs: 20,
    requestTimeoutMs: 200,
    stopGracePeriodMs: 500,
  });
  await supervisor.start(runningGame);
  const server = createNexusServer(configPath, { supervisor });
  const origin = await listen(server);

  t.after(async () => {
    await close(server);
    await supervisor.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(join(replacementRoot, "boardgame.json"), JSON.stringify({
    schema: 3,
    id: "runtime-fixture",
    name: "Replacement Fixture",
    players: { min: 1, max: 4 },
    capabilities: { tvLess: true },
    runtime: { command: process.execPath, args: [join(fixtureRoot, "server.mjs")] },
  }));
  await writeFile(configPath, JSON.stringify({ games: [{ path: replacementRoot }] }));

  const library = await fetch(`${origin}/api/games`);
  assert.equal(library.status, 200);
  assert.equal((await library.json()).games[0].name, "Replacement Fixture");
  assert.equal((await rawGet(origin, "/games/runtime-fixture/")).status, 503);
});

test("unknown manifest fields do not change an active runtime identity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nexus-routing-unknown-manifest-"));
  const configPath = join(root, "nexus.config.json");
  const gameRoot = join(root, "game");
  const manifestPath = join(gameRoot, "boardgame.json");
  const manifest = {
    schema: 3,
    id: "runtime-fixture",
    name: "Runtime Fixture",
    players: { min: 1, max: 4 },
    capabilities: { tvLess: true },
    runtime: { command: process.execPath, args: [join(fixtureRoot, "server.mjs")] },
    gameOwnedMetadata: { revision: 1 },
  };
  await mkdir(gameRoot);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(configPath, JSON.stringify({ games: [{ path: gameRoot }] }));
  const [runningGame] = await loadLibrary(configPath);
  const supervisor = new RuntimeSupervisor({
    startupTimeoutMs: 3_000,
    pollIntervalMs: 20,
    requestTimeoutMs: 200,
    stopGracePeriodMs: 500,
  });
  await supervisor.start(runningGame);
  const server = createNexusServer(configPath, { supervisor });
  const origin = await listen(server);

  t.after(async () => {
    await close(server);
    await supervisor.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  manifest.gameOwnedMetadata = { revision: 2, arbitrary: ["extension", "data"] };
  await writeFile(manifestPath, JSON.stringify(manifest));

  assert.equal((await rawGet(origin, "/games/runtime-fixture/")).status, 200);
  assert.equal(supervisor.getActiveRuntime().gameId, "runtime-fixture");
});

test("game mount root redirects to its trailing-slash canonical URL", async (t) => {
  const { origin } = await startRoutingFixture(t);
  const response = await fetch(`${origin}/games/runtime-fixture?room=blue`, { redirect: "manual" });
  assert.equal(response.status, 308);
  assert.equal(response.headers.get("location"), "/games/runtime-fixture/?room=blue");
});

test("path canonicalization preserves literal percent data but rejects encoded separators and aliases", async (t) => {
  const { origin } = await startRoutingFixture(t);
  const literalPercent = await rawGet(origin, "/games/runtime-fixture/api/100%25");
  assert.equal(literalPercent.status, 200);
  assert.equal(JSON.parse(literalPercent.body).url, "/api/100%25");
  for (const path of [
    "/games/%72untime-fixture/",
    "/games/runtime-fixture/api/a%2Fb",
    "/games/runtime-fixture/api/a%5Cb",
    "/games/runtime-fixture/api/a%252Fb",
  ]) {
    assert.equal((await rawGet(origin, path)).status, 400, path);
  }
});

test("SSE streams incrementally, clean up on disconnect, and reconnect through Nexus", async (t) => {
  const { origin } = await startRoutingFixture(t);

  async function connectAndCancel() {
    const response = await fetch(`${origin}/games/runtime-fixture/events`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/event-stream/);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const text = new TextDecoder().decode(first.value);
    assert.match(text, /data: connected/);
    await waitForStreamCount(origin, 1);
    await reader.cancel();
    await waitForStreamCount(origin, 0);
    return text;
  }

  const first = await connectAndCancel();
  const second = await connectAndCancel();
  assert.notEqual(first.match(/id: (\d+)/)?.[1], second.match(/id: (\d+)/)?.[1]);
});

test("disconnect before backend headers cancels the backend request", async (t) => {
  const { origin } = await startRoutingFixture(t);
  const url = new URL(origin);
  const request = httpRequest({ host: url.hostname, port: url.port, path: "/games/runtime-fixture/delayed-headers" });
  request.once("error", () => undefined);
  request.end();
  await waitForDelayedHeaders(origin, 1);
  request.destroy();
  await waitForDelayedHeaders(origin, 0);
});

test("incomplete backend HTTP and SSE responses close the public response", async (t) => {
  const { origin } = await startRoutingFixture(t);
  await requestThatMustClose(origin, "/games/runtime-fixture/partial-response", /short/);
  await requestThatMustClose(origin, "/games/runtime-fixture/partial-events", /data: connected/);
});

test("WebSocket upgrades proxy browser and runtime frames through the game route", async (t) => {
  const { origin } = await startRoutingFixture(t);
  const socketUrl = `${origin.replace(/^http/u, "ws")}/games/runtime-fixture/socket?room=green`;

  const messages = await new Promise((resolve, reject) => {
    const socket = new WebSocket(socketUrl);
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("timed out waiting for fixture WebSocket message"));
    }, 2_000);
    let initialMessage;
    socket.addEventListener("message", (event) => {
      if (initialMessage === undefined) {
        initialMessage = event.data;
        socket.send("browser-to-runtime");
        return;
      }
      clearTimeout(timeout);
      socket.close();
      resolve([initialMessage, event.data]);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("fixture WebSocket failed"));
    }, { once: true });
  });

  assert.deepEqual(JSON.parse(messages[0]), { url: "/socket?room=green" });
  assert.deepEqual(JSON.parse(messages[1]), { received: "browser-to-runtime" });

  for (const path of [
    "/games/not-registered/socket",
    "/games/runtime-fixture/__NeXuS/socket",
  ]) {
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(`${origin.replace(/^http/u, "ws")}${path}`);
      const timeout = setTimeout(() => {
        socket.close();
        reject(new Error(`timed out waiting for rejected WebSocket ${path}`));
      }, 2_000);
      socket.addEventListener("open", () => {
        clearTimeout(timeout);
        socket.close();
        reject(new Error(`unexpected WebSocket upgrade for ${path}`));
      }, { once: true });
      socket.addEventListener("error", () => {
        clearTimeout(timeout);
        resolve();
      }, { once: true });
    });
  }
});

test("incomplete HTTP rejection of a WebSocket upgrade closes the client socket", async (t) => {
  const { origin } = await startRoutingFixture(t);
  const url = new URL(origin);
  await new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname);
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("timed out waiting for incomplete upgrade rejection to close"));
    }, 1_000);
    let response = "";
    socket.on("data", (chunk) => { response += chunk.toString("utf8"); });
    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(timeout);
      assert.match(response, /^HTTP\/1\.1 503 /u);
      resolve();
    });
    socket.write(
      "GET /games/runtime-fixture/upgrade-partial-response HTTP/1.1\r\n"
      + "Host: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
    );
  });
});
