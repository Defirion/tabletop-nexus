# Nexus Game Authoring Guide

**Status:** Authoring guidance
**Authority:** `GAME-CONTRACT.md` is the normative compatibility contract. The decisions formerly recorded here for a later contract revision were promoted together in manifest schema 3. This guide explains their intent; it does not supersede the contract or add requirements beyond it.

Related architecture documents:

- `docs/DEPLOYMENT-MODEL.md` owns host/resource/deployment assumptions;
- `docs/LOBBY-GUIDE.md` describes the lobby every game shares;
- `docs/RELEASING-GAMES.md` is how a finished change goes live; every game's `AGENTS.md` points to it;
- `docs/REMOTE-PLAY.md` owns public-ingress, proxy-hardening, attribution, and remote-play security requirements.

This guide summarizes the consequences game authors need at the Nexus/game seam; it should not duplicate those deployment/security documents wholesale.

## Purpose

Use this guide while planning a new browser game or adapting an existing one for Tabletop Nexus. The goal is to make Nexus compatibility a normal design constraint early, while the cost of aligning games is still low.

Once the relevant expectations have been copied into a game's own plan/requirements, ordinary implementation work should follow that repository's local documentation rather than repeatedly reinterpreting this guide.

## Core principle

**Nexus knows how to run games; Nexus does not know how games work.**

That does not mean every game should invent a different operational shape. With only a small number of games, it is cheaper to standardize useful cross-game behavior now than to migrate many incompatible games later.

The selected direction is:

> **Standardize the behaviors Nexus and its operators need to rely on. Keep game rules, game-specific payloads, and implementation mechanisms game-owned.**

Be strict about lifecycle, runtime topology, browser URL behavior, readiness, session recovery, shared-state authority, and the supported player experience. Be flexible about transport choice, game rules, lobby protocol details, persistence technology, and wire payloads.

For any proposed new common rule, ask:

> **Would having every future Nexus game obey this rule materially simplify launching, routing, supervising, recovering, securing, testing, or operating the platform?**

If yes, consider standardizing the behavior. If no, leave it game-owned.

## Decisions promoted in schema 3

The R1 contract migration promoted the launch environment/private-bind and fixed readiness requirements into schema 2. The pre-R3 contract gate promoted the remaining selected requirements below into schema 3 together with validator and compatibility coverage. `GAME-CONTRACT.md` is the source of normative wording.

### NOW NORMATIVE

A schema-3 Nexus-compatible game provides this common shape:

- one Nexus-supervised production runtime;
- one Nexus-assigned private browser-facing port;
- `HOST`, `PORT`, `BASE_PATH`, and the private per-launch `NEXUS_LAUNCH_TOKEN` supplied by Nexus as environment variables;
- the runtime binds its listener to the exact supplied `HOST` rather than widening to `0.0.0.0`, `::`, or another interface;
- `BASE_PATH` uses the canonical no-trailing-slash form `/games/<game-id>`;
- the normal player landing page is available publicly at `BASE_PATH/`;
- Nexus strips `BASE_PATH` before forwarding browser game traffic to the private runtime, so private game routes remain rooted at `/`;
- the canonical runtime-management namespace is `/__nexus` and `/__nexus/*`, but Nexus reserves the first path segment ASCII case-insensitively after canonicalization so case aliases such as `/__NEXUS/*` are also never exposed through player proxying;
- production frontend content is served by that same supervised runtime rather than a separate development server;
- all required browser-facing URLs, APIs, WebSockets/SSE, redirects, and generated links work on the public Nexus origin beneath `BASE_PATH` rather than constructing direct LAN/private-port URLs;
- any game service worker is scoped so it cannot control the Nexus portal or sibling game paths;
- a fixed private Nexus readiness endpoint at `GET /__nexus/status` that echoes the launch token supplied to that runtime;
- clean shutdown on the Nexus graceful-termination signal, including listener/helper cleanup and full assigned-port release;
- complete standalone/TV-less play without a mandatory dedicated display; this is the default compatibility baseline;
- when a game advertises dedicated-display support, a canonical optional shared-board entrypoint is available publicly at `BASE_PATH/board/` from the same runtime/port;
- server-authoritative shared game state: the server is the board/source of truth and browsers are views/input surfaces;
- for session-based multiplayer games, a normal landing page that exposes currently joinable game-owned sessions/rooms and provides a way to create a new session;
- recovery from ordinary browser refresh/transient network interruption without requiring the previous TCP/WebSocket/SSE connection to survive;
- room/session/player identifiers that remain opaque to Nexus;
- only intended browser-facing artifacts/content are exposed; if files are served from disk, the runtime exposes an explicit public build/static root rather than the repository root or arbitrary server files.

