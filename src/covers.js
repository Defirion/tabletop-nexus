import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";

export const MAX_COVER_BYTES = 300 * 1024;

// The content decides the type, never the file name. SVG is left out: it can carry scripts.
const TYPES = [
  ["image/webp", (bytes) => bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP"],
  ["image/jpeg", (bytes) => bytes.readUIntBE(0, 3) === 0xffd8ff],
  ["image/png", (bytes) => bytes.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n"],
];
const known = new Map();

/**
 * The picture on a game's box, from the file its manifest names. Throws when it
 * cannot be shown: missing, outside the game's own folder, too big or no picture.
 */
export async function loadCover({ root, manifest }) {
  const file = join(root, manifest.cover);
  const { mtimeMs, size } = await stat(file);
  const seen = known.get(file);
  if (seen?.mtimeMs === mtimeMs && seen.size === size) return seen.cover;
  // A link inside the game folder must not lead to other files of the host.
  const [folder, target] = await Promise.all([realpath(root), realpath(file)]);
  if (!target.startsWith(folder.endsWith(sep) ? folder : folder + sep)) throw new Error("cover is outside the game folder");
  if (size > MAX_COVER_BYTES) throw new Error(`cover is over ${MAX_COVER_BYTES / 1024} KB`);
  const content = await readFile(target);
  const type = content.length < 12 ? undefined : TYPES.find(([, matches]) => matches(content))?.[0];
  if (type === undefined) throw new Error("cover is not a WebP, JPEG or PNG picture");
  const cover = { content, type, version: createHash("sha256").update(content).digest("hex").slice(0, 12) };
  known.set(file, { mtimeMs, size, cover });
  return cover;
}

/** The address of a game's cover, or nothing: a box without a picture shows its first letter. */
export async function coverMetadata(game) {
  if (game.manifest.cover === undefined) return {};
  try {
    return { coverUrl: `/covers/${game.manifest.id}?v=${(await loadCover(game)).version}` };
  } catch {
    return {};
  }
}
