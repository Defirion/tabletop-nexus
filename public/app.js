// iOS 15 Safari has no AbortSignal.timeout (added in Safari 16).
function timeoutSignal(ms) {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}
const gamesRoot = document.querySelector("#games");
const tableRoot = document.querySelector("#table");
const statusRoot = document.querySelector("#library-status");
const runtimeRoot = document.querySelector("#runtime-status");
const feedbackRoot = document.querySelector("#action-feedback");
const dialog = document.querySelector("#confirm-action");
const refreshButton = document.querySelector("#refresh-library");

const labels = {
  configured: "Stopped · Ready to start", starting: "Starting…", running: "Running",
  stopping: "Stopping…", stopped: "Stopped", failed: "Failed",
};
const errors = {
  ACTION_FORBIDDEN: "This action was refused. Open the portal by its IP address or its configured public address and try again.",
  GAME_NOT_FOUND: "This game is no longer in the library. Refresh and choose another game.",
  LIFECYCLE_BUSY: "Another game action is in progress. Wait for its status to update.",
  RUNTIME_CHANGED: "The active game changed. Review its current status and try again.",
  RECOVERY_BLOCKED: "Nexus cannot start a game until it has sorted out a runtime record left by its previous run. See the notice above and the Nexus host console.",
  AUDIT_UNAVAILABLE: "Nexus could not write its audit log, so it did not start the game. Check free disk space and the Nexus host console.",
  LIFECYCLE_FAILED: "The game action failed. Review its status below; further details are in the Nexus host console.",
};
// Fixed tilt per library slot, so the loose scatter of boxes is stable across renders.
const TILT = [
  { r: -3.6, x: 2, y: -4 }, { r: 2.8, x: -3, y: 3 }, { r: -1.2, x: 4, y: 6 },
  { r: 4.6, x: -2, y: -2 }, { r: -4.8, x: 3, y: 4 }, { r: 1.9, x: -4, y: -6 },
];
// QR codes printed in the table's colours: walnut modules and felt-green finder squares on cream card.
const QR_THEME = { quietZone: 3, dark: "#2b1a0e", finder: "#234a3f", light: "#fbf5e8" };
const MEEPLE = '<svg viewBox="0 0 24 32"><circle cx="12" cy="7" r="5.5"/><path d="M6 14.5h12c0 4-1.6 6.2-2.8 8.2 2.2 1 3.8 3 3.8 6.3H5c0-3.3 1.6-5.3 3.8-6.3C7.6 20.7 6 18.5 6 14.5z"/></svg>';
let library = { games: [], runtime: null, busy: false };
let pending = null;
let accessPending = false;
let unavailable = false;
let siteClosed = false; // on the player site: the host has closed it
let lastRender = "";
// Game this tab last started or saw running; keep its failure on the table.
let lastStarted = null;
let feedbackContext = null;
let feedbackSequence = 0;
let refreshSequence = 0;
let refreshInFlight = null;
// QR ticket (`<gameId>:play|board`) whose link was just copied; it shows a stamp briefly.
let copied = null;
let copiedTimer = null;

function textElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  return element;
}

// Decorative table pieces: hidden from assistive technology, positioned by CSS.
function piece(tag, className, style) {
  const element = document.createElement(tag);
  element.className = className;
  element.setAttribute("aria-hidden", "true");
  if (style) element.setAttribute("style", style);
  return element;
}

function actionButton(text, gameId, operation, disabled) {
  const button = textElement("button", operation === "stop" ? "token wood" : "token brass", text);
  button.type = "button";
  button.dataset.focusKey = `${gameId}:${operation}`;
  button.disabled = disabled;
  button.addEventListener("click", () => void runAction(gameId, operation));
  return button;
}

function gameLink(text, path, key, style) {
  const link = textElement("a", `token ${style}`, text);
  link.href = playerUrl(path);
  link.dataset.focusKey = key;
  return link;
}

function playerUrl(path) {
  return new URL(path, library.publicOrigin ?? window.location.origin).href;
}

