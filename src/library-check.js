/**
 * Checks games against GAME-CONTRACT.md and the measurable parts of docs/GAME-AUTHORING-GUIDE.md
 * and docs/LOBBY-GUIDE.md, by starting each one through a Nexus of its own on 127.0.0.1.
 *
 *   npm run games:check                      every game in nexus.config.json
 *   npm run games:check -- ../some-game ...  these folders
 *
 * "FAIL" breaks the contract and makes the command fail. "advice" is guidance.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { loadCover } from "./covers.js";
import { verifyPublicGameCompatibility } from "./game-compatibility.js";
import { parseManifest } from "./registry.js";
import { FileOwnershipJournal } from "./runtime/ownership-journal.js";
import { RuntimeSupervisor } from "./runtime/supervisor.js";
import { createNexusServer, shutdownNexus } from "./server.js";

// What fits on the rulebook beside the open box, on a phone too; the rest is cut off.
const MAX_DESCRIPTION = 110;
const MAX_LANDING_BYTES = 1024 * 1024;
// A name with a content hash in it, such as index-DIaLkT8B.js: letters alone are a word.
const HASHED = /[-.](?=[\w-]*[\dA-Z])[\w-]{8,}\.(?:js|css|woff2|webp|png|jpg|svg)$/;
/** A page this small may as well be sent again. */
const SMALL_PAGE = 8 * 1024;
const TEXT = /javascript|css|html|json|svg/;
const get = (url, options = {}) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...options });

/** Tags of the page as a chat app or browser reads it, without running any script. */
export function readPage(html) {
  const attributes = (tag) => Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
    .map(([, name, double, single]) => [name.toLowerCase(), double ?? single]));
  const meta = {}, assets = [];
  for (const [tag, name] of html.matchAll(/<(meta|script|link)\b[^>]*>/gi)) {
    const found = attributes(tag);
    if (name.toLowerCase() === "meta") {
      const key = found.property ?? found.name;
      if (key !== undefined) meta[key.toLowerCase()] = found.content ?? "";
    } else if (name.toLowerCase() === "script" ? found.src : /stylesheet|preload|icon/i.test(found.rel ?? "")) {
      assets.push(found.src ?? found.href);
    }
  }
  return { title: /<title>([^<]*)<\/title>/i.exec(html)?.[1].trim() ?? "", lang: /<html\b[^>]*\blang="([^"]+)"/i.exec(html)?.[1], meta, assets };
}

