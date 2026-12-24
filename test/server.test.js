import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNexusServer } from "../src/server.js";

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
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

test("server health and empty-library API are runnable without local config", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tabletop-nexus-server-"));
  const server = createNexusServer(join(root, "missing.json"));
  t.after(() => close(server));
  const origin = await listen(server);

  const health = await fetch(`${origin}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const library = await fetch(`${origin}/api/games`);
  assert.equal(library.status, 200);
  assert.deepEqual(await library.json(), { games: [], runtime: null, busy: false });

  const portal = await fetch(`${origin}/`);
  assert.equal(portal.status, 200);
  const html = await portal.text();
  assert.match(html, /Tabletop Nexus/);

  // What a chat app shows for a shared link, readable without running any script.
  const meta = Object.fromEntries([...html.matchAll(/<meta (?:name|property)="([^"]+)" content="([^"]*)" \/>/g)].map(([, name, content]) => [name, content]));
  assert.equal(meta["og:type"], "website");
  assert.equal(meta["og:site_name"], "Tabletop Nexus");
  assert.equal(meta["og:title"], "Tabletop Nexus");
  assert.match(meta["og:description"], /No app or login needed\.$/);
  assert.equal(meta.description, meta["og:description"]);
  assert.equal(meta["twitter:card"], "summary", "the large card needs a picture");
  assert.equal(meta["og:url"], undefined, "some apps would then drop the rest of the link");

  // The portal's QR generator is served as a classic script ahead of app.js.
  assert.ok(html.indexOf('src="/qr.js"') !== -1 && html.indexOf('src="/qr.js"') < html.indexOf('src="/app.js"'));
  const qr = await fetch(`${origin}/qr.js`);
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get("content-type"), /^text\/javascript/);
  assert.match(await qr.text(), /globalThis\.nexusQr/);

  // The tab icon: the one the page names, and the one browsers ask for by themselves.
  for (const [path, type, start] of [["/favicon.svg", "image/svg+xml", "<svg"], ["/favicon.ico", "image/x-icon", "\0\0\x01\0"]]) {
    assert.ok(html.includes(`href="${path}"`), path);
    const icon = await fetch(`${origin}${path}`);
    assert.equal(icon.status, 200, path);
    assert.equal(icon.headers.get("content-type"), type);
    assert.ok(Buffer.from(await icon.arrayBuffer()).toString("latin1").startsWith(start), path);
  }

  // Fonts are bundled, so the portal works offline and makes no third-party requests.
  const styles = await (await fetch(`${origin}/styles.css`)).text();
  for (const source of [html, styles]) assert.doesNotMatch(source, /(?:https?:)?\/\/(?!www\.w3\.org\/2000\/svg)[\w.-]+\.\w/);
  const fonts = [...styles.matchAll(/url\("(\/fonts\/[\w-]+\.woff2)"\)/g)].map(([, path]) => path);
  assert.equal(fonts.length, 6);
  for (const path of fonts) {
    const font = await fetch(`${origin}${path}`);
    assert.equal(font.status, 200, path);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString("latin1"), "wOF2");
  }
});

test("server API never exposes configured paths, runtime commands, tokens, or unknown metadata", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tabletop-nexus-server-"));
  const gameRoot = join(root, "secret-game-path");
  await mkdir(gameRoot);
  await writeFile(
    join(gameRoot, "boardgame.json"),
    JSON.stringify({
      schema: 3,
      id: "safe-game",
      name: "Safe Game",
      players: { min: 1, max: 2, private: "secret-player-data" },
      capabilities: { tvLess: true, private: "secret-capability-data" },
      launchToken: "secret-launch-token",
      runtime: { command: "secret-command", args: ["--secret"] },
    }),
  );
  const configPath = join(root, "nexus.config.json");
  await writeFile(configPath, JSON.stringify({ games: [{ path: gameRoot }] }));

  const server = createNexusServer(configPath);
  t.after(() => close(server));
  const origin = await listen(server);
  const response = await fetch(`${origin}/api/games`);
  const text = await response.text();

  assert.equal(response.status, 200);
  assert.equal(text.includes(gameRoot), false);
  assert.equal(text.includes("secret-command"), false);
  assert.equal(text.includes("--secret"), false);
  assert.equal(text.includes("secret-launch-token"), false);
  assert.equal(text.includes("secret-player-data"), false);
  assert.equal(text.includes("secret-capability-data"), false);
  assert.deepEqual(JSON.parse(text), {
    games: [{
      id: "safe-game",
      name: "Safe Game",
      players: { min: 1, max: 2 },
      capabilities: { tvLess: true },
      status: "configured",
    }],
    runtime: null,
    busy: false,
  });
});

test("server rejects unregistered paths and non-read methods", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tabletop-nexus-server-"));
  const server = createNexusServer(join(root, "missing.json"));
  t.after(() => close(server));
  const origin = await listen(server);

  const traversal = await fetch(`${origin}/../package.json`);
  assert.equal(traversal.status, 404);

  const post = await fetch(`${origin}/api/games`, { method: "POST" });
  assert.equal(post.status, 404);
});
