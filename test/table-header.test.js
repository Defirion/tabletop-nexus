// What a page that is still open can learn from Nexus once its game left the table.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPlayerAccess } from "../src/player-access.js";
import { createNexusServer } from "../src/server.js";

const origin = "https://play.nexus.test";

/** Nexus with one game in the library; `active` is what its supervisor reports. */
async function table(t, { surface = "player", active = null, game = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), "nexus-table-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const listen = async (server) => {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
    return server.address().port;
  };
  const gamePort = game === null ? null : await listen(createServer(game));
  const state = { active, access: createPlayerAccess() };
  state.access.open();
  const port = await listen(createNexusServer(configPath, {
    ...(surface === "lan" ? {} : { surface, origin, playerAccess: state.access }),
    supervisor: {
      getActiveRuntime: () => state.active, getState: () => ({ status: "configured" }),
      acquireActiveRuntime: () => gamePort === null ? null : { host: "127.0.0.1", port: gamePort, release() {} },
    },
  }));
  const ask = async (path = "/games/runtime-fixture/", method = "HEAD") => {
    const { request } = await import("node:http");
    return new Promise((done, fail) => request({ host: "127.0.0.1", port, path, method, agent: false, headers: { host: "play.nexus.test" } }, (response) => {
      response.resume();
      done([response.statusCode, response.headers["x-nexus-table"]]);
    }).once("error", fail).end());
  };
  return { state, ask };
}

test("an open page learns that its game left the table, and whether another one is on it", async (t) => {
  for (const surface of ["player", "lan"]) {
    const { state, ask } = await table(t, { surface });
    for (const method of ["HEAD", "GET"]) assert.deepEqual(await ask(undefined, method), [503, "empty"], surface);
    for (const status of ["starting", "running"]) {
      state.active = { gameId: "other-game", status };
      assert.deepEqual(await ask(), [503, "other"], `${surface} ${status}`);
    }
    // Left behind and being cleaned up: nobody can play it.
    for (const gameId of ["other-game", "runtime-fixture"]) {
      state.active = { gameId, status: "failed" };
      assert.deepEqual(await ask(), [503, "empty"], `${surface} ${gameId}`);
    }
  }
});

test("a game that is starting, stopping or restarting is not called gone", async (t) => {
  const { state, ask } = await table(t);
  for (const status of ["starting", "running", "stopping"]) {
    state.active = { gameId: "runtime-fixture", status };
    assert.deepEqual(await ask(), [503, undefined], status);
  }
});

test("a closed player site says only that it is closed, whatever is asked", async (t) => {
  const { state, ask } = await table(t, { active: { gameId: "other-game", status: "running" } });
  state.access.close();
  for (const path of ["/games/runtime-fixture/", "/games/unknown/", "/"]) assert.deepEqual(await ask(path), [503, "closed"], path);
});

test("only Nexus says it: never for an unknown game, a broken one, or on a game's own word", async (t) => {
  const { ask } = await table(t);
  assert.deepEqual(await ask("/games/unknown/"), [404, undefined]);
  const broken = await table(t, { game: (request) => request.socket.destroy() });
  assert.deepEqual(await broken.ask(), [502, undefined]);
  const lying = await table(t, { game: (_request, response) => response.writeHead(503, { "X-Nexus-Table": "empty" }).end() });
  assert.deepEqual(await lying.ask(), [503, undefined]);
});