### GUIDANCE ONLY

These are useful patterns but should not be core compatibility requirements yet:

- automatically reclaiming the exact prior seat when a reconnect identity is still valid;
- browser storage/cookie namespacing beyond what same-origin/base-path safety requires;
- game-specific hidden-information/redaction design beyond keeping server-only data out of public browser artifacts;
- designing for modest resource use while concrete supported deployment profiles and their limits are established from measurement;
- particular reconnect-token, backoff, snapshot, caching, or persistence strategies.

### GAME-OWNED

Nexus should not standardize these unless a concrete platform need appears:

- HTTP vs SSE vs WebSocket transport choice;
- exact room-code format;
- exact reconnect-token format, storage location, or handshake;
- exact lobby/room API or message schema;
- game-specific actions, intents, events, scoring, turn order, and rules;
- engine/reducer/state-representation structure;
- exact host-capability representation;
- exact shared-board contents, layout, controls, room/session selection or pairing mechanics beyond the canonical `BASE_PATH/board/` entrypoint;
- frontend framework, build tool, or package manager;
- persistence technology/model;
- game-specific payload/rate design, provided it fits inside Nexus/deployment-wide safety ceilings and resource limits.

### DEFERRED / OPTIONAL LATER

A richer Nexus status surface is intentionally not required now. The fixed readiness endpoint gives Nexus a stable extension point, so optional fields such as room/player counts can be added later if a real operational need appears without changing the overall architecture.

The baseline game contract also does **not** promise games a trustworthy public client IP or a particular forwarded-client header. Nexus owns transport-level client attribution and platform abuse controls. If trusted client attribution is ever exposed to games, it should be an explicit future contract rather than an accidental dependency on `X-Forwarded-For`, `CF-Connecting-IP`, or similar headers.

## Current implemented seam

`GAME-CONTRACT.md` and `src/registry.js` now define/enforce manifest schema 3. R1 explicitly retired manifest schema 1 in favor of schema 2, which removed configurable `runtime.healthPath`, required the Nexus launch environment/private bind behavior, and uses the fixed private `GET /__nexus/status` readiness surface. Schema 3 then promotes the remaining browser/session behavior without changing the private status-payload schema. Readiness payload schema 2 requires the per-launch association token so a valid-looking process that wins the probe-to-bind race cannot be mistaken for the runtime Nexus launched. The runtime supervisor implements that launch/readiness/lifecycle seam and the one-active-game policy.

`capabilities.dedicatedDisplay: true` is now a schema-3 compatibility promise requiring `BASE_PATH/board/`. Schema 3 also promotes the browser/session/shared-state requirements summarized here. The reusable public-route check lives in `src/game-compatibility.js`; game adapters additionally verify game-owned session, recovery, and state behavior.

Games migrating from an earlier manifest schema must implement the promoted browser/session obligations before updating their manifest to `schema: 3`, remove any dependency on Nexus consulting `runtime.healthPath`, consume the Nexus-provided launch environment, bind the assigned private endpoint, and implement `GET /__nexus/status` with readiness payload schema 2 as documented below. Older configured manifests fail the current library load; there is no automatic upgrade. Temporarily remove a registration while its adapter is being migrated.

## Launch environment and private bind

Nexus launches the manifest-declared runtime command and supplies these environment variables:

```text
HOST=<Nexus-selected private bind host>
PORT=<Nexus-selected private port>
BASE_PATH=/games/<game-id>
NEXUS_LAUNCH_TOKEN=<opaque unpredictable per-launch value>
```

On Linux it also supplies `NEXUS_LIFECYCLE_TOKEN`. A game does not interpret it, but every helper process it starts must inherit it unchanged.

`BASE_PATH` is supplied without a trailing slash. The public player entrypoint is the corresponding path with `/` appended, for example:

```text
https://games.example.com/games/captain-flip/
```

The runtime must bind to the exact supplied `HOST` and `PORT`. It must not replace the supplied host with a wildcard bind such as `0.0.0.0` or `::` in Nexus production mode. If the assigned bind cannot be satisfied, startup should fail rather than widening exposure.

