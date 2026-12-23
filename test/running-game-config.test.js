import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadLibrary } from "../src/registry.js";
import { RuntimeSupervisor } from "../src/runtime/supervisor.js";
import { createNexusServer } from "../src/server.js";

// Players of the running game depend on the config and on that game's own manifest
// only. Everything that would have refused them for either reason still does, and
// the game list and Start still fail on any broken manifest.
const fixtureServer = fileURLToPath(new URL("../fixtures/runtime-game/server.mjs", import.meta.url));
const playerOrigin = "https://play.nexus.test";
const manifestOf = (id, { args = [], ...rest } = {}) => ({
  schema: 3, id, name: id, players: { min: 1, max: 4 }, capabilities: { tvLess: true },
  runtime: { command: process.execPath, args: [fixtureServer, ...args] }, ...rest,
});

async function setup(t, { runningPath = "running" } = {}) {
  t.mock.method(console, "error", () => undefined);
  const root = await mkdtemp(join(tmpdir(), "nexus-running-config-"));
  const configPath = join(root, "nexus.config.json");
  const folder = (name) => join(root, name);
  const setManifest = async (name, value) => {
    await mkdir(folder(name), { recursive: true });
    await writeFile(join(folder(name), "boardgame.json"), typeof value === "string" ? value : JSON.stringify(value));
  };
  const setConfig = (value) => writeFile(configPath, typeof value === "string" ? value : JSON.stringify(value));
  const listed = (...names) => setConfig({ games: names.map((path) => ({ path })) });
  // Folders of the test's own making only; the running game's manifest file is replaced, not its folder.
  const healthy = async () => {
    await rm(join(folder("other"), "boardgame.json"), { recursive: true, force: true });
    await setManifest("other", manifestOf("other"));
    await setManifest("running", manifestOf("running"));
    await listed("other", runningPath);
  };
  await healthy();
  if (runningPath !== "running") await symlink(folder("running"), folder(runningPath), "junction");
  const supervisor = new RuntimeSupervisor({ startupTimeoutMs: 5_000, pollIntervalMs: 20, stopGracePeriodMs: 500 });
  const servers = [];
  t.after(async () => {
    await supervisor.stop().catch(() => undefined);
    await Promise.all(servers.map((server) => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    })));
    await rm(root, { recursive: true, force: true });
  });
  await supervisor.start((await loadLibrary(configPath)).find((game) => game.manifest.id === "running"));

  async function surface(options, headers) {
    const server = createNexusServer(configPath, { supervisor, ...options });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const open = (path, extra = {}, method = "GET") => new Promise((resolve, reject) => {
      const request = httpRequest({ host: "127.0.0.1", port: server.address().port, method, path,
        headers: { ...headers, ...extra }, agent: false });
      request.once("response", (stream) => resolve({ status: stream.statusCode, stream }));
      request.once("upgrade", (response, stream, head) => {
        if (head.length > 0) stream.unshift(head);
        resolve({ status: response.statusCode, stream });
      });
      request.once("error", reject);
      request.setTimeout(5_000, () => request.destroy(new Error(`timed out: ${path}`)));
      request.end();
    });
    const json = async (path, extra, method) => {
      const { status, stream } = await open(path, extra, method);
      let body = "";
      for await (const chunk of stream) body += chunk;
      return { status, body: JSON.parse(body) };
    };
    const socket = (id) => open(`/games/${id}/socket`, { connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" });
    return { open, json, socket };
  }
  const surfaces = {
    lan: await surface({}, {}),
    player: await surface({ surface: "player", origin: playerOrigin }, { host: "play.nexus.test", origin: playerOrigin }),
  };
  /** Statuses of a page, a stream and a WebSocket on both surfaces. */
  const statuses = async (id = "running") => {
    const result = [];
    for (const { open, socket } of Object.values(surfaces)) {
      for (const answer of [await open(`/games/${id}/api/echo`), await open(`/games/${id}/events`), await socket(id)]) {
        result.push(answer.status);
        answer.stream.on("error", () => undefined).destroy();
      }
    }
    return result;
  };
  const served = async (label) => assert.deepEqual(await statuses(), [200, 200, 101, 200, 200, 101], label);
  const refused = async (status, label, id) => assert.deepEqual(await statuses(id), Array(6).fill(status), label);
  return { folder, setManifest, setConfig, listed, healthy, supervisor, surfaces, served, refused };
}

async function nextText(stream) {
  const [chunk] = await once(stream, "data", { signal: AbortSignal.timeout(2_000) });
  return chunk.toString();
}

// One masked text frame, as a browser sends it, with an all-zero mask.
const frame = (text) => Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);

const BROKEN_OTHERS = {
  "invalid JSON": (f) => f.setManifest("other", "{"),
  "an old schema": (f) => f.setManifest("other", { ...manifestOf("other"), schema: 2 }),
  "a missing manifest": (f) => rm(join(f.folder("other"), "boardgame.json")),
  "a missing folder": (f) => f.listed("not-here", "running"),
  "a folder instead of a manifest": async (f) => {
    await rm(join(f.folder("other"), "boardgame.json"));
    await mkdir(join(f.folder("other"), "boardgame.json"));
  },
  "the running game's id": (f) => f.setManifest("other", manifestOf("running")),
  "the running game's id, listed after it": async (f) => {
    await f.setManifest("other", manifestOf("running", { args: ["--second"] }));
    await f.listed("running", "other");
  },
};

