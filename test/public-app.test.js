import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const qrSource = await readFile(new URL("../public/qr.js", import.meta.url), "utf8");

// Small DOM boundary double; behavior is exercised by the actual portal script.
async function portal(initial, { qr = false, origin = "http://nexus.test:3000", clipboard, share } = {}) {
  const nodes = new Map();
  const document = new EventTarget();
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.dataset = {};
      this.children = [];
      this.textContent = "";
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute() {}
    focus() { document.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  for (const id of ["games", "table", "library-status", "runtime-status", "action-feedback", "confirm-action",
    "refresh-library", "confirm-description", "cancel-action", "continue-action"]) {
    nodes.set(`#${id}`, new Element("div"));
  }
  const walk = (node) => [node, ...node.children.flatMap(walk)];
  document.createElement = (tag) => new Element(tag);
  document.querySelector = (selector) => nodes.get(selector);
  document.querySelectorAll = () => [...nodes.values()].flatMap(walk).filter((node) => node.dataset.focusKey);
  document.activeElement = null;
  let state = initial;
  let networkError = false;
  let libraryOk = true;
  let actionResponse = { ok: true, payload: {} };
  let actionHandler = null;
  const calls = [];
  const context = createContext({
    document, window: { location: { origin } }, URL, TextEncoder,
    AbortSignal, AbortController, setInterval() {}, setTimeout() {}, clearTimeout() {},
    ...(clipboard || share ? { navigator: { clipboard, share } } : {}), fetch: async (path, options) => {
      calls.push({ path, options });
      if (networkError) throw new Error("offline");
      if (options.method === "POST") {
        if (actionHandler) await actionHandler();
        return { ok: actionResponse.ok, json: async () => actionResponse.payload };
      }
      return { ok: libraryOk, json: async () => structuredClone(state) };
    },
  });
  if (qr) runInContext(qrSource, context);
  runInContext(source, context);
  await runInContext("refresh()", context);
  return {
    nodes, calls,
    controls: () => document.querySelectorAll(),
    text: (id) => walk(nodes.get(`#${id}`)).map((node) => node.textContent).join(" "),
    refresh: () => runInContext("refresh()", context),
    act: (id, action) => runInContext(`runAction(${JSON.stringify(id)}, ${JSON.stringify(action)})`, context),
    setState(value, ok = true) { state = value; libraryOk = ok; },
    setOffline(value) { networkError = value; },
    setActionResponse(value) { actionResponse = value; },
    setActionHandler(value) { actionHandler = value; },
    document,
  };
}

const game = (id = "game-a", extra = {}) => ({
  id, name: id, players: { min: 1, max: 4 }, capabilities: { tvLess: true }, status: "configured", ...extra,
});
const library = (games, runtime = null, busy = false) => ({ games, runtime, busy });

test("player portal waits for the host, opens ready games and never offers lifecycle actions, including offline", async () => {
  const state = { ...library([game("game-a", { status: "unavailable" })]), surface: "player" };
  const p = await portal(state);
  assert.match(p.text("table"), /Waiting for the host/);
  assert.equal(p.controls().some((node) => /:(start|stop)$/.test(node.dataset.focusKey)), false);
  p.setState({ ...state, ...library([game("game-a", { status: "running", playUrl: "/games/game-a/" })],
    { gameId: "game-a", status: "running" }) });
  await p.refresh();
  assert.equal(p.controls().find((node) => node.tagName === "a").href, "http://nexus.test:3000/games/game-a/");
  await p.act("game-a", "stop");
  await p.act("game-b", "start");
  assert.equal(p.calls.some((call) => call.options.method === "POST"), false);
  p.setOffline(true);
  await p.refresh();
  assert.equal(p.controls().some((node) => /:(start|stop)$/.test(node.dataset.focusKey)), false);
  assert.equal(p.controls().some((node) => node.tagName === "a"), false);
});

test("a player's open page tells a closed table from a lost connection and recovers by itself", async () => {
  const state = { ...library([game("game-a", { status: "running", playUrl: "/games/game-a/" })], { gameId: "game-a", status: "running" }), surface: "player" };
  const p = await portal(state);
  p.setState({ error: "PLAYERS_CLOSED" }, false);
  await p.refresh();
  assert.match(p.text("runtime-status"), /host has closed the table/);
  assert.match(p.text("library-status"), /table is closed/);
  assert.equal(p.controls().some((node) => node.tagName === "a"), false);
  p.setOffline(true);
  await p.refresh();
  assert.match(p.text("runtime-status"), /connection dropped.*updates by itself/);
  assert.doesNotMatch(p.text("library-status"), /closed|paused/);
  p.setOffline(false);
  p.setState(state);
  await p.refresh();
  assert.doesNotMatch(p.text("runtime-status"), /closed|dropped/);
  assert.equal(p.controls().find((node) => node.tagName === "a").href, "http://nexus.test:3000/games/game-a/");
});

test("host page operates the player site, and can still close it while a game action runs or offline", async () => {
  const running = [library([game("game-a", { status: "running", playUrl: "/games/game-a/" })], { gameId: "game-a", status: "running" }, true)][0];
  const p = await portal({ ...running, players: { open: false } });
  const button = () => p.controls().find((node) => node.dataset.focusKey === "players:switch");
  assert.equal(button().textContent, "Open player site");
  assert.match(p.text("runtime-status"), /player site is closed/);
  p.setState({ ...running, players: { open: true } });
  button().dispatchEvent(new Event("click"));
  await new Promise((done) => setTimeout(done, 5));
  assert.equal(p.calls.find((call) => call.options.method === "POST").path, "/api/players/open");
  assert.equal(button().textContent, "Close player site");
  p.setOffline(true);
  await p.refresh();
  assert.equal(button().disabled, false, "closing is offered even when the connection looks lost");
  button().dispatchEvent(new Event("click"));
  await new Promise((done) => setTimeout(done, 5));
  assert.match(p.text("action-feedback"), /did not confirm.*Stop the tunnel/);

  const lan = await portal(library([game()]));
  assert.equal(lan.controls().some((node) => node.dataset.focusKey === "players:switch"), false);
});

test("portal preserves focus on polling, shows same-origin ready links and pauses controls offline", async () => {
  const p = await portal(library([game()]));
  const start = p.controls().find((node) => node.dataset.focusKey === "game-a:start");
  start.focus();
  await p.refresh();
  assert.equal(p.document.activeElement, start);
  assert.ok(p.controls().includes(start), "unchanged poll must preserve the actual focused node");
  assert.equal(p.controls().filter((node) => node.tagName === "a").length, 0);

  p.setState(library([game("game-a", {
    status: "running", playUrl: "/games/game-a/", boardUrl: "/games/game-a/board/",
  })], { gameId: "game-a", status: "running" }));
  await p.refresh();
  assert.deepEqual(p.controls().filter((node) => node.tagName === "a").map((node) => node.href), [
    "http://nexus.test:3000/games/game-a/", "http://nexus.test:3000/games/game-a/board/",
  ]);
  p.setOffline(true);
  await p.refresh();
  assert.match(p.text("library-status"), /Connection lost/);
  assert.equal(p.controls().filter((node) => node.tagName === "a").length, 0);
  assert.ok(p.controls().find((node) => node.textContent === "Stop game").disabled);
  assert.equal(p.controls().find((node) => node.textContent === "Retry stop active game").disabled, false);
  p.setOffline(false);
  await p.refresh();
  assert.equal(p.controls().find((node) => node.textContent === "Stop game").disabled, false);
});

test("portal disables switching during cleanup and can stop a removed registration", async () => {
  const p = await portal(library([game("game-b")], { gameId: "game-a", status: "failed" }));
  assert.equal(p.controls().find((node) => node.textContent === "Switch to this game").disabled, true);
  assert.equal(p.controls().find((node) => node.textContent === "Stop active game").disabled, false);
  assert.match(p.text("runtime-status"), /Cleanup is unresolved/);
});

test("portal confirms switching and retains the originally confirmed runtime in its request", async () => {
  const p = await portal(library([game(), game("game-b")], { gameId: "game-a", revision: "original-session", status: "running" }));
  let action = p.act("game-b", "start");
  assert.equal(p.nodes.get("#confirm-action").open, true);
  assert.match(p.text("confirm-description"), /stops game-a/);
  p.nodes.get("#cancel-action").dispatchEvent(new Event("click"));
  await action;
  assert.equal(p.calls.filter((call) => call.options.method === "POST").length, 0);

  action = p.act("game-b", "start");
  p.setState(library([game(), game("game-b")], { gameId: "game-b", status: "running" }));
  await p.refresh();
  p.setActionResponse({ ok: false, payload: { error: "RUNTIME_CHANGED" } });
  p.nodes.get("#continue-action").dispatchEvent(new Event("click"));
  await action;
  const post = p.calls.find((call) => call.options.method === "POST");
  assert.equal(post.path, "/api/games/game-b/start");
  assert.equal(post.options.headers["x-nexus-active-game"], "game-a");
  assert.equal(post.options.headers["x-nexus-runtime-revision"], "original-session");
  assert.equal(post.options.headers["x-nexus-action"], "1");
  assert.match(p.text("action-feedback"), /active game changed/);
});

test("portal hides ready links during mutations, handles failure and refreshes to recover", async () => {
  const p = await portal(library([game()]));
  let finish;
  p.setActionHandler(() => new Promise((resolve) => { finish = resolve; }));
  const action = p.act("game-a", "start");
  assert.ok(p.controls().find((node) => node.textContent === "Start game").disabled);
  p.setState(library([game("game-a", { status: "running", playUrl: "/games/game-a/" })], {
    gameId: "game-a", status: "running",
  }));
  await p.refresh();
  assert.equal(p.controls().filter((node) => node.tagName === "a").length, 0);
  p.setActionResponse({ ok: false, payload: { error: "LIFECYCLE_FAILED", detail: "secret-command-token" } });
  p.setState(library([game("game-a", { status: "failed", message: "Try starting again." })]));
  finish();
  await action;
  assert.match(p.text("action-feedback"), /game action failed/);
  assert.equal(p.text("action-feedback").includes("secret-command-token"), false);
  assert.equal(p.controls().find((node) => node.textContent === "Start game").disabled, false);
});

for (const operation of ["start", "stop"]) {
  test(`portal retains the confirmed revision for ${operation} when the same game restarts`, async () => {
    const p = await portal(library([game()], { gameId: "game-a", revision: "old-session", status: "running" }));
    const action = p.act("game-a", operation);
    p.setState(library([game()], { gameId: "game-a", revision: "replacement-session", status: "running" }));
    await p.refresh();
    p.nodes.get("#continue-action").dispatchEvent(new Event("click"));
    await action;
    const post = p.calls.find((call) => call.options.method === "POST");
    assert.equal(post.options.headers["x-nexus-active-game"], "game-a");
    assert.equal(post.options.headers["x-nexus-runtime-revision"], "old-session");
  });
}

test("portal sends explicit empty session preconditions when starting with no runtime", async () => {
  const p = await portal(library([game()]));
  await p.act("game-a", "start");
  const post = p.calls.find((call) => call.options.method === "POST");
  assert.equal(post.options.headers["x-nexus-active-game"], "");
  assert.equal(post.options.headers["x-nexus-runtime-revision"], "");
});

test("portal keeps a failed start on the table only until another game is started", async () => {
  const failed = game("game-a", { status: "failed", failureReason: "startup", message: "The game could not run." });
  const p = await portal(library([game(), game("game-b")]));
  p.setActionResponse({ ok: false, payload: { error: "LIFECYCLE_FAILED" } });
  p.setActionHandler(() => p.setState(library([failed, game("game-b")])));
  await p.act("game-a", "start");
  assert.match(p.text("table"), /Didn’t start/);

  p.setActionResponse({ ok: true, payload: {} });
  p.setActionHandler(() => p.setState(library([failed, game("game-b", { status: "running", playUrl: "/games/game-b/" })],
    { gameId: "game-b", status: "running" })));
  await p.act("game-b", "start");
  assert.doesNotMatch(p.text("table"), /Didn’t start/);

  // The server keeps game-a's earlier failure; stopping game-b must not put it back on the table.
  const stop = p.act("game-b", "stop");
  p.setActionHandler(() => p.setState(library([failed, game("game-b", { status: "stopped" })])));
  p.nodes.get("#continue-action").dispatchEvent(new Event("click"));
  await stop;
  assert.match(p.text("table"), /Nothing on the table/);
  assert.match(p.text("games"), /The game could not run/, "the old failure stays on its library tag");
});

const running = (extra = {}) => library([game("game-a", {
  status: "running", playUrl: "/games/game-a/", boardUrl: "/games/game-a/board/", ...extra,
})], { gameId: "game-a", status: "running" });
const walkAll = (node) => [node, ...node.children.flatMap(walkAll)];
const images = (p) => walkAll(p.nodes.get("#table")).filter((node) => node.tagName === "img");
const tickets = (p) => p.controls().filter((node) => /-qr$/.test(node.dataset.focusKey));

test("portal prints QR tickets only for ready same-origin links and removes them when locked", async () => {
  const none = await portal(running());
  assert.equal(tickets(none).length, 0, "no QR without the generator");
  assert.equal(none.controls().filter((node) => node.tagName === "a").length, 2, "links still work without it");

  const p = await portal(library([game()]), { qr: true });
  assert.equal(tickets(p).length, 0, "nothing to share before ready");

  p.setState(running());
  await p.refresh();
  assert.deepEqual(tickets(p).map((node) => node.dataset.focusKey), ["game-a:play-qr", "game-a:board-qr"]);
  assert.equal(images(p).length, 2);
  assert.match(images(p)[0].src, /^data:image\/svg\+xml,%3Csvg/);
  assert.match(decodeURIComponent(images(p)[0].src), /fill="#2b1a0e"/, "printed in the table's walnut ink");
  assert.doesNotMatch(p.text("table"), /https?:\/\//, "the join URL itself is not shown");
  assert.doesNotMatch(p.text("table"), /local-only address/);

  // Mutations and lost connections remove the links, and their QR codes with them.
  p.setOffline(true);
  await p.refresh();
  assert.equal(images(p).length, 0);
  assert.equal(tickets(p).length, 0);
});

test("portal copies the absolute link when a QR ticket is pressed and keeps focus on it", async () => {
  const written = [];
  const p = await portal(running(), { qr: true, clipboard: { writeText: async (text) => { written.push(text); } } });
  const ticket = tickets(p).find((node) => node.dataset.focusKey === "game-a:play-qr");
  ticket.focus();
  ticket.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(written, ["http://nexus.test:3000/games/game-a/"]);
  assert.match(p.text("action-feedback"), /game link was copied/);
  const stamped = tickets(p).find((node) => node.dataset.focusKey === "game-a:play-qr");
  assert.match(stamped.className, /copied/);
  assert.equal(p.document.activeElement, stamped);

  const blocked = await portal(running(), { qr: true });
  tickets(blocked)[0].dispatchEvent(new Event("click"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(blocked.text("action-feedback"), /blocked copying/);
});

test("portal shares the game link from the phone's own menu, and only where there is one", async () => {
  const button = (p) => p.controls().filter((node) => /-share$/.test(node.dataset.focusKey));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  assert.equal(button(await portal(running(), { qr: true, clipboard: {} })).length, 0, "a plain-http page has no share menu");
  assert.equal(button(await portal(library([game()]), { qr: true, share: async () => undefined })).length, 0, "nothing to share before ready");

  const shared = [];
  const written = [];
  let answer = async () => undefined;
  const p = await portal({ ...running(), surface: "player", publicOrigin: "https://play.nexus.test" }, { qr: true,
    clipboard: { writeText: async (text) => { written.push(text); } }, share: (data) => { shared.push({ ...data }); return answer(); } });
  assert.deepEqual(button(p).map((node) => [node.textContent, node.dataset.focusKey]), [["Share the link", "game-a:play-share"]],
    "for the game, not for the board display");
  button(p)[0].dispatchEvent(new Event("click"));
  assert.deepEqual(shared, [{ title: "game-a", text: "Join my table in game-a", url: "https://play.nexus.test/games/game-a/" }],
    "opened inside the tap itself");
  answer = async () => { throw Object.assign(new Error("closed"), { name: "AbortError" }); };
  button(p)[0].dispatchEvent(new Event("click"));
  await settle();
  assert.deepEqual([written.length, p.text("action-feedback")], [0, ""], "closing the menu is not an error");
  answer = async () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); };
  button(p)[0].dispatchEvent(new Event("click"));
  await settle();
  assert.deepEqual(written, ["https://play.nexus.test/games/game-a/"]);
  assert.match(p.text("action-feedback"), /game link was copied.*to your friends/);
});

test("portal warns that a QR built from a loopback origin only works on the host", async () => {
  const p = await portal(running(), { qr: true, origin: "http://localhost:3000" });
  assert.match(p.text("table"), /local-only address/);
});

test("configured player origin feeds Open links, QR codes and copies even from localhost", async () => {
  const written = [];
  const state = { ...running(), publicOrigin: "http://192.168.10.210:3001" };
  const p = await portal(state, { qr: true, origin: "http://localhost:3001",
    clipboard: { writeText: async (text) => { written.push(text); } } });
  const expected = ["http://192.168.10.210:3001/games/game-a/", "http://192.168.10.210:3001/games/game-a/board/"];
  assert.deepEqual(p.controls().filter((node) => node.tagName === "a").map((node) => node.href), expected);
  const qrContext = createContext({ TextEncoder });
  runInContext(qrSource, qrContext);
  assert.deepEqual(images(p).map((node) => node.src), expected.map((href) =>
    runInContext(`nexusQr.toDataUrl(${JSON.stringify(href)}, {quietZone:3,dark:"#2b1a0e",finder:"#234a3f",light:"#fbf5e8"})`, qrContext)));
  assert.doesNotMatch(p.text("table"), /local-only address/);
  for (const ticket of tickets(p)) {
    ticket.dispatchEvent(new Event("click"));
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(written, expected);
  assert.ok(p.calls.every((call) => call.path === "/api/games"), "administration stays on the portal origin");
  p.setState({ ...state, publicOrigin: "http://nexus.lan:3001" });
  await p.refresh();
  assert.equal(p.text("action-feedback"), "", "old copied-link feedback expires when the address changes");
  assert.equal(p.controls().find((node) => node.tagName === "a").href, "http://nexus.lan:3001/games/game-a/");
});

test("portal distinguishes running crashes, startup failures and cleanup, and expires success feedback", async () => {
  const p = await portal(library([game()]));
  p.setActionHandler(() => p.setState(running()));
  await p.act("game-a", "start");
  assert.match(p.text("action-feedback"), /Game ready/);
  await p.refresh();
  assert.match(p.text("action-feedback"), /Game ready/, "unchanged polling keeps useful feedback");
  const crashed = library([game("game-a", { status: "failed", failureReason: "runtime-exit", message: "The game stopped unexpectedly." })]);
  p.setState(crashed);
  await p.refresh();
  assert.match(p.text("table"), /Game stopped unexpectedly/);
  assert.doesNotMatch(p.text("table"), /Didn’t start/);
  assert.equal(p.text("action-feedback"), "");
  assert.equal(p.controls().filter((node) => node.tagName === "a").length, 0);

  let finish;
  p.setActionHandler(() => new Promise((resolve) => { finish = resolve; }));
  const retry = p.act("game-a", "start");
  assert.doesNotMatch(p.text("table"), /game stopped unexpectedly/i, "retrying hides the prior failure note");
  p.setState(running());
  finish();
  await retry;

  // A tab opened during play must also retain that game's later crash on the table.
  const other = await portal(running());
  other.setState(crashed);
  await other.refresh();
  assert.match(other.text("table"), /Game stopped unexpectedly/);
  other.setState(library([game("game-a", { status: "failed", failureReason: "cleanup" })], { gameId: "game-a", status: "failed" }));
  await other.refresh();
  assert.match(other.text("table"), /Cleanup needs attention/);
  other.setState(library([game("game-a", { status: "failed" })]));
  await other.refresh();
  assert.match(other.text("table"), /Game failed/);
});

test("portal does not retain a late successful start response after the game has already crashed", async () => {
  const p = await portal(library([game()]));
  p.setActionHandler(() => p.setState(library([game("game-a", { status: "failed", failureReason: "runtime-exit" })])));
  await p.act("game-a", "start");
  assert.equal(p.text("action-feedback"), "");
  assert.match(p.text("table"), /Game stopped unexpectedly/);
});

test("a clipboard completion cannot restore stale feedback after a crash", async () => {
  let finish;
  const p = await portal(running(), { qr: true, clipboard: {
    writeText: () => new Promise((resolve) => { finish = resolve; }),
  } });
  tickets(p)[0].dispatchEvent(new Event("click"));
  p.setState(library([game("game-a", { status: "failed", failureReason: "runtime-exit" })]));
  await p.refresh();
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.text("action-feedback"), "");
});

test("a game with a cover shows it on its box, and falls back to its letter", async () => {
  const p = await portal(library([game("game-a", { coverUrl: "/covers/game-a?v=1" }), game("game-b")]));
  const all = (node) => [node, ...node.children.flatMap(all)];
  const [first, second] = p.nodes.get("#games").children.map(all);
  const picture = first.find((node) => node.tagName === "img");
  assert.deepEqual([picture.src, picture.alt], ["/covers/game-a?v=1", ""]);
  assert.ok(first.some((node) => node.className === "glyph"), "the letter lies under the picture");
  assert.equal(second.some((node) => node.tagName === "img"), false);
  let removed = false;
  picture.remove = () => { removed = true; };
  picture.dispatchEvent(new Event("error"));
  assert.ok(removed);
});
