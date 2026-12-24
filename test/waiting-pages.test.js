// The pages a friend waits on: they look again by themselves, for as long as it takes.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPlayerAccess } from "../src/player-access.js";
import { PLAYER_LIMITS, createPlayerLimits } from "../src/player-limits.js";
import { createNexusServer } from "../src/server.js";

const origin = "https://play.nexus.test";

async function playerSite(t) {
  const root = await mkdtemp(join(tmpdir(), "nexus-waiting-"));
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: fileURLToPath(new URL("../fixtures/runtime-game/", import.meta.url)) }] }));
  const playerAccess = createPlayerAccess();
  const server = createNexusServer(configPath, { surface: "player", origin, playerAccess,
    supervisor: { getActiveRuntime: () => null, getState: () => ({ status: "configured" }), acquireActiveRuntime: () => null } });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    await new Promise((done) => { server.closeAllConnections(); server.close(done); });
    await rm(root, { recursive: true, force: true });
  });
  const open = (path) => new Promise((done, fail) => request({ host: "127.0.0.1", port: server.address().port, path, agent: false,
    headers: { host: "play.nexus.test", accept: "text/html,*/*", "cf-connecting-ip": "203.0.113.9" } }, async (response) => {
    let body = "";
    for await (const chunk of response) body += chunk;
    done({ status: response.statusCode, headers: response.headers, body });
  }).once("error", fail).end());
  return { playerAccess, open };
}

// No address in it: the browser then reloads the one it is on, with its `?room=`.
const looksAgain = /<meta http-equiv="refresh" content="10">/;

test("the closed page and the missing game's page look again by themselves, at the same address", async (t) => {
  const { playerAccess, open } = await playerSite(t);
  const closed = await open("/games/runtime-fixture/?room=ABCD");
  assert.deepEqual([closed.status, closed.headers["x-nexus-table"], closed.headers["retry-after"], closed.headers["cache-control"]],
    [503, "closed", "30", "no-store"]);
  assert.match(closed.body, looksAgain);
  assert.match(closed.body, /<title>Tabletop Nexus<\/title>/, "chat apps may show the title");
  assert.match(closed.body, /opens by itself/);
  assert.doesNotMatch(closed.body, /reload|<script|ABCD/i);

  playerAccess.open();
  const missing = await open("/games/runtime-fixture/?room=ABCD");
  assert.deepEqual([missing.status, missing.headers["x-nexus-table"], missing.headers["cache-control"]], [503, "empty", "no-store"]);
  assert.match(missing.body, looksAgain);
  assert.match(missing.body, /not on the table/);
  assert.doesNotMatch(missing.body, /<script|ABCD/i);
});

test("eight friends waiting behind one home address keep their allowance for the game", () => {
  let time = 0;
  const events = [];
  const limits = createPlayerLimits({ now: () => time, report: (event) => events.push(event) });
  const home = { headers: { "cf-connecting-ip": "203.0.113.9" } };
  const visit = () => { const admitted = limits.admit(home); admitted?.release(); return admitted; };
  // Three hours, at the worst price a waiting page can have: that of a game Nexus does not know.
  for (; time < 3 * 3_600_000; time += 10_000) {
    for (let friend = 0; friend < 8; friend += 1) visit().invalid("player.invalid-route");
  }
  assert.ok(events.every((event) => event === "player.invalid-route"), "nobody was refused while waiting");
  let files = 0;
  while (files < PLAYER_LIMITS.requestBurst && visit() !== null) files += 1;
  assert.equal(files, PLAYER_LIMITS.requestBurst, "the whole allowance is there when the game opens");
});