`NEXUS_LAUNCH_TOKEN` exists only to associate the private readiness response with the specific runtime Nexus launched. The game does not generate or interpret it and must not use it as room/player identity or game authorization. Echo the exact value only in the private readiness payload. Nexus deliberately does not send the expected value in the readiness request, so a different process that happens to own the assigned port cannot satisfy the association by reflecting request data.

Development or standalone modes may use different convenient defaults; those defaults are not the Nexus production contract.

## One production runtime, not one trust boundary

Development tooling may use multiple processes. The Nexus production launch path should not.

A typical production shape is:

```text
Nexus
  |
  v
one game runtime / one private port
  |
  +-- public built/rendered HTML/CSS/JS/assets
  +-- game HTTP API, if used
  +-- SSE, if used
  +-- WebSocket endpoint, if used
  +-- private authoritative state in server memory/storage
```

HTTP, browser content, WebSocket upgrades, and SSE used by the game must all be reachable through that one Nexus-assigned browser-facing port. A separate Vite/dev server or secondary browser-facing production port is not part of the supported Nexus runtime shape.

Serving frontend content from the runtime does not make private server state public. Dynamically rendered or embedded assets are fine. If the runtime serves files from disk, it must expose only an explicit public build/static directory, not the repository root or arbitrary server files.

Credentials, private configuration, authoritative state, and any information the game intentionally keeps server-only must stay outside the browser-facing content surface. Stronger hidden-information/anti-cheat rules remain game-owned because Nexus is primarily intended for small trusted groups rather than competitive hosting.

For supported remote play, the process-isolation boundary is separate from the one-runtime topology: the game execution context must be isolated from Nexus control-plane access as required by `docs/DEPLOYMENT-MODEL.md` and `docs/REMOTE-PLAY.md`. One supervised process does not imply that it should share Nexus's OS security identity.

## Nexus readiness status versus game health

Nexus readiness and game-owned diagnostics are deliberately separate concepts.

The selected Nexus management surface is:

```http
GET /__nexus/status
```

with at least:

```json
{
  "schema": 2,
  "ready": true,
  "launchToken": "<exact NEXUS_LAUNCH_TOKEN value>"
}
```

`ready` has one platform meaning:

> **Nexus may route players to this runtime.**

The endpoint is private to the Nexus-to-game runtime seam. It is queried directly on the Nexus-assigned private host/port and is not exposed as a public player route under `BASE_PATH`.

`/__nexus` is the canonical spelling of the reserved private runtime-management namespace. At the player proxy, after the same path canonicalization used for security decisions and removal of `BASE_PATH`, Nexus compares the **first path segment** to ASCII `__nexus` case-insensitively. A target whose first segment is `__nexus` under that ASCII comparison is rejected whether it uses lowercase, uppercase, mixed case, or an encoded form that canonicalizes to one of those case aliases. This closes the boundary independently of whether a game's framework/router treats private routes case-sensitively. Games must not place player APIs/assets under any such case alias of the reserved segment.

The reservation is a whole-segment rule, not a textual prefix rule: near names such as `/__nexusx/...` or `/__nexus-status/...` remain game-owned ordinary paths if the game chooses to define them.

For the current status schema:

- a well-formed status response returns HTTP `200` with a JSON object and `Content-Type: application/json`, whether `ready` is `true` or `false`;
- `schema` is the integer status-payload schema version and is currently `2`; payload schema 1 is not accepted because it did not associate readiness with the launched runtime;
- `ready` is a required boolean;
- `launchToken` is required and exactly echoes the `NEXUS_LAUNCH_TOKEN` from that runtime's environment;
- Nexus does not send the expected launch token in the request;
- readers ignore unknown fields when the declared status schema is supported, allowing optional fields to be added compatibly;
- a missing/mismatched launch token, timeout, connection failure, non-`200`, malformed JSON, missing/invalid required fields, or an unsupported status schema is treated as **not ready** and surfaced through Nexus lifecycle/startup handling rather than routed to players.

Conceptually:

```text
process unreachable / invalid status / wrong launch token
    -> runtime unavailable or startup failure

/__nexus/status valid for this launch, ready=false
    -> starting / not ready

/__nexus/status valid for this launch, ready=true
    -> running / ready for players
```

Games may independently keep endpoints such as `/healthz`, metrics, database checks, or diagnostics for their own use. Nexus does not need to know or interpret them.