function clearStaleFeedback() {
  if (feedbackContext === null || pending !== null) return;
  const { gameId, status, href } = feedbackContext;
  const game = library.games.find((entry) => entry.id === gameId);
  const valid = !unavailable && (status === "running"
    ? library.runtime?.gameId === gameId && game?.status === "running" && game.playUrl
      && (!href || [game.playUrl, game.boardUrl].filter(Boolean).some((path) => playerUrl(path) === href))
    : library.runtime?.gameId !== gameId && (!game || game.status === "stopped"));
  if (!valid) {
    feedbackRoot.textContent = "";
    feedbackContext = null;
    feedbackSequence += 1;
    copied = null;
    clearTimeout(copiedTimer);
  }
}

// Box colours step round the colour wheel by the golden angle in library order, so neighbours never match.
function hueOf(game) {
  return Math.round((18 + 137.5 * Math.max(0, library.games.indexOf(game))) % 360);
}

function playerRange({ min, max }) {
  return min === max ? `${min}` : `${min}–${max}`;
}

function gameMeta(game) {
  return `${playerRange(game.players)} players · ${game.capabilities?.dedicatedDisplay ? "board display too" : "phones only"}`;
}

function hueStyle(game) {
  const hue = hueOf(game);
  return `--hue:${hue};--hue2:${(hue + 24) % 360}`;
}

// The game's own picture on its box, or a pattern with its first letter.
function cover(game, title) {
  const art = document.createElement("div");
  art.className = "cover";
  art.setAttribute("style", hueStyle(game));
  const band = document.createElement("span");
  band.className = "band";
  band.append(title, textElement("small", "", `${playerRange(game.players)} players`));
  const glyph = textElement("span", "glyph", [...game.name.trim()][0]?.toUpperCase() ?? "?");
  glyph.setAttribute("aria-hidden", "true");
  art.append(glyph);
  if (game.coverUrl) {
    const picture = document.createElement("img");
    picture.className = "cover-art";
    picture.alt = ""; // The title beside it says what it is.
    picture.decoding = "sync";
    // Without the picture, the pattern below it shows.
    picture.addEventListener("error", () => picture.remove());
    picture.src = game.coverUrl;
    art.append(picture);
  }
  art.append(band);
  return art;
}

function controls(game, locked) {
  if (library.surface === "player") return [];
  const isActive = library.runtime?.gameId === game.id;
  const cleanupRequired = library.runtime?.status === "failed" || Boolean(library.recovery);
  const buttons = [];
  if (isActive) buttons.push(actionButton("Stop game", game.id, "stop", locked));
  if (!isActive || (game.status === "running" && !game.playUrl)) {
    buttons.push(actionButton(
      library.runtime ? (isActive ? "Restart game" : "Switch to this game") : "Start game",
      game.id, "start", locked || cleanupRequired,
    ));
  }
  return buttons;
}

// Copies inside the click itself. Plain-HTTP LAN addresses are not secure contexts, so the
// async clipboard API is often absent there, and elsewhere it may wait on a permission prompt.
function copyBySelection(text) {
  const previous = document.activeElement;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "visually-hidden";
    document.body.append(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const done = document.execCommand("copy");
    area.remove();
    return done;
  } catch {
    return false;
  } finally {
    previous?.focus?.();
  }
}