test("another game's broken manifest does not refuse players of the running game", async (t) => {
  const f = await setup(t);
  const { lan, player } = f.surfaces;
  const active = f.supervisor.getActiveRuntime();
  await f.served("healthy library");
  const held = [];
  for (const { open, socket } of [lan, player]) {
    const events = (await open("/games/running/events")).stream;
    const live = (await socket("running")).stream;
    for (const stream of [events, live]) stream.on("error", () => undefined);
    await nextText(live);
    held.push({ events, live });
  }
  t.after(() => held.forEach(({ events, live }) => { events.destroy(); live.destroy(); }));

  for (const [label, breakOther] of Object.entries(BROKEN_OTHERS)) {
    await breakOther(f);
    await f.served(label);
    for (const [index, { events, live }] of held.entries()) {
      live.write(frame(label));
      assert.match(await nextText(live), new RegExp(`"received":"${label}"`), `open WebSocket ${index}: ${label}`);
      assert.match(await nextText(events), /heartbeat|connected/, `open stream ${index}: ${label}`);
    }
    // The fault stays visible to the host, and nothing can be started past it.
    for (const { json } of [lan, player]) assert.equal((await json("/api/games")).status, 500, label);
    for (const id of ["running", "other"]) {
      const start = await lan.json(`/api/games/${id}/start`, { "x-nexus-action": "1",
        "x-nexus-active-game": "running", "x-nexus-runtime-revision": active.revision }, "POST");
      assert.deepEqual(start, { status: 503, body: { error: "LIFECYCLE_FAILED" } }, label);
    }
    // Only the running game is excused; every other address is answered as before.
    await f.refused(500, `${label}: another game`, "other");
    await f.refused(500, `${label}: an unknown game`, "nobody");
    await f.healthy();
    await f.served(`${label}, repaired`);
    assert.equal((await lan.json("/api/games")).status, 200, `${label}, repaired`);
  }
  assert.deepEqual(f.supervisor.getActiveRuntime(), active, "the game was never restarted");

  // Without a running game there is nothing to excuse.
  await f.supervisor.stop();
  await f.refused(503, "stopped");
  await f.setManifest("other", "{");
  await f.refused(500, "stopped, with a broken neighbour");
});

const REFUSED = {
  "config is not JSON": [500, (f) => f.setConfig("{")],
  "config has no game list": [500, (f) => f.setConfig({})],
  "config has an entry without a path": [500, (f) => f.setConfig({ games: [{ path: "running" }, {}] })],
  "config has an invalid public origin": [500, (f) => f.setConfig({ publicOrigin: "nowhere", games: [{ path: "running" }] })],
  "the game's folder is listed twice": [500, (f) => f.listed("running", "./running/")],
  "its manifest is not JSON": [500, (f) => f.setManifest("running", "{")],
  "its manifest has an old schema": [500, (f) => f.setManifest("running", { ...manifestOf("running"), schema: 2 })],
  "its manifest is missing": [500, (f) => rm(join(f.folder("running"), "boardgame.json"))],
  "config is missing": [404, (f) => rm(join(f.folder("."), "nexus.config.json"))],
  "the game is no longer listed": [404, (f) => f.listed("other"), "other"],
  "its id changed": [404, (f) => f.setManifest("running", manifestOf("renamed")), "other"],
  "its command changed": [503, (f) => f.setManifest("running", manifestOf("running", { runtime: { command: "other-node", args: [fixtureServer] } })), "other"],
  "its arguments changed": [503, (f) => f.setManifest("running", manifestOf("running", { args: ["--new"] })), "other"],
  "another folder holds the game now": [503, async (f) => {
    await f.setManifest("moved", manifestOf("running"));
    await f.listed("other", "moved");
  }, "other"],
  "its id moved to another listed folder": [503, async (f) => {
    await f.setManifest("running", manifestOf("renamed"));
    await f.setManifest("moved", manifestOf("running"));
    await f.listed("other", "running", "moved");
  }, "other"],
};

test("a broken config or a changed running game still refuses its players", async (t) => {
  const f = await setup(t);
  for (const [label, [status, change, neighbour]] of Object.entries(REFUSED)) {
    await change(f);
    await f.refused(status, label);
    if (neighbour !== undefined) {
      await f.setManifest(neighbour, "{");
      await f.refused(500, `${label}, beside a broken neighbour`);
    }
    await f.healthy();
    await f.served(`${label}, repaired`);
  }
});

test("a swapped folder link is judged by the manifest it now leads to", async (t) => {
  const f = await setup(t, { runningPath: "link" });
  const swap = async (name, manifest) => {
    if (manifest !== undefined) await f.setManifest(name, manifest);
    await rm(f.folder("link"), { force: true, recursive: true });
    await symlink(f.folder(name), f.folder("link"), "junction");
  };
  await f.setManifest("other", "{");
  await f.served("started through a link");
  await swap("changed", manifestOf("running", { args: ["--new"] }));
  await f.refused(500, "another command, broken neighbour");
  await swap("broken", "{");
  await f.refused(500, "a broken manifest, broken neighbour");
  await f.setManifest("other", manifestOf("other"));
  await swap("changed");
  await f.refused(503, "another command");
  await swap("renamed", manifestOf("renamed"));
  await f.refused(404, "another id");
  // As before this change: an equal manifest under the listed path is the same game,
  // and players still reach the process that was started, not the new folder.
  await swap("same", manifestOf("running", { name: "New files" }));
  await f.served("an equal manifest");
  await swap("running");
  await f.served("linked back");
});