Future fields such as `rooms` or `players` may be added only if Nexus develops a genuine operational need. They are not baseline requirements.

## `BASE_PATH`, prefix stripping, and same-origin behavior

A game mounted at:

```text
https://games.example.com/games/captain-flip/
```

receives:

```text
BASE_PATH=/games/captain-flip
```

Nexus owns the public mount prefix and strips it before proxying an ordinary player request to the private runtime. For example:

```text
browser requests:  /games/captain-flip/api/rooms
runtime receives:  /api/rooms

browser upgrades:  /games/captain-flip/ws
runtime receives:  /ws

optional board:    /games/captain-flip/board/
runtime receives:  /board/

browser requests:  /games/captain-flip/__nexus/status
Nexus rejects:      reserved private management namespace; never forwarded

browser requests:  /games/captain-flip/__NEXUS/status
Nexus rejects:      ASCII case alias of reserved management segment; never forwarded

near-name control: /games/captain-flip/__nexusx/status
runtime may receive:/__nexusx/status if the game defines it
```

The reserved-management rejection is applied after the public path has been canonicalized/validated. Encoded or traversal-like forms that resolve to the reserved segment cannot bypass it, and ASCII case folding for the whole first segment prevents a case-insensitive backend router from creating an alias around the proxy boundary.

The game therefore keeps ordinary private routes rooted at `/`, while using `BASE_PATH` when producing browser-facing URLs and build configuration. The canonical `/__nexus` namespace and all ASCII case aliases of that first segment are the exception: they are reserved to Nexus management and are not available for public game routes.

Browser navigation, HTML/CSS/JS/assets, APIs, WebSockets, SSE/EventSource connections, redirects, generated links, cookies where used, and service-worker scope where used must remain compatible with that public mount.

All required browser traffic should return to the public Nexus origin beneath the game's `BASE_PATH`, rather than constructing LAN hosts, development ports, or direct private game-server URLs.

Conceptually:

```text
Browser
   |
   | HTTPS / WSS / same-origin game traffic
   v
Nexus public route: /games/<id>/...
   |
   | validate/canonicalize; ASCII-case-fold first segment for reserved-name check;
   | deny if it equals __nexus; otherwise strip /games/<id> and proxy privately
   v
Nexus-assigned game HOST:PORT
```

The game should not need to know Nexus's LAN/public hostname, Cloudflare setup, TLS termination details, or its private port from browser code.

Development URLs such as `localhost:5173` are fine for development. They are not part of the Nexus production runtime contract.

## Player presentation identity versus game-session identity

Nexus may maintain a small browser-local player profile so a friend does not have to type the same display name separately in every game.

Two concepts must remain distinct:

```text
presentation
  display name: "Alex"
  optional opaque Nexus browser/profile ID: nexus-client-...

in-game identity
  room/session
  seat/player record
  reconnect credential/token
  host/player capability
```

The **display name is presentation data**, not identity proof. It need not be unique, it may be editable, and two players may use the same name.

An opaque Nexus browser/profile ID, if used, must remain distinct from the display name. It identifies a Nexus browser profile for platform convenience; it is not automatically a game's seat ID, reconnect credential, authorization token, or admission decision.

Games continue to own room/session/seat identity and reconnect authority. A game may use a Nexus-provided display name as the suggested/default player name, while issuing and validating its own game-session identity for reconnect and authorization.

The exact handoff mechanism for the optional Nexus presentation profile is still to be selected before it becomes a compatibility requirement. Nexus sets no cookie and gives games no visitor identifier, so do not build a game protocol that expects one.

## Sessions, room browsing, and reconnect behavior

The exact room protocol remains game-owned, but the common player experience should be standardized for session-based multiplayer games.

The normal game landing page should:

- show currently joinable game-owned sessions/rooms;
- let the player create a new game session;
- let the player join an appropriate existing session;
- use a Nexus-provided display name as a default when the future presentation-profile handoff is available, without treating that name as reconnect authority.

This is a browser/player behavior requirement, not a Nexus room API. Nexus does not parse room objects, decide which rooms are joinable, or own admission rules.

Reconnect behavior should satisfy these outcomes:

- a transient transport disconnect does not require the old network connection to survive;
- refreshing/reopening the browser can recover authoritative current game state when the game/session still permits recovery;
- reconnect should not create duplicate shared state merely because the old transport disappeared;
- room/session/player identifiers remain opaque to Nexus;
- the game owns admission, room lifecycle, host/player roles, and game-specific authorization.