async function checkPage({ origin, manifest, must, should }) {
  const base = `${origin}/games/${manifest.id}/`;
  const response = await get(base);
  const html = await response.text();
  const page = readPage(html);
  const inside = (address) => {
    try { return new URL(address, base).href.startsWith(base) || address.startsWith("data:"); } catch { return false; }
  };

  must(page.assets.every(inside), "scripts, styles and icons stay under BASE_PATH", page.assets.filter((asset) => !inside(asset)).join(" "));
  must(!/(?:src|href|action)="https?:\/\//i.test(html), "the page names no other host");
  let bytes = Buffer.byteLength(html);
  const slow = [], broken = [], plain = [];
  for (const asset of new Set(page.assets.filter((entry) => inside(entry) && !entry.startsWith("data:")))) {
    const answer = await get(new URL(asset, base), { headers: { "accept-encoding": "gzip" } });
    const content = Buffer.from(await answer.arrayBuffer());
    if (!answer.ok) { broken.push(asset); continue; }
    const text = TEXT.test(answer.headers.get("content-type") ?? "");
    bytes += text ? gzipSync(content).length : content.length;
    if (text && content.length > 2_048 && !answer.headers.get("content-encoding")) plain.push(asset);
    const cache = answer.headers.get("cache-control") ?? "";
    if (HASHED.test(new URL(asset, base).pathname) ? !cache.includes("immutable") : !answer.headers.get("etag") && !cache.includes("max-age")) slow.push(asset);
  }
  must(broken.length === 0, "everything the page asks for is there", broken.join(" "));

  // Files of the repository must not be readable through the player address.
  const exposed = [];
  for (const path of ["package.json", "boardgame.json", "AGENTS.md", ".git/config", ...manifest.runtime.args]) {
    const answer = await get(new URL(path, base));
    const body = await answer.text();
    if (answer.ok && !/^\s*<!doctype html/i.test(body)) exposed.push(path);
  }
  must(exposed.length === 0, "no file of the repository is public", exposed.join(" "));

  should(page.title === manifest.name, "the page title is the name in boardgame.json", `"${page.title}"`);
  should(page.lang !== undefined, "the page names its language");
  should(/width=device-width/.test(page.meta.viewport ?? "") && !/user-scalable=no|maximum-scale=1\b/.test(page.meta.viewport ?? ""), "the page fits a phone and can be zoomed");
  should(plain.length === 0, "text is compressed", plain.join(" "));
  should(slow.length === 0, "assets are cached", slow.join(" "));
  should(bytes <= MAX_LANDING_BYTES, `the page, its scripts and styles are at most 1 MB (${Math.round(bytes / 1024)} KB)`);
  const etag = response.headers.get("etag");
  const again = etag ? await get(base, { headers: { "if-none-match": etag } }) : null;
  await again?.body?.cancel();
  should(again?.status === 304 || Buffer.byteLength(html) <= SMALL_PAGE, "a reload does not download a big page again");

  const { meta } = page;
  should(["description", "og:title", "og:description"].every((name) => meta[name]), "a shared link has a title and a text");
  should(meta["og:url"] === undefined, "no og:url, which would drop the table code from a shared link");
  const picture = meta["og:image"];
  const image = picture && inside(picture) ? await get(picture) : null;
  await image?.body?.cancel();
  should(image?.ok === true && /^image\//.test(image.headers.get("content-type") ?? ""), "a shared link has a picture");
}

async function lifecycle(origin, id, what) {
  const { runtime } = await (await get(`${origin}/api/games`)).json();
  const response = await fetch(`${origin}/api/games/${id}/${what}`, {
    method: "POST",
    headers: { "x-nexus-action": "1", "x-nexus-active-game": runtime?.gameId ?? "", "x-nexus-runtime-revision": runtime?.revision ?? "" },
  });
  await response.body?.cancel();
  return response.ok;
}

/** Returns `[{ level: "ok" | "FAIL" | "advice", text }]`. */
export async function checkGame(root) {
  const results = [];
  const note = (bad) => (passed, text, detail = "") => {
    results.push({ level: passed ? "ok" : bad, text: !passed && detail ? `${text}: ${detail}` : text });
    return Boolean(passed);
  };
  const must = note("FAIL"), should = note("advice");
  let manifest;
  try {
    manifest = parseManifest(JSON.parse(await readFile(join(root, "boardgame.json"), "utf8")));
    must(true, "boardgame.json is valid");
  } catch (error) {
    must(false, "boardgame.json is valid", error.message);
    return results;
  }
  should(Boolean(manifest.description?.trim()) && manifest.description.length <= MAX_DESCRIPTION,
    `the description is 1 to ${MAX_DESCRIPTION} characters (${manifest.description?.length ?? 0})`);
  if (should(manifest.cover !== undefined, "the game has a cover for its box")) {
    try { await loadCover({ root, manifest }); must(true, "the cover can be shown"); } catch (error) { must(false, "the cover can be shown", error.message); }
  }

  const own = await mkdtemp(join(tmpdir(), "nexus-games-check-"));
  const config = join(own, "nexus.config.json");
  await writeFile(config, JSON.stringify({ games: [{ path: root }] }));
  const supervisor = new RuntimeSupervisor({ journal: new FileOwnershipJournal({ directory: own }) });
  const server = createNexusServer(config, { supervisor });
  await new Promise((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    if (!must(await lifecycle(origin, manifest.id, "start"), "Nexus starts it and it reports ready")) return results;
    try {
      await verifyPublicGameCompatibility({ origin, game: { manifest } });
      must(true, manifest.capabilities.dedicatedDisplay ? "the player page and the board page open" : "the player page opens");
    } catch (error) { must(false, "the public pages open", error.message); }
    const status = await get(`${origin}/games/${manifest.id}/__nexus/status`);
    await status.body?.cancel();
    must(status.status >= 400, "the private status page is not public");
    await checkPage({ origin, manifest, must, should });
    must(await lifecycle(origin, manifest.id, "stop"), "it stops and frees its port");
  } finally {
    await shutdownNexus(server, supervisor);
    await rm(own, { recursive: true, force: true }).catch(() => undefined);
  }
  return results;
}

async function main(folders) {
  const verbose = folders.includes("--all");
  let roots = folders.filter((folder) => !folder.startsWith("--")).map((folder) => resolve(folder));
  if (roots.length === 0) {
    const config = resolve(process.env.NEXUS_CONFIG ?? "nexus.config.json");
    roots = JSON.parse(await readFile(config, "utf8")).games.map((game) => resolve(dirname(config), game.path));
  }
  for (const root of roots) {
    const results = await checkGame(root);
    const count = (level) => results.filter((result) => result.level === level).length;
    console.log(`\n${root}\n  ${count("ok")} ok, ${count("FAIL")} failed, ${count("advice")} advice`);
    for (const { level, text } of results) if (verbose || level !== "ok") console.log(`  ${level.padEnd(6)} ${text}`);
    if (count("FAIL") > 0) process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(error); process.exitCode = 1; });
}