async function copyText(text) {
  if (copyBySelection(text)) return true;
  try {
    await Promise.race([
      navigator.clipboard.writeText(text),
      new Promise((resolve, reject) => { setTimeout(() => reject(new Error("Clipboard timed out")), 2_000); }),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function copyLink(key, href, label) {
  const sequence = ++feedbackSequence;
  feedbackContext = { gameId: key.split(":")[0], status: "running", href };
  const success = await copyText(href);
  if (sequence !== feedbackSequence) return;
  if (!success) {
    feedbackRoot.textContent = "This browser blocked copying. Scan the code instead, or open the game and share its address.";
    clearStaleFeedback();
    return;
  }
  feedbackRoot.textContent = `The ${label} link was copied. ${library.players || library.surface === "player" ? "Paste it to your friends." : "Paste it to anyone on this network."}`;
  copied = key;
  clearStaleFeedback();
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => { copied = null; render(); }, 1_600);
  render();
}

// The phone's own share menu. Browsers offer it on https (and localhost) only, so not on a plain-http host page.
function shareButton(game, href, key) {
  const button = textElement("button", "token paper share-link", "Share the link");
  button.type = "button";
  button.dataset.focusKey = `${key}-share`;
  button.addEventListener("click", async () => {
    try {
      // Called inside the tap itself: browsers refuse it after anything awaited.
      await navigator.share({ title: game.name, text: `Join my table in ${game.name}`, url: href });
    } catch (error) {
      // AbortError: the person closed the menu.
      if (error?.name !== "AbortError") await copyLink(key, href, "game");
    }
  });
  return button;
}

function qrTicket(label, href, key) {
  let source;
  try {
    source = globalThis.nexusQr.toDataUrl(href, QR_THEME);
  } catch {
    return textElement("p", "qr-unavailable", `The ${label} link is too long to print as a QR code. Use the Open button instead.`);
  }
  const board = label !== "game";
  const ticket = document.createElement("button");
  ticket.type = "button";
  ticket.className = `qr-ticket${board ? " board" : ""}${copied === key ? " copied" : ""}`;
  ticket.dataset.focusKey = `${key}-qr`;
  ticket.setAttribute("aria-label", `QR code for the ${label} link. Press to copy the link so you can share it.`);
  const image = document.createElement("img");
  image.className = "qr-code";
  image.src = source;
  image.alt = "";
  image.width = 240;
  image.height = 240;
  const stamp = textElement("span", "qr-stamp", "Link copied");
  stamp.setAttribute("aria-hidden", "true");
  ticket.append(textElement("span", "qr-k", board ? "Board display" : "Scan to join"), image,
    textElement("span", "qr-hint", "tap to copy the link"), stamp);
  ticket.addEventListener("click", () => void copyLink(key, href, label));
  return ticket;
}

function isLoopback(href) {
  const host = new URL(href).hostname;
  return ["localhost", "127.0.0.1", "[::1]"].includes(host) || host.endsWith(".localhost");
}

function openBox(game, phase) {
  const box = document.createElement("div");
  box.className = "opened";
  box.setAttribute("style", hueStyle(game));
  const tray = piece("div", "tray");
  tray.append(
    piece("span", "die d3 tok", "--i:0"), piece("span", "die d5 tok", "--i:1"),
    piece("span", "cube q1 tok", "--i:2"), piece("span", "cube q2 tok", "--i:3"),
  );
  for (const [className, index] of [["m1", 4], ["m2", 5]]) {
    const meeple = piece("span", `meeple ${className} tok`, `--i:${index}`);
    meeple.innerHTML = MEEPLE;
    tray.append(meeple);
  }
  const lid = piece("div", "lid-leaning");
  lid.append(cover(game, textElement("b", "", game.name)));
  const fan = piece("div", "fan");
  fan.append(piece("span", "card back k1 tok", "--i:6"), piece("span", "card back k2 tok", "--i:7"));
  const face = piece("span", "card face k3 tok", "--i:8");
  face.textContent = [...game.name.trim()][0]?.toUpperCase() ?? "?";
  fan.append(face);
  box.append(tray, lid, fan);
  if (phase === "failed") {
    const torn = document.createElement("div");
    torn.className = "torn-wrap";
    const note = document.createElement("div");
    note.className = "torn";
    const title = { startup: "Didn’t start", "runtime-exit": "Game stopped unexpectedly", cleanup: "Cleanup needs attention" };
    note.append(textElement("p", "torn-title", title[game.failureReason] ?? "Game failed"),
      textElement("p", "torn-text", game.message ?? "Check the Nexus host console for details."));
    torn.append(note);
    box.append(torn, piece("span", "xtok"));
  } else if (game.description) {
    const booklet = document.createElement("div");
    booklet.className = "booklet";
    booklet.append(textElement("p", "bk-title", "Rulebook"), textElement("p", "bk-text", game.description));
    box.append(booklet);
  }
  return box;
}

function dropZone() {
  const zone = document.createElement("div");
  zone.className = "play empty";
  const inner = document.createElement("div");
  inner.className = "drop";
  const arrow = piece("span", "arrow");
  arrow.innerHTML = '<svg viewBox="0 0 120 80"><path d="M10 12C48 4 96 22 104 62"/><path d="M90 50 104 64 112 48"/></svg>';
  inner.append(textElement("b", "", "Nothing on the table"),
    textElement("p", "", library.surface === "player"
      ? "Waiting for the host to open a game. It will appear here when it is ready."
      : "Press Start game on a box in the library below and it lands here, ready to play."), arrow);
  zone.append(inner);
  return zone;
}

// The game on the table: the active runtime's game, or else the last one started here if it failed.
function tableGame() {
  return library.games.find((game) => game.id === library.runtime?.gameId)
    ?? library.games.find((game) => game.id === pending?.gameId && pending.operation === "start")
    ?? library.games.find((game) => game.id === lastStarted && game.status === "failed")
    ?? null;
}

function renderTable(game, locked) {
  if (game === null) {
    tableRoot.replaceChildren(dropZone());
    return;
  }
  const phase = pending?.gameId === game.id ? (pending.operation === "start" ? "starting" : "stopping") : game.status;
  const play = document.createElement("div");
  play.className = `play ${phase}`;
  play.append(openBox(game, phase));

  const pad = document.createElement("aside");
  pad.className = "pad";
  pad.setAttribute("aria-label", "Score pad");
  const title = textElement("h2", "pad-title", game.name);
  title.tabIndex = -1;
  title.dataset.focusKey = `${game.id}:title`;
  const lamp = textElement("p", `lamp ${phase}`, "");
  lamp.setAttribute("role", "status");
  lamp.append(piece("i", ""), textElement("span", "", labels[phase] ?? phase));
  pad.append(textElement("p", "pad-kicker", "Score pad"), title, lamp, textElement("p", "meta", gameMeta(game)));
  if (game.message && phase === game.status && phase !== "failed") pad.append(textElement("p", "pad-note bad", game.message));

  const actions = document.createElement("div");
  actions.className = "pad-acts";
  if (game.playUrl && !locked) {
    const links = [["game", "Open game", game.playUrl, "play", "brass"]];
    if (game.boardUrl) links.push(["board display", "Open board display", game.boardUrl, "board", "paper"]);
    for (const [label, text, path, kind, style] of links) {
      const link = gameLink(text, path, `${game.id}:${kind}`, style);
      actions.append(link);
      if (globalThis.nexusQr) pad.append(qrTicket(label, link.href, `${game.id}:${kind}`));
      if (kind === "play" && typeof globalThis.navigator?.share === "function") {
        pad.append(shareButton(game, link.href, `${game.id}:${kind}`));
      }
    }
    if (library.players && !library.players.open) {
      pad.append(textElement("p", "pad-note", "These links show a closed page until you open the player site."));
    }
    if (globalThis.nexusQr && isLoopback(playerUrl(game.playUrl))) {
      pad.append(textElement("p", "pad-note bad",
        "This portal was opened through a local-only address, so other devices cannot use these codes. Open the portal at the host's LAN address instead."));
    }
  }
  actions.append(...controls(game, locked));
  pad.append(actions);
  tableRoot.replaceChildren(play, pad);
}

function librarySlot(game, index, locked) {
  const slot = document.createElement("li");
  slot.className = "slot";
  const tilt = TILT[index % TILT.length];
  slot.setAttribute("style", `--r:${tilt.r}deg;--dx:${tilt.x}px;--dy:${tilt.y}px`);
  const title = textElement("h3", "", game.name);
  title.tabIndex = -1;
  title.dataset.focusKey = `${game.id}:title`;
  const lid = document.createElement("div");
  lid.className = "lid";
  lid.append(cover(game, title));
  const tag = document.createElement("div");
  tag.className = "tag";
  tag.append(textElement("span", "info", gameMeta(game)));
  if (game.description) tag.append(textElement("span", "visually-hidden", game.description));
  if (game.message) tag.append(textElement("span", "state", game.message));
  tag.append(...controls(game, locked));
  slot.append(lid, tag);
  return slot;
}

function gapSlot() {
  const slot = document.createElement("li");
  slot.className = "slot";
  slot.append(textElement("div", "gap-box", "Out on the table"));
  return slot;
}

function banner(text, bad) {
  return textElement("p", bad ? "banner bad" : "banner", text);
}

// The host's switch for the public player site. Closing stays available while a
// game action runs or the connection to Nexus looks lost.
function playerAccessNote() {
  const { open } = library.players;
  const note = banner(open ? "The player site is open to your friends." : "The player site is closed. Friends see a closed page.", false);
  const button = textElement("button", open ? "token red" : "token brass", open ? "Close player site" : "Open player site");
  button.type = "button";
  button.dataset.focusKey = "players:switch";
  button.disabled = accessPending || (unavailable && !open);
  button.addEventListener("click", () => void setPlayerAccess(open ? "close" : "open"));
  note.append(button);
  return note;
}

function render() {
  clearStaleFeedback();
  const signature = JSON.stringify({ library, pending, accessPending, unavailable, siteClosed, copied, lastStarted });
  // Leave focused controls in place on unchanged polling responses.
  if (signature === lastRender) return;
  lastRender = signature;
  const focusKey = document.activeElement?.dataset.focusKey;
  const locked = unavailable || pending !== null || library.busy;
  const onTable = tableGame();
  renderTable(onTable, locked);
  gamesRoot.replaceChildren(...library.games.map((game, index) =>
    game.id === onTable?.id ? gapSlot() : librarySlot(game, index, locked)));
  if (library.games.length === 0) {
    gamesRoot.append(textElement("li", "empty-state", unavailable
      ? "The game library could not be loaded. Check the Nexus host and refresh to retry."
      : library.surface === "player" ? "No games are available yet. Check back with the host."
        : "No games are configured yet. Add game paths on the Nexus host, then refresh."));
  }
  statusRoot.textContent = siteClosed ? "The table is closed"
    : unavailable ? (library.surface === "player" ? "Connection lost · Trying again" : "Connection lost · Controls paused")
    : `${library.games.length} ${library.games.length === 1 ? "box" : "boxes"} in the library${locked ? " · Updating…" : ""}`;
  runtimeRoot.replaceChildren(...(library.players ? [playerAccessNote()] : []));
  if (unavailable) {
    const note = banner(library.surface === "player"
      ? (siteClosed ? "The host has closed the table. This page updates by itself when it opens again."
        : "The connection dropped. This page keeps trying and updates by itself.")
      : "The line to the Nexus host dropped, so controls are paused.", true);
    if (library.runtime && library.surface !== "player") note.append(actionButton("Retry stop active game", library.runtime.gameId, "stop", pending !== null));
    runtimeRoot.append(note);
  }
  if (library.recovery) {
    runtimeRoot.append(banner(`${library.recovery.message} Starting a game is paused until this is resolved.`, true));
  }
  if (library.runtime?.recovered) {
    runtimeRoot.append(library.runtime.status === "failed"
      ? banner("Nexus restarted while a game was running, and the leftover game could not be confirmed stopped. Starting another game is paused until its processes are gone; the Nexus host console says what to stop.", true)
      : banner("Nexus restarted while a game was running. It is waiting for that old session to finish shutting down."));
  } else if (library.runtime?.status === "failed") {
    runtimeRoot.append(banner(
      "Cleanup is unresolved. Retry Stop game; check the Nexus host console if it keeps failing. Starting another game is paused.", true));
  }
  if (library.surface !== "player" && library.runtime && !library.games.some((game) => game.id === library.runtime.gameId)) {
    const note = banner("A game removed from this library still has an active runtime.", false);
    note.append(actionButton("Stop active game", library.runtime.gameId, "stop", locked));
    runtimeRoot.append(note);
  }
  if (focusKey) {
    const controls = [...document.querySelectorAll("[data-focus-key]")];
    const matching = controls.find((node) => node.dataset.focusKey === focusKey && !node.disabled);
    const title = controls.find((node) => node.dataset.focusKey === `${focusKey.split(":")[0]}:title`);
    (matching ?? title ?? refreshButton).focus();
  }
}

function refresh() {
  if (refreshInFlight !== null) return refreshInFlight;
  refreshInFlight = loadLibrary().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

async function loadLibrary() {
  const sequence = ++refreshSequence;
  let closed = false;
  try {
    const response = await fetch("/api/games", { cache: "no-store", signal: timeoutSignal(5_000) });
    const result = await response.json();
    if (sequence !== refreshSequence) return;
    closed = result.error === "PLAYERS_CLOSED";
    if (!response.ok) throw new Error("Library unavailable");
    library = result;
    if (pending === null && library.runtime?.status === "running") lastStarted = library.runtime.gameId;
    unavailable = siteClosed = false;
  } catch {
    if (sequence !== refreshSequence) return;
    unavailable = true;
    siteClosed = closed;
  }
  render();
}

function confirmEndSession(gameId, operation) {
  const current = library.games.find((game) => game.id === library.runtime?.gameId)?.name ?? "the active game";
  const next = library.games.find((game) => game.id === gameId)?.name ?? "this game";
  document.querySelector("#confirm-description").textContent = operation === "stop"
    ? `Stopping ${current} ends its current session for all players.`
    : `Starting ${next} stops ${current} and ends its current session for all players.`;
  return new Promise((resolve) => {
    const cancel = document.querySelector("#cancel-action");
    const proceed = document.querySelector("#continue-action");
    const finish = (accepted) => {
      cancel.removeEventListener("click", onCancel);
      proceed.removeEventListener("click", onContinue);
      dialog.removeEventListener("cancel", onEscape);
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      resolve(accepted);
    };
    const onCancel = () => finish(false);
    const onContinue = () => finish(true);
    const onEscape = (event) => { event.preventDefault(); finish(false); };
    cancel.addEventListener("click", onCancel);
    proceed.addEventListener("click", onContinue);
    dialog.addEventListener("cancel", onEscape);
    // Safari before 15.4 has no <dialog> methods: fall back to showing the box in place.
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  });
}

async function runAction(gameId, operation) {
  if (library.surface === "player") return;
  if (pending !== null || dialog.open) return;
  // Keep the runtime whose session the host agreed to end, even if another tab
  // changes it during confirmation. The server then rejects the stale action.
  const activeGameId = library.runtime?.gameId ?? "";
  const runtimeRevision = library.runtime?.revision ?? "";
  if (activeGameId && !await confirmEndSession(gameId, operation)) return;
  pending = { gameId, operation };
  feedbackSequence += 1;
  feedbackContext = null;
  if (operation === "start") lastStarted = gameId;
  // Discard any response captured before this mutation began.
  refreshSequence += 1;
  feedbackRoot.textContent = operation === "start" ? "Starting game…" : "Stopping game…";
  render();
  try {
    const response = await fetch(`/api/games/${gameId}/${operation}`, {
      method: "POST",
      headers: { "x-nexus-action": "1", "x-nexus-active-game": activeGameId,
        "x-nexus-runtime-revision": runtimeRevision },
      signal: timeoutSignal(45_000),
    });
    const result = await response.json();
    if (response.ok) feedbackContext = { gameId, status: operation === "start" ? "running" : "stopped" };
    feedbackRoot.textContent = response.ok
      ? (operation === "start" ? "Game ready. Choose Open game to play." : "Game stopped.")
      : (errors[result.error] ?? "The action could not be completed. Refresh its status and try again.");
  } catch {
    feedbackRoot.textContent = "The connection was interrupted. Review the current status before trying again.";
  } finally {
    pending = null;
    refreshSequence += 1;
    // Let a pre-completion poll finish, then request the definitive state.
    if (refreshInFlight !== null) await refreshInFlight;
    await refresh();
  }
}

async function setPlayerAccess(operation) {
  if (accessPending) return;
  accessPending = true;
  feedbackSequence += 1;
  feedbackContext = null;
  refreshSequence += 1;
  feedbackRoot.textContent = operation === "open" ? "Opening the player site…" : "Closing the player site…";
  render();
  try {
    const response = await fetch(`/api/players/${operation}`, {
      method: "POST", headers: { "x-nexus-action": "1" }, signal: timeoutSignal(10_000),
    });
    const result = await response.json();
    feedbackRoot.textContent = response.ok
      ? (operation === "open" ? "The player site is open." : "The player site is closed and everyone was disconnected.")
      : ({
        AUDIT_UNAVAILABLE: "Nexus could not write its audit log, so the player site stays closed. Check free disk space and the Nexus host console.",
        PLAYERS_CHANGED: "The player site was changed from another device. Check its status and try again.",
        ACTION_FORBIDDEN: errors.ACTION_FORBIDDEN,
      }[result.error] ?? "The player site could not be changed. Check its status and try again.");
  } catch {
    feedbackRoot.textContent = operation === "close"
      ? "Nexus did not confirm that the player site closed. Stop the tunnel on the server or in Cloudflare instead."
      : "The connection was interrupted. Check the player site's status before trying again.";
  } finally {
    accessPending = false;
    refreshSequence += 1;
    if (refreshInFlight !== null) await refreshInFlight;
    await refresh();
  }
}

refreshButton.addEventListener("click", () => void refresh());
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 1_000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