A page that is still open when its game leaves the table should say so instead of reconnecting for ever. `GAME-CONTRACT.md`, "When a game leaves the table", has the answer to look for; `table-watch` in Captain Flip, Pirate Island and Crosswire is the same small file and can be copied.

Automatic reclaim of the exact prior seat is strongly preferred when the game's identity model supports it. Reconnect tokens/session identifiers are a common pattern, but their exact format, storage, validation, and handshake remain game-owned.

## Server authority: the server is the board

For the class of multiplayer tabletop games Nexus targets, shared game state should be server-authoritative.

Browsers send player intent/input and render the server's current projection of the game. They do not independently own the canonical board and later reconcile competing versions.

This gives Nexus-compatible games a common operational model:

- one source of truth for shared state;
- reconnect can restore the current board from the runtime;
- all player devices converge on the same state;
- browsers remain replaceable views/input surfaces;
- persistence and game switching are easier to reason about;
- games that do contain private information have a natural place to keep it.

Nexus still does not understand the board, rules, actions, or payloads.

## Standardize behavior, not transport choice

Valid games may use:

- request/response HTTP;
- Server-Sent Events;
- WebSockets;
- combinations of the above.

Nexus routes/proxies these transports but does not interpret game messages.

A contract can require same-origin/base-path safety and reconnectable behavior without requiring every game to use the same network protocol.

## Client attribution belongs to Nexus unless explicitly contracted

The baseline game seam does not guarantee a trustworthy player IP address or specific forwarded header.

Nexus/remote-play infrastructure owns canonical transport attribution for platform rate limits, anomaly signals, and abuse controls. Games should not make security or player-identity decisions by blindly trusting `X-Forwarded-For`, `Forwarded`, `CF-Connecting-IP`, or similar headers received at the private runtime.

This is also a poor substitute for game identity: several friends on the same couch/network may share one apparent public IP.

If a future game genuinely needs trusted client attribution, define that as an explicit contract extension rather than depending on incidental proxy headers.

## TV-less is the baseline; optional shared-board mode is canonicalized

A compatible game must be fully playable without requiring a dedicated TV/board client. This standalone or **TV-less mode is the default Nexus compatibility mode**.

Nexus treats an extra screen as an optional presentation role rather than a required device type:

```text
standalone / TV-less mode
    mandatory; phones/shared browser are sufficient for complete play

shared-board / "TV-yes" mode
    optional enhancement on a TV, tablet, monitor, laptop, or other browser
```

When a game advertises dedicated-display support, it must expose the canonical public entrypoint:

```text
BASE_PATH/board/
```

For example:

```text
https://games.example.com/games/captain-flip/board/
```

That route is served by the same supervised game runtime and stays under the same Nexus origin/base path. It is not a second runtime, port, or privileged Nexus/admin surface.

For a session-based game, `BASE_PATH/board/` may first show a game-owned room/session chooser or pairing flow and then attach the display to the selected game. Nexus does not need to understand room IDs, pairing codes, board payloads, or whether the board is read-only versus interactive. If the game grants special board controls, the game owns any required authorization; opening the canonical board route does not confer Nexus or game-host authority by itself.

The shared board may make play more convenient or expressive: it can show communal state, animations, turn context, scoring, or other information that is useful on a large screen. But required information or controls must still be available through the standalone path so removing the extra screen never makes the game unplayable.

Games that do not advertise dedicated-display support have no `BASE_PATH/board/` compatibility requirement.

## Shutdown and process behavior

The production runtime should remain attached to the process Nexus starts and must not daemonize away from supervision.

On the supported Linux runtime, Nexus initiates normal graceful shutdown with `SIGTERM`. Other supported platforms may use the documented platform equivalent.

When Nexus requests normal termination, the game must cleanly shut down, including:

- stop accepting new game traffic;
- close HTTP/WS/SSE listeners;
- release the Nexus-assigned port;
- terminate helper/child processes it owns;
- leave no background runtime that prevents the next game from starting cleanly.

Nexus uses a forced-termination fallback after a timeout. The fallback protects the platform from a hung game; it is not the normal compatibility path.

## Browser state and shared-origin hygiene

Because games share one public origin under different paths, avoid unnecessary cross-game coupling.

A service worker, when used, **must** remain scoped beneath the game's own `BASE_PATH` and must never control the Nexus portal or sibling game paths.

