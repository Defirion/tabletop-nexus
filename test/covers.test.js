import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadCover, MAX_COVER_BYTES } from "../src/covers.js";
import { readPage } from "../src/library-check.js";
import { createPlayerAccess } from "../src/player-access.js";
import { parseManifest } from "../src/registry.js";
import { createNexusServer } from "../src/server.js";

const webp = Buffer.concat([Buffer.from("RIFF\x10\0\0\0WEBPVP8 ", "latin1"), Buffer.alloc(20, 1)]);
const manifest = (cover, id = "boxed") => ({ schema: 3, id, name: "Boxed", players: { min: 2, max: 4 },
  capabilities: { tvLess: true }, runtime: { command: "node", args: ["server.js"] }, ...(cover === undefined ? {} : { cover }) });

async function library(t, games) {
  const root = await mkdtemp(join(tmpdir(), "nexus-covers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const game of games) {
    await mkdir(join(root, game.id));
    await writeFile(join(root, game.id, "boardgame.json"), JSON.stringify(game));
  }
  const config = join(root, "nexus.config.json");
  await writeFile(config, JSON.stringify({ games: games.map(({ id }) => ({ path: `./${id}` })) }));
  return { root, config };
}

async function serve(t, config, options = {}) {
  const server = createNexusServer(config, options);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  return (path, headers = {}, method = "GET") => new Promise((done, fail) => {
    request({ host: "127.0.0.1", port: server.address().port, path, method, agent: false, headers }, async (response) => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      done({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
    }).once("error", fail).end();
  });
}

test("a cover is a relative picture path inside the game", () => {
  for (const cover of [undefined, "cover.webp", "art/box front.jpg", "a/b-c/d_1.PNG"]) assert.doesNotThrow(() => parseManifest(manifest(cover)));
  for (const cover of [null, 1, "", "/cover.webp", "../cover.webp", "art/../../cover.webp", "art\\cover.webp", "C:/cover.webp",
    ".git/cover.webp", "cover.svg", "cover", "https://example.com/cover.webp"]) {
    assert.throws(() => parseManifest(manifest(cover)), /manifest\.cover must be/, String(cover));
  }
});

test("the portal names and serves a game's cover, and never its path", async (t) => {
  const { root, config } = await library(t, [manifest("art/front.webp"), manifest(undefined, "plain"), manifest("missing.webp", "missing")]);
  await mkdir(join(root, "boxed", "art"));
  await writeFile(join(root, "boxed", "art", "front.webp"), webp);
  const get = await serve(t, config);

  const listed = await get("/api/games");
  const [boxed, plain, missing] = JSON.parse(listed.body).games;
  assert.match(boxed.coverUrl, /^\/covers\/boxed\?v=[0-9a-f]{12}$/);
  assert.equal(plain.coverUrl, undefined);
  assert.equal(missing.coverUrl, undefined, "a missing picture does not take the library down");
  assert.doesNotMatch(listed.body.toString(), /front\.webp/);

  const cover = await get(boxed.coverUrl);
  assert.deepEqual([cover.status, cover.headers["content-type"], cover.headers["x-content-type-options"]], [200, "image/webp", "nosniff"]);
  assert.equal(cover.headers["cache-control"], "private, max-age=31536000, immutable");
  assert.deepEqual(cover.body, webp);
  assert.equal((await get(boxed.coverUrl, {}, "HEAD")).body.length, 0);
  assert.equal((await get("/covers/boxed?v=old")).headers["cache-control"], "no-cache");
  for (const path of ["/covers/plain", "/covers/missing", "/covers/nobody", "/covers/boxed/front.webp", "/covers/..%2fboxed", "/covers/"]) {
    assert.equal((await get(path)).status, 404, path);
  }

  await writeFile(join(root, "boxed", "art", "front.webp"), Buffer.concat([webp, webp]));
  assert.notEqual(JSON.parse((await get("/api/games")).body).games[0].coverUrl, boxed.coverUrl, "a new picture gets a new address");
});

test("only a small picture from the game's own folder is a cover", async (t) => {
  const { root } = await library(t, [manifest("cover.webp")]);
  const game = { root: join(root, "boxed"), manifest: manifest("cover.webp") }, file = join(root, "boxed", "cover.webp");
  await writeFile(file, "<svg onload=alert(1)></svg>");
  await assert.rejects(loadCover(game), /not a WebP/);
  await writeFile(file, Buffer.concat([webp, Buffer.alloc(MAX_COVER_BYTES)]));
  await assert.rejects(loadCover(game), /over 300 KB/);
  // A folder link, because Windows lets anybody make those.
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private", "secret.webp"), webp);
  await symlink(join(root, "private"), join(root, "boxed", "linked"), "junction");
  await assert.rejects(loadCover({ ...game, manifest: manifest("linked/secret.webp") }), /outside the game folder/);
});

test("friends see covers while the player site is open, and nothing while it is closed", async (t) => {
  const { root, config } = await library(t, [manifest("cover.webp")]);
  await writeFile(join(root, "boxed", "cover.webp"), webp);
  const playerAccess = createPlayerAccess(), probes = [];
  const get = await serve(t, config, { surface: "player", origin: "https://play.nexus.test", playerAccess,
    audit: { count: (event) => probes.push(event) },
    supervisor: { getActiveRuntime: () => null, getState: () => ({ status: "configured" }), acquireActiveRuntime: () => null } });
  const headers = { host: "play.nexus.test", "cf-connecting-ip": "203.0.113.9" };
  assert.equal((await get("/covers/boxed", headers)).status, 503);
  playerAccess.open();
  const { coverUrl } = JSON.parse((await get("/api/games", headers)).body).games[0];
  const cover = await get(coverUrl, headers);
  assert.equal(cover.status, 200);
  assert.match(cover.headers["cache-control"], /^private/);
  assert.deepEqual(probes, [], "asking for a cover is not probing");
});

test("the library check reads a page as a chat app does", () => {
  const page = readPage(`<!doctype html><html lang="en"><head><title> Boxed </title><meta property='og:title' content='Boxed'>
    <meta name="description" content="A text."><link rel="stylesheet" href="./a.css"><link rel="canonical" href="/x"><script type="module" src="./a.js"></script></head></html>`);
  assert.deepEqual(page, { title: "Boxed", lang: "en", meta: { "og:title": "Boxed", description: "A text." }, assets: ["./a.css", "./a.js"] });
});