Useful additional guidance includes:

- namespace localStorage/sessionStorage keys by game;
- scope cookies to the game path where practical;
- do not assume ownership of all origin-wide browser storage;
- do not store Nexus/cloud infrastructure credentials in browser state.

## Existing-game lessons

### Pirate Island

Pirate Island was already close to the selected production shape before its migration:

- one LAN server;
- built frontend served by that server;
- JSON room APIs;
- SSE state updates;
- `/healthz` for its own health semantics;
- `HOST` and `PORT` already supported.

Its adapter declares schema 3. It supplies the fixed private `/__nexus/status` surface with readiness payload schema 2, exact `NEXUS_LAUNCH_TOKEN` echo, and assigned-host binding, and adds joinable-room discovery and local delivery of the required physics/browser assets. Its HTTP/SSE room model did not need to be rewritten. It does not advertise a dedicated board view, and does not have to.

### Captain Flip / Flippin Stories

Captain Flip already provided several of the selected player/session behaviors:

- authoritative server-owned shared state;
- room browsing/join behavior;
- reconnect tokens;
- WebSocket reconnect and state recovery;
- optional TV/host capability separate from ordinary player identity.

Its development topology uses Vite plus a separate authoritative WebSocket process. The Nexus production build keeps those semantics while serving the built frontend and WebSocket endpoint from one supervised runtime/port.

The normal game root is the player entrypoint, with room browsing/joining, game-owned table creation and complete phone hosting. A future Nexus presentation profile can supply a default display name, while Captain Flip continues to own reconnect tokens and seat identity.

Captain Flip's TV/shared-board experience advertises the dedicated-display capability at the canonical `BASE_PATH/board/` entrypoint, and keeps session selection/pairing game-owned. The dedicated display remains useful but optional for complete play.

## Public URLs and generated links

Do not construct player-facing links from guessed LAN interfaces, fixed development ports, or hard-coded HTTP in Nexus mode.

Prefer relative/base-path-aware URLs and browser-derived scheme/host for same-origin connections.

This matters especially for:

- QR codes;
- room/share links;
- shared-board links;
- redirects;
- API paths;
- WebSocket endpoints;
- SSE endpoints.

## Security boundary

A game should not require access to:

- Nexus admin APIs/listener;
- Nexus trusted player-ingress socket;
- Cloudflare credentials;
- Tailscale credentials/configuration;
- another game's state directory;
- another game's private port.

For supported remote play, the deployment must enforce the first two items from the game-runtime execution context even if public traffic exploits a game/runtime dependency. A game launched under Nexus's same OS identity is not by itself a sufficient isolation boundary when local socket/filesystem identity is being trusted.

The baseline compatibility rule is intentionally modest: the production web server must expose only intended public browser artifacts/content. Game-specific secrecy/redaction policy stays inside the game.

For the stronger public-ingress and proxy boundary, follow `docs/REMOTE-PLAY.md`; game code should not attempt to recreate Nexus's edge abuse controls or client-attribution policy.

## Resource and platform limits

The initial deployment profile plans around Nexus plus **one active game runtime at a time**.

Remote deployment imposes CPU, memory, task/process, and file-descriptor limits on the game's container (`deploy/compose.isolated.yaml`), plus Nexus-wide HTTP/WebSocket/connection/rate safety ceilings ([`ARCHITECTURE.md`](ARCHITECTURE.md#player-limits)). Two of the ceilings reach into game design: a request body may be at most 256 KiB and a WebSocket message at most 64 KiB. The numbers belong to those profiles, not to the game contract, and may change with measurements.

Game authors should therefore avoid unbounded resource use and design games to operate predictably inside measured limits. Do not encode one universal CPU/RAM number in game compatibility until a supported profile has actually established it.

See `docs/DEPLOYMENT-MODEL.md` for resource qualification and `docs/REMOTE-PLAY.md` for proxy/security limits.

## Asset and download budget

Guidance, not a compatibility requirement: Nexus does not enforce it, and `npm run games:check` measures only the landing page against its 1 MB. Over internet play, every player's download leaves through the host's home upload link, so a whole table opening a game together multiplies its size. Eight phones fetching 5 MB each is 40 MB, about 16 seconds of a 20 Mbps uplink; at 2 MB each it is about 6 seconds.

Budget what one phone downloads, not the size of the repository or build folder:

| Measure, per phone | Aim for | Look for a cause above |
| --- | --- | --- |
| Landing page, empty cache | 1 MB | 2 MB |
| Landing page through the first turn, empty cache | 2 MB | 5 MB |
| Reload or reconnect, warm cache | 100 KB | 500 KB |
| Everything a full session can load | 10 MB | 20 MB |
| Files through the first turn | 100 | 240 |
| One card, tile, or icon image | 150 KB | 300 KB |
| One full-board or background image | 300 KB | 600 KB |

Going over is acceptable for a stated reason. In rough order of payoff:

1. **Cache.** Put a content hash in asset filenames and serve them with `Cache-Control: public, max-age=31536000, immutable`. Serve HTML and unhashed files with `no-cache` plus an `ETag`, and answer a matching `If-None-Match` with `304`; `no-cache` without a validator downloads the whole file again. Never replace a hashed file in place under its old name: browsers that already have it will not ask again. Keep `no-store` for API responses and `/__nexus/status`. Nexus passes a game's cache headers through unchanged.
2. **Compress text.** Serve JS, CSS, JSON, and SVG with gzip or Brotli. Do not compress event streams or already-compressed images.
3. **Size images for the screen.** Export at about twice the largest displayed CSS size: usually at most 1024 px on the long edge for cards and tiles, and 2048 px for a full board. Use WebP at quality 80-86, and lossless WebP only for small flat lettering or icons.
4. **Load late.** Fetch only what the current screen needs, then the rest during play. Load each image once and reuse it.
5. **Ship only what players use.** Keep lossless masters, mocks, and lab pages out of the production build. Generate delivery images with a repeatable script and make the build or a test fail when one is stale.

To measure, open the game with an empty cache, play to the first turn, and run this in the browser console. Reload normally and run it again for the warm figure.

```js
const r = performance.getEntriesByType("resource");
console.log(r.length, "files,", Math.round(r.reduce((sum, e) => sum + e.transferSize, 0) / 1024), "KB");
```

Browsers record only the first 250 files by default; a count of 250 means the result is incomplete.

Reference measurements, 22 December 2026, local builds on desktop Chromium:

| Game | Landing page | Through the first turn | Reload during play |
| --- | --- | --- | --- |
| Captain Flip | 55 KB, 5 files | 277 KB, 21 files | 5 KB |
| Pirate Island | 794 KB, 51 files | 1.7 MB, 77 files | 18 KB |

Before Pirate Island had cache validators and text compression, the same WebP art cost 5.1 MB through the first turn and 3.9 MB on every reload, because one 458 KB card back was fetched five times. Fix delivery before shrinking images further.

## The box in the library

Guidance: how a game shows itself in the portal, where friends choose by looking.

- **Cover.** `"cover": "cover.webp"` in `boardgame.json`, a portrait picture of 4:5, best 640 x 800 and under 150 KB. Show one big thing that no other box in the library has, and check it beside the others at phone size, about 170 px wide. The portal writes the name and the number of players over the top, up to a third of the height, and the tag covers the lowest tenth: keep faces and other important things out of both. No words in the picture.
- **Description.** One to three short sentences, at most 110 characters; the portal cuts off more. Say what one does and what makes it tense. Leave out the number of players and "on your own phone", which the box says already, and anything technical.
- **Name.** The same in `boardgame.json`, the page title and link previews. The `id` never changes once people have played, because phones store their seat under it.
- **Whose it is.** Everything on the box and in the link preview is visible to anyone who can open the player site. Use names, pictures and texts that are your own or that you may publish.

## Before a game joins the library

1. `npm run games:check -- ../the-game` starts it through a Nexus of its own and checks the contract, the page, caching, the link preview and the box. "FAIL" must be fixed; "advice" is guidance.
2. Go through the checklist in `docs/LOBBY-GUIDE.md`.
3. Play one whole game on real phones, through the portal.

## Planning checklist

When planning or adapting a Nexus game, answer these questions in that game's own plan/requirements:

- What command will Nexus launch?
- Can production run as one supervised process/port?
- Does it read `HOST`, `PORT`, `BASE_PATH`, and `NEXUS_LAUNCH_TOKEN` from the Nexus-provided environment?
- Does it bind exactly to the supplied `HOST`/`PORT` rather than a wildcard interface?
- Does it treat `BASE_PATH` as `/games/<id>` without a trailing slash and generate the public landing path as `BASE_PATH/`?
- Are private runtime routes correct after Nexus strips `BASE_PATH` before proxying?
- Does the game keep player routes out of every ASCII case alias of the reserved `__nexus` first path segment?
- Does `GET /__nexus/status` report Nexus readiness with status-payload schema 2 and exactly echo the launch token without relying on request reflection?
- If the runtime serves files from disk, is exposure restricted to an explicit public build/static root rather than repository/server files?
- Does all required browser traffic return to the Nexus origin beneath `BASE_PATH`?
- If a service worker exists, is its scope contained beneath `BASE_PATH`?
- Which transports does the game use: HTTP, SSE, WebSocket?
- Does the game avoid assuming a trustworthy client IP/forwarded header unless the contract explicitly supplies one?
- Where does authoritative shared game state live?
- For session-based multiplayer, does the normal landing page list joinable sessions and support create/join?
- Can a Nexus-provided display name be used as presentation/default text without becoming the game's seat/reconnect identity?
- What happens when a phone reloads or temporarily loses the network?
- Can current state be recovered without the previous connection surviving?
- Can the complete game be played without a dedicated display?
- If dedicated-display support is advertised, does `BASE_PATH/board/` provide the canonical optional shared-board entrypoint from the same runtime/origin?
- If the board must attach to a room/session, can that selection or pairing happen entirely inside the game without Nexus understanding the room model?
- Does `SIGTERM` graceful shutdown release listeners, helpers, and the assigned port on Linux?
- Are browser storage/cookies scoped sensibly?
- Does the game need outbound internet access or unusual host capability?
- Can the runtime operate within the measured resource/proxy ceilings of supported deployment profiles?
- What does one phone download through the first turn, and on a reload, against the asset and download budget?
- Which checks belong in the reusable Nexus seam tests versus the game's own verifier?

## Compatibility tests worth planning early

`npm run games:check` covers part of this list for one game: startup and readiness, the landing and board pages, the private status page, assets beneath `BASE_PATH`, exposed repository files, and stop with port release. Nexus's own test suite covers the proxy and lifecycle items against a fixture game. A complete reusable harness would establish at least:

- startup with non-default `HOST`, `PORT`, `BASE_PATH`, and `NEXUS_LAUNCH_TOKEN` environment values;
- binding to the assigned private `HOST`/`PORT` rather than widening exposure;
- fixed private `/__nexus/status` readiness behavior, including valid `ready=false`, exact per-launch token echo, token-mismatch rejection, and invalid/unavailable status handling;
- a probe-to-bind race control where an otherwise valid responder occupies the assigned port with the wrong launch token and is never accepted as the launched runtime;
- public rejection of lowercase `/games/<id>/__nexus/status`, direct ASCII mixed-case aliases such as `/games/<id>/__NEXUS/status` and `/games/<id>/__Nexus/status`, and encoded/canonicalization variants that resolve to any ASCII case alias of the reserved first segment;
- unchanged successful routing for ordinary game paths and near-name controls such as `/games/<id>/__nexusx/status` and `/games/<id>/__nexus-status`, proving the reservation is a whole-segment rule rather than an overbroad prefix block;
- direct private Nexus polling of canonical `GET /__nexus/status` on the assigned private host/port as a positive control;
- initial HTML load at `BASE_PATH/`;
- when dedicated-display support is advertised, successful public load of `BASE_PATH/board/` with private routing to `/board/` or an equivalent same-`BASE_PATH` internal redirect;
- correct `BASE_PATH` stripping to private runtime routes;
- static assets beneath `BASE_PATH` when used;
- same-origin API traffic beneath `BASE_PATH`;
- WebSocket/SSE routing when used;
- HTTPS/WSS compatibility through the Nexus proxy;
- redirect/generated-link base-path safety;
- service-worker scope containment when used;
- browser-artifact exposure/static-root containment when filesystem static serving is used;
- `SIGTERM` graceful shutdown and port release on Linux.

Game-specific verification should establish the behavioral requirements Nexus cannot generically understand, including:

- session/room landing-page behavior when applicable;
- Nexus display-name handoff behavior once that optional profile seam is defined;
- reconnect/current-state recovery;
- server-authoritative game behavior;
- complete TV-less play;
- when dedicated-display support is advertised, board/session selection and the useful optional shared-board experience without making it required for complete play.

The reusable harness should verify the integration seam, not game rules.

The goal is a strict, maintainable platform seam without turning Nexus into a generic tabletop-game engine.
