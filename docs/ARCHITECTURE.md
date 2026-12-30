# Architecture

Tabletop Nexus is a local orchestration layer around independent browser games.

## Boundary

```text
browser(s)
   |
   v
+-------------------------------+
| Tabletop Nexus public server  |
| portal / registry / proxy     |
+-------------------------------+
               |
               v
        private game port
        selected game process
```

Nexus owns the browser-facing port. Games remain independent repositories/processes, bind to Nexus-selected private ports, and are exposed under `/games/<game-id>/` by the implemented R2 proxy. The initial deployment policy keeps only one game runtime active at a time; multiple simultaneous runtimes remain a future capability.

## R0 components

### Registry

The registry reads local `nexus.config.json`, resolves configured game directories relative to that file, loads each `boardgame.json`, validates the current schema-3 contract, rejects duplicate public game IDs, and produces browser-safe metadata.

An optional host-owned `publicOrigin` configures the player-facing Nexus origin for sharing. The registry accepts only HTTP(S) origins without credentials, a non-root path, query or fragment, rejects loopback/wildcard addresses, and normalizes the value. `GET /api/games` exposes only this explicit setting alongside its allowlisted library fields; request `Host`/forwarding headers never select it. Format validation cannot prove network reachability. It does not alter runtime listeners, launch values, ingress routing, or the administration boundary.

Two boundaries are deliberate:

1. a missing Nexus config means an empty library, while malformed config or a configured game with a missing/invalid manifest is an error;
2. filesystem roots and runtime launch details never cross the browser API boundary.

Only schema-3 manifests are accepted; older configured games fail the library load until migrated or removed from local configuration. No automatic manifest upgrade occurs. The manifest version is independent of private readiness payload schema 2. The explicit `verifyPublicGameCompatibility` adapter check verifies landing/advertised-board HTTP availability and contained redirects using the proxy's path parser; it is not automatic readiness or game/session validation.

### Portal server

The Node HTTP server exposes:

- `GET`/`HEAD /healthz` — Nexus health;
- `GET`/`HEAD /api/games` — configured, validated game metadata, current lifecycle state, ready public links, cover addresses, an allowlisted active-runtime summary, and whether a portal action is in progress;
- `GET`/`HEAD /covers/<id>` — the picture a game's manifest names for its box. Only WebP, JPEG or PNG content up to 300 KB from inside the game folder is served (`src/covers.js`); a versioned address is cached by the browser alone, never by a shared cache;
- `POST /api/games/<id>/start` — start a configured game or switch through the existing supervisor;
- `POST /api/games/<id>/stop` — stop that game only if it is still active, including when its registration has been removed or local configuration is invalid;
- `POST /api/players/open` and `/api/players/close` — on the admin surface only; see [Player access switch and tunnel](#player-access-switch-and-tunnel);
- an allowlisted static portal at `/`, `/qr.js`, `/app.js`, `/styles.css`, `/favicon.svg`, `/favicon.ico`, and its bundled `/fonts/*.woff2` files, so the portal makes no third-party requests. `qr.js` is a small dependency-free QR generator (byte mode, error-correction level M, versions 1-10, so links up to 213 UTF-8 bytes) that runs in the browser: link text is never sent to a third-party QR service. Open links, QR codes and copied links resolve the same ready game paths against configured `publicOrigin`, falling back to the browser origin when absent; the portal warns when the resulting address is loopback.

The portal connects start/stop/switch controls to the supervisor. It polls every second while visible, pauses controls and ready links when library refresh fails, and asks the host to confirm ending an active session before stop/switch/restart. Unchanged polling responses preserve focused DOM controls. Administration requests stay relative to the browser's Nexus origin even when sharing uses `publicOrigin`; dedicated-display links appear only for an advertised capability on an identity-matched ready runtime. A changed runtime command/root cannot retain an Open link merely because the game ID matches. The most recently started or observed running game remains on the table if it fails, and success feedback expires when authoritative state no longer supports it.

Lifecycle POSTs require `X-Nexus-Action: 1`. When present, `Origin` must match the HTTP request's Nexus origin and `Sec-Fetch-Site` must be `same-origin`; no CORS grant is provided. On the LAN surface the `Host` must also be an IP address, `localhost`, a dotless local name or the configured `publicOrigin` hostname. This stops DNS rebinding, where a website points its own hostname at the Nexus address so that its `Origin` and `Host` agree. Any other hostname gets `403 ACTION_FORBIDDEN`, and so does any request carrying Cloudflare or Tailscale Funnel markers, in case a tunnel is pointed at this portal by mistake; pages and game play are not restricted by it. Both Start and Stop require `X-Nexus-Active-Game` and `X-Nexus-Runtime-Revision` captured from the runtime being confirmed (both empty for no active runtime). Each launch and recovered runtime has a fresh opaque UUID revision, independent of private launch tokens and installation identity, exposed as `runtime.revision`. The supervisor checks both preconditions inside its serialized operation and returns `409 RUNTIME_CHANGED` on mismatch, including replacement sessions of the same game. Repeated Start of the same identity-matched ready installation is idempotent after this check. Overlapping portal actions return `409 LIFECYCLE_BUSY` rather than building a queue of browser requests. Targeted Stop also checks the requested game ID inside the queue.

The public API never copies supervisor error strings or private runtime endpoints. Failures return stable error codes and a safe player/host summary; detailed action failures remain in the Nexus host console and host-local diagnostics. A failed runtime whose cleanup is unresolved retains its active summary and offers Stop while the portal disables new starts. No diagnostic file, output, or launch history is served over HTTP.

Failed games may expose an allowlisted `failureReason`: `startup` for a launch/readiness failure, `runtime-exit` for an unexpected exit after readiness, or `cleanup` when an active runtime could not be confirmed stopped. The supervisor records causes at lifecycle transitions, rather than the portal parsing private error strings. Recovery retains its separate notices; unknown failure causes use a generic summary. A late definitive exit releases retained ownership and preserves the original failure cause without falsely classifying a startup failure as a running crash.

These are trusted LAN host controls: anyone who can use the portal can operate them, including same-origin game code. The custom header/origin checks prevent ordinary cross-origin browser submissions; they do not establish host identity or the separate private administration boundary required for remote play, which the split listeners below provide. Rooms remain game-owned. Lifecycle state lives in the supervisor's memory, plus the ownership record described under [Restart behavior](#restart-behavior); a Nexus restart ends the live game and never resumes it.

`GET /api/games` adds two optional restart-recovery fields only when they apply: `runtime.recovered: true` marks a runtime left behind by a previous Nexus process (a leftover being cleaned up, or one that could not be confirmed stopped), and a top-level `recovery: { status: "blocked", message }` means a stored ownership record could not be interpreted at all. The `RECOVERY_BLOCKED` action error (409) refuses starts in that state. Process ids, paths, tokens and ownership evidence never appear in the API; the Nexus host console carries the specifics.

### Split player and admin listeners

`createNexusServer(configPath, { supervisor, surface, origin })` accepts `lan`
(the default), `admin` and `player`. Constructing split servers with the same
supervisor shares lifecycle state; no separate supervisor should be created for
the player surface. The default start is still the single LAN surface.

Setting `NEXUS_PLAYER_SOCKET`, `NEXUS_PLAYER_ORIGIN` and `NEXUS_ADMIN_ORIGIN` starts
both split surfaces instead (`startSplitNexusServers`, Linux). Players are served only
on the protected Unix socket and have no TCP listener; host controls use `HOST`/`PORT`.
All three settings are required together, the player origin must be HTTPS, the two
hostnames must differ, and isolated games (`NEXUS_GAME_RUNNER`) are mandatory. Any
partial combination stops startup, because falling back to the LAN portal would put
host controls in front of players. `deploy/compose.split.yaml` supplies this profile
and publishes host controls on the machine's loopback unless `NEXUS_ADMIN_BIND_IP` is set.
An installation is supported for remote play once it has passed the gate in
[`REMOTE-PLAY.md`](REMOTE-PLAY.md#15-remote-play-support-gate).

Both split modes require a canonical HTTP(S) `origin` without a trailing slash,
path or credentials. Exactly one matching Host is required for HTTP and upgrade
requests; absolute-form and network-path targets are rejected. Forwarding headers
cannot select the expected Host/origin. A TLS terminator must preserve the
configured Host. Nexus-owned pages/API responses add CSP, frame denial, nosniff
and no-referrer headers; those headers do not impose a game-wide CSP.

If Cloudflare Access puts an e-mail login in front, its header and its cookies
(`CF_Authorization`, `CF_AppSession`, `CF_Binding`) name the visitor. The proxy removes
both, so games never learn who logged in. Nexus itself does not check that login.

The `player` surface retains the static portal, health, covers, read-only `/api/games`
and registered-game HTTP/WS proxy. Lifecycle routes return 404 regardless of
headers or caller. Its API adds `surface: "player"`, uses the configured player
origin for links, and reports each game as `running` with ready links or
`unavailable` with a host-waiting message. It omits runtime revisions, recovery
and host failure details; its runtime summary contains only the ready game's ID
and status. The portal suppresses lifecycle controls and action requests,
including during connection loss. Player WS upgrades require an exact match to
the configured player Origin; missing/foreign origins fail closed. Requests that change
something (anything but GET, HEAD and OPTIONS) are refused when another website sent them
through a visitor's browser.

The `admin` surface retains LAN host operations and state, with configured-origin
CSRF checks. It rejects all game proxy routes and upgrades so game content cannot
execute under the admin browser origin. Its Open/QR links always use the player
origin, whatever the library's `publicOrigin` says. It also refuses requests carrying
Cloudflare or Tailscale Funnel markers (`CF-Connecting-IP`, `CF-Ray`,
`Tailscale-Funnel-Request`), so a tunnel pointed at it by mistake exposes nothing;
that is a safety net, not a replacement for private-network restrictions, which remain
deployment work. Host/CSRF checks do not authenticate a raw local process.

#### Player access switch and tunnel

The player surface starts closed on every Nexus start (`src/player-access.js`), so a
restart or power cut never puts it back online by itself. While closed it answers 503,
with a fixed page for browsers that looks again every 10 seconds, and reveals no library or game state; only `/healthz`
still works. The admin surface opens and closes it with `POST /api/players/open` and
`/close`, under the same origin and header checks as Start and Stop. Closing destroys
every player connection, works during a game action and does not wait for the audit log.
Opening requires an audit record, and never overrides a Close made while that record was
being written. The game keeps running. The LAN surface has no switch.

`deploy/compose.tunnel.yaml` runs cloudflared as its own Compose project with a read-only
view of the player socket, so Nexus updates cannot start it and `docker stop
tabletop-nexus-tunnel` stays in force across reboots. Its grace period is 2 seconds
instead of 30, or a kill would leave live games connected. It has ordinary bridge
networking, so a hostile change to the tunnel's settings in Cloudflare could reach the
LAN; restricting that is VM firewall work, which these files do not provide. Host controls are bound to the VM's loopback by
default, outside that network; published on the VM's own address with
`NEXUS_ADMIN_BIND_IP`, they are within the connector's reach. Operation and checks: [`deploy/TUNNEL.md`](../deploy/TUNNEL.md).

#### Player limits

The player surface alone is limited (`src/player-limits.js`); LAN and admin are not.
Visitors are grouped by `CF-Connecting-IP`, trustworthy only because nothing but the
tunnel connector can open the player socket. IPv6 visitors are grouped by /48, the most
one customer usually gets, and requests without a usable address share one allowance.
This is not identity: friends behind one home router count as one visitor, so the
values allow for a whole table.

| Limit | Per visitor | Everyone | When exceeded |
| --- | --- | --- | --- |
| Requests | 3,000 at once, then 50/s | - | 429 |
| Invalid or reserved game routes, wrong Host, refused upgrades | each costs 20 requests | - | 429 sooner |
| WebSocket upgrades | each costs 10 requests | - | 429 sooner |
| Requests in progress | 384 | 1,024 | 429 |
| WebSockets and event streams | 32 | 128 | 429 |
| Connections to the player socket | - | 2,048 | dropped |
| Request headers | 16 KiB | - | 431 |
| Request body | 256 KiB | - | 413 |
| WebSocket message / rate | 64 KiB / 240 at once, then 60/s per connection | - | that connection closes |
| Waiting | headers 10 s, whole request 30 s, unread download, event stream or WebSocket 30 s, silent connection 150 s | - | connection closes |

Requests for pages Nexus never had are counted in the security log but cost one request.
WebSocket frames are checked as they pass, never decoded or stored; unmasked frames,
reserved bits and other protocol errors also close the connection. The limits do not
cap download bandwidth, and many addresses acting together can still use up the shared
slots: that is the job of the edge provider.

The runner container also caps kernel TCP buffers. Without that cap, one visitor
leaving a few hundred downloads unread filled its memory limit and ended the game for
everyone. The deployment test repeats this attack with about a thousand downloads.

#### Audit log

`NEXUS_AUDIT_DIR` enables two append-only JSON Lines files, private to the Nexus user.
It is optional on the LAN profile and mandatory with split listeners.

- `admin-audit.jsonl`: Nexus start/stop, every Start/Stop request and its outcome (linked
  by `requestId`), and each game status change, including crashes, plus each opening and closing of the player site.
- `security-events.jsonl`: refused traffic, counted per kind once a minute with up to ten
  source addresses. It is separate and summarised so that an attacker can neither fill
  the disk nor push host actions out of rotation.

Each record is flushed to disk. Each file is kept to five parts of 5 MB. If a request
cannot be recorded, starting a game or opening the player site is refused
(`AUDIT_UNAVAILABLE`). Stop and Close still work, because neither may depend on disk space. Startup fails if the log is unusable.
Records hold no cookies, tokens, headers or game content. `reportedUser` comes from
Tailscale Serve, when that is in front, and is evidence, not authentication: a process on the machine itself
could forge it. Anyone controlling the Nexus account or the machine can also edit the
files, so copy them elsewhere if they must serve as independent evidence.

#### Metrics

With `NEXUS_AUDIT_DIR` set, `metrics.jsonl` in the same directory gets one summary line per
minute with visitors, and one an hour otherwise (five parts of 10 MB): answer times until the
game's first byte, failures, bytes, live connections, Nexus's own load, and the paths that were
slowest, heaviest or asked for although Nexus never had them. It holds no visitor addresses
or query strings, and path parts that may name a room, seat or person become `:id`. Requests for unknown
pages are also counted as `player.unknown-path` in `security-events.jsonl`, with their source,
even while the player site is closed. Unlike the audit log, metrics are optional: if they
cannot be written, Nexus says so once and carries on. They are not served over HTTP.

The game side is the isolated game runner below; same-identity LAN game launches do
not satisfy that boundary. Every request Nexus sends to a game carries `X-Nexus-Hop`,
and every Nexus listener refuses requests that have it.

### Isolated game runner

By default games are child processes of Nexus and share its identity, files and
network. With `NEXUS_GAME_RUNNER` set to a socket directory (Linux only), Nexus
instead asks a separate runner process to launch them, and refuses any launcher
that does not declare a distinct security boundary. If the runner is unavailable
the start fails; Nexus never falls back to launching the game beside itself.

`deploy/compose.isolated.yaml` supplies the boundary. The runner container has its
own UID (1001), **no network**, a read-only root, no capabilities, no privilege
escalation, memory/CPU/process/file limits, and only two mounts: the read-only game
folders and a socket volume. It has no Nexus configuration, state, credentials or
Docker socket. Nexus joins group 2200 to connect to the sockets and mounts that
volume read-only. Connections only ever go from Nexus to the runner.

- **Control socket** (`control.sock`): one JSON object per line. One connection owns
  one launch. The runner uses the ordinary Linux launcher inside its container, so
  games still receive `HOST`, `PORT`, `BASE_PATH` and a launch token and bind
  loopback; the game contract is unchanged.
- **Game socket** (one randomly named socket per launch): the runner joins each
  connection to the game's loopback port. The readiness check and the player proxy
  use it, so HTTP, SSE and WebSocket behave as before and a stale connection cannot
  reach a later game.

Closing the control connection ends the game, so a killed Nexus leaves nothing
running and needs no ownership record. The runner admits the next launch only after
the previous game is gone. If a game leaves a process outside its process group, the
runner exits: its container dies with everything in it and Docker restarts it, while
Nexus retries for up to 15 seconds. If the runner does not confirm a stop, Nexus
reports a cleanup failure and keeps the active slot, as with any unresolved runtime.
Games are never restarted automatically, so a crashing game cannot loop.

The game and the runner share a UID. A compromised game can therefore disrupt the
runner or replace its sockets, and Nexus treats everything it reads from them as
untrusted: messages are size-limited and typed, and a control path that is not a
socket is refused. A game that replaces its own socket with a link to the player
socket gets a refusal, because of the hop marker above. Other services do not know
that marker, so never mount a third-party socket (such as Docker's) in the Nexus
container. Isolation does not separate one game
from another's files, and the kernel is shared with the host VM.

### Standalone tunnel connection check

`src/ingress-check.js` is a separate entry point for testing cloudflared on a machine
where the split profile is not running. It imports only Node built-ins and the shared
Unix-socket rules in `src/unix-socket.js`, and serves fixed
GET/HEAD `/` and `/healthz` responses, with exact Host validation, bounded HTTP
connections/timeouts/headers and Nexus-owned security headers. Every game/admin
route and upgrade is rejected. It loads no registry, supervisor, launcher,
configuration or game code; it cannot turn a tunnel check into a game launch.

On Linux it binds only an absolute Unix socket path in a verified real directory
owned by its UID/GID with no group-write or other-user access. The socket is
`0660`. Startup replaces an existing path only when it is a socket owned by its
UID that refuses connections (left by an unclean exit). It refuses live listeners,
files, symlinks, other owners' sockets and inconclusive connection attempts.
Orderly shutdown closes connections and removes its own socket.

`deploy/compose.ingress-check.yaml` is a separate Compose project. The check runs
as `1000:2100` with networking disabled and a single socket-directory mount. The
opt-in `tunnel` profile runs cloudflared as `65532:2100`, mounting that directory
read-only and receiving a private token file only in the connector. No host ports,
Docker socket, game trees or Nexus configuration are mounted/published. See
[`deploy/CLOUDFLARE.md`](../deploy/CLOUDFLARE.md) for VM-console setup, account steps,
rotation, disable paths and stale-socket recovery. This static check does not
establish the runtime-context or network-isolation support gate.

## Runtime components

### Process supervisor (R1)

Private port allocation is an OS-assisted loopback allocator. Nexus probes `127.0.0.1` with port `0`, closes that probe before returning the lease so the game can bind the selected port, and keeps the port number logically claimed until the supervised runtime is known to have exited and the lease is released. An external process can still win the small probe-to-bind race. Nexus therefore does not treat a syntactically valid response from the assigned port as sufficient ownership evidence: every launch receives a fresh unpredictable `NEXUS_LAUNCH_TOKEN`, and readiness is accepted only when status-payload schema 2 echoes that exact token. The expected value is not sent in the readiness request, so a process that merely won the port cannot satisfy the association by reflecting request data.

The local/LAN launcher keeps manifest `runtime.command` and copied `runtime.args` separate through Node's child-process boundary, sets the configured game root as the working directory, explicitly disables shell execution, and overlays Nexus-owned `HOST`, `PORT`, `BASE_PATH`, and `NEXUS_LAUNCH_TOKEN` values on the inherited child environment. The Linux supervised launcher additionally overlays a fresh internal `NEXUS_LIFECYCLE_TOKEN` that runtime-owned helpers must inherit unchanged while they remain part of the launcher-owned runtime. Schema 3 requires the game to bind its browser-facing listener to the exact supplied private `HOST` and `PORT`, echo the launch token only on its private Nexus readiness surface, and meet the promoted browser/session behavior in `GAME-CONTRACT.md`.

Supervised local children have an explicit stdio policy: stdin is discarded, and stdout/stderr are piped only when an owned diagnostic collector is supplied; otherwise they are discarded. Readers are installed immediately, before readiness or the Linux controller's start message. On Linux the game inherits the controller's stdout/stderr descriptors directly; output never passes through the lifecycle IPC channel. Stream or collector errors do not interrupt draining, lifecycle control, or cleanup. The direct local launch helper still pipes stdout/stderr because it returns the `ChildProcess` to a caller that can consume them. Launchers accepting the optional `output` sink can provide `addSecrets`, `available`, `write`, `end`, and `error` callbacks; opaque launchers that ignore it remain usable and diagnostics report output unavailable.

The supervisor-facing launch seam remains execution-mechanism agnostic. Launchers declare whether they retain Nexus's OS identity or establish a distinct security boundary. A deployment path that requires the stronger boundary fails closed before executing the same-identity local launcher, and supervisor lifecycle operations are routed through launcher methods rather than assuming every runtime is a Node `ChildProcess`.

For the Linux same-identity launcher, the lifecycle boundary is a dedicated process group/session anchored by a Nexus-owned controller. The controller is launched detached as the stable group leader. It starts inert: the manifest-declared root is launched inside that group (with `shell: false`) only after Nexus has durably recorded this controller's identity and sent a `start` message, so there is no instant at which a runtime exists that restart recovery could not name. Ordinary runtime-owned helpers inherit the group and the per-launch lifecycle token. The controller ignores `SIGTERM` itself while issuing graceful group termination from inside the owned group, so the numeric PGID remains allocated while Nexus waits for runtime members to disappear. If the manifest root exits unexpectedly while descendants remain, the controller issues the residual forced group kill from inside that same generation. A forced `SIGKILL` necessarily terminates the controller too.

This controller anchor closes the destructive identity race around recyclable numeric PGIDs: Nexus no longer sends Linux group signals from outside the group after deciding ownership from a delayed numeric lookup. While the controller is alive, the controller itself prevents PGID reuse. After it exits, Nexus performs only liveness inspection and accepts a process as residue only when both its current PGID and inherited `NEXUS_LIFECYCLE_TOKEN` match the launch generation. A later unrelated process group that reuses the same number is therefore neither treated as runtime residue nor used as a destructive signal target. If the controller disappears unexpectedly before it can clean descendants, Nexus does not fall back to a later negative-PGID kill; it retains ownership only for descendants that still carry the launch-generation marker and waits for their actual exit. Permission/malformed/other ambiguous `/proc` inspection failures remain fail-closed rather than becoming exit evidence.

The complete-runtime contract therefore has two cooperating dependencies on Linux: runtime-owned helpers must remain in the launcher-owned group/session, and they must preserve the launcher-owned lifecycle token if they replace their inherited environment. A game that deliberately daemonizes, creates a new session/process group, or strips the lifecycle marker from a helper that still owns Nexus-assigned resources violates schema 3. This same-identity mechanism does not claim containment that such a game cannot escape; the [isolated game runner](#isolated-game-runner) adds it by ending its container.

Other local platforms do not use this Linux `/proc`-backed group-generation mechanism. The process-group implementation is deliberately limited to Linux rather than applying a recyclable numeric-group assumption on platforms where Nexus has no equivalent stable generation check. The isolated launcher (`src/runtime/isolated-launcher.js`) relies on a container instead, and another launcher may use a different opaque lifecycle mechanism. The launcher security-boundary declaration is trusted implementation metadata, not proof that a remote deployment is secure. Each installation must establish the isolation properties in `DEPLOYMENT-MODEL.md` and `REMOTE-PLAY.md` from the real game execution context.

R1 migrated the manifest contract from schema 1 to schema 2; the pre-R3 gate then migrated it to schema 3 for the promoted browser/session requirements. Configurable `runtime.healthPath` is no longer part of the current contract. Nexus polls the fixed private `GET /__nexus/status` endpoint directly on the assigned host/port and accepts only HTTP `200` JSON using status-payload schema 2 with a boolean `ready` field and the exact per-launch token. A missing/mismatched token, invalid response, or old status schema remains not-ready until startup times out; process exit before readiness fails immediately. Each readiness probe has an absolute wall-clock deadline capped by the remaining startup budget and destroys its request when that deadline expires, so response activity cannot extend startup indefinitely.

The supervisor exposes game lifecycle states (`configured`, `starting`, `running`, `stopping`, `stopped`, `failed`) and the active private runtime endpoint for later R2 routing. Neither private launch-generation token is included in that public/routing snapshot. Default R1 timing is a 30-second startup timeout, 200 ms readiness polling interval, 1-second readiness request timeout, and 5-second graceful-stop period; tests and callers may override those values.

Only one runtime is active initially. Starting another game serially stops the current runtime, waits for any proxy connection setups already bound to that runtime, waits for complete-runtime termination, releases its port lease, and only then allocates/launches the replacement. Each proxy setup acquires an opaque reference only when the active runtime's installed identity matches the freshly loaded library entry: resolved root, game ID (which determines the public base path), and `runtime.command`/`runtime.args` (which determine the launched process). Descriptive and unknown schema-3 manifest fields are not identity-significant. The reference is released after its private TCP connection is established or fails. This prevents a request from being connected to a replacement that reuses the old private port, and makes a live configuration change that reuses a public ID fail unavailable rather than proxying to a different game. On Linux the controller sends `SIGTERM` to its own runtime process group first and uses group `SIGKILL` after the grace period if necessary. The supervisor installs its definitive-exit observer immediately after launch, so a startup or stop cleanup failure retains the lease while any owned runtime process remains live but a later confirmed complete-runtime exit still releases the lease and active slot. Unexpected complete-runtime exit transitions the game to `failed` and releases the lease once exit is known.

The lifecycle regression suite uses a tiny original fixture runtime that consumes the real Nexus launch environment, binds the assigned private endpoint, echoes the per-launch readiness token, serves the fixed readiness surface, records graceful termination, can deliberately ignore `SIGTERM`, can trickle an unfinished readiness response, can emit output beyond ordinary pipe capacity before binding, can delegate the listener to a runtime-owned helper, and can deliberately fail readiness or crash. Linux process-group regressions cover graceful helper cleanup, forced switching where root/helper both ignore `SIGTERM`, and an unexpected-root-exit case where descendant cleanup is deliberately blocked: the lease remains owned and replacement is rejected until the surviving helper is actually terminated. A deterministic process-group generation regression also simulates the original group disappearing and an unrelated replacement reusing the same numeric PGID; the replacement lacks the lifecycle token, is not classified as runtime residue, and receives no parent-side numeric group signal. A deterministic racing responder separately occupies the assigned port with an otherwise valid status payload carrying the wrong readiness token, proving Nexus observes but never accepts that endpoint.

### Host-local runtime diagnostics

The normal `npm start` entry point supplies `RuntimeDiagnostics` and `FileDiagnosticWriter`. Its console prints the path to `runtime-diagnostics.json` in `NEXUS_STATE_DIR` (the same default per-user temporary directory as restart recovery). Embedders opt in by supplying a diagnostics instance to the supervisor; they may use memory-only snapshots or a file writer.

Each launch has a fresh diagnostic UUID, game ID, start time, latest lifecycle status, most recent failure reason/detail when applicable, definitive exit time/code/signal, and separate stdout/stderr tails. Launch UUIDs are diagnostic labels, never authority. History retains four launches from the current Nexus process, with at most 32 KiB of sanitized UTF-8 bytes per stream and a dropped-byte count. Older collectors are retired; restarting the same game creates a distinct entry. Stop, switch, startup failure, unexpected exit, and unresolved cleanup preserve their diagnostic entry after the active slot is released. Recovery never adopts output from a surviving runtime.

Readiness and Linux lifecycle tokens are registered before output can arrive, removed from output and diagnostic error details, and withheld when split across chunks or snapshots. UTF-8 decoding handles split code points. Game output remains untrusted host-only data: games can print their own sensitive information, so these files are not public/shareable reports or a universal secret scrubber. The collector does not dump the environment, launch specification, or ownership record. Output and host-only error details can contain paths or command text. Unix storage uses a verified owner-only real directory (`0700`) and an exclusive temporary file (`0600`), atomically renamed over the snapshot; Windows uses the host user's directory permissions.

The collector drains continuously into bounded memory. File snapshots are coalesced at 250 ms intervals with at most one write in flight; output callbacks never wait for disk. A file-write failure emits one generic host warning and disables further file writes for that Nexus process while memory collection continues. Orderly CLI shutdown flushes the final snapshot after stopping the game. Crash/kill can lose the latest unwritten fraction of output. Starting Nexus alone leaves the previous diagnostic file intact; the first new launch replaces it with the current process's history. The default temporary location need not survive reboot/container recreation. Diagnostics are independent of the write-ahead ownership journal and are never recovery or signalling evidence.

### Restart behavior

**A Nexus restart ends the live game. It never adopts or resumes one.** Rooms and seats are game-owned and in memory, so there is nothing seamless to resume; the design goal is that after any restart the portal tells the truth and no game process is left running unsupervised.

*Orderly restart.* `SIGINT`/`SIGTERM` on Nexus stops accepting connections and ends the active game through the normal supervised graceful stop (`SIGTERM`, grace period, forced fallback), then exits. Nothing is left behind and the next start finds an empty ownership record. The portal's own **Stop game** remains the way to end a session deliberately before restarting.

*Crash or kill.* The launch-time controller owns its runtime and watches its IPC channel to Nexus. If Nexus vanishes without an orderly stop (`SIGKILL`, crash, OOM), the controller removes its runtime itself, from inside its own group: `SIGTERM`, then `SIGKILL` after the grace period, or immediately once the root has exited, so residual helpers do not survive. The cleanup therefore never depends on a restarted Nexus signalling anything, and the numeric-identifier-reuse rule above is unchanged: **a restarted Nexus never sends a signal to a process it did not just launch.** A controller that never received its `start` message launched nothing and simply exits.

*Ownership record.* So a restarted Nexus can tell the truth about what it finds, the supervisor writes a single-slot record before the runtime starts (write-ahead; if the write fails the launch is aborted and no runtime exists) and removes it only at the point where termination is confirmed and the lease released. It stores the game id, private port, launch phase, and the launcher's generation descriptor (on Linux: controller pid = process-group id and the per-launch `NEXUS_LIFECYCLE_TOKEN`). The file is a fixed name in a per-user state directory (`NEXUS_STATE_DIR`, default `$TMPDIR/tabletop-nexus-<uid>`, created `0700` and refused if it is a symlink, foreign-owned or group/world accessible; the record is `0600` and replaced atomically). The default suits the read-only-root container profile because everything the record describes dies with a reboot or container recreation. The record is evidence to verify, never authority: it names no process by id alone.

*Recovery at startup.* Before serving any lifecycle state, Nexus reads the record and asks the launcher whether that generation is still present. The check is read-only and generation-aware, the same rule used after a controller exits: a process counts only if its process group **and** its inherited lifecycle token match, so a recycled group number is never residue. Outcomes:

| Finding | Portal | Next step |
|---|---|---|
| No record | Nothing on the table | Normal start |
| Generation absent | Nothing on the table | Record cleared (the controller finished its cleanup) |
| Present, controller alive | The game shows **Stopping** and `runtime.recovered` | Resolves by itself when the controller finishes; starting another game waits for it |
| Present, controller gone, or not gone after the recovery deadline, or the check is ambiguous (unreadable `/proc`, malformed record, launcher cannot verify) | The game shows **Failed** and `runtime.recovered`; starts are paused | Nothing is signalled. The host console says what to stop; the state clears by itself once the processes are gone |
| Record unreadable (damaged, unknown version, not a regular file) | `recovery.status: "blocked"`; starts refused | Console says to check for a leftover game and delete the record file; Nexus notices on its own |

A leftover runtime occupies the single active slot and keeps its private port claimed until it is confirmed gone, so one-game-at-a-time and the lease rule hold across a restart exactly as they do within one process. A leftover is never routable: it has no installed identity, so no proxy reference or Open link can attach to it, even for a game with the same id. Unresolved or ambiguous ownership is never converted into "gone", and the lease is never erased to look healthy.

*Interrupted launch.* Crashing between recording and starting leaves an inert controller that exits; crashing after the start leaves a runtime its controller removes. Either way the record is verified and cleared as above. A launch that fails after recording but before a runtime handle exists clears its own record.

*Other platforms.* Only the Linux process-group launcher can prove ownership of a surviving runtime, so only it writes a record. On Windows and macOS a surviving game after a Nexus crash cannot be identified or reported; orderly shutdown still stops the game, and the README tells hosts to stop games before killing Nexus there. This limitation is deliberate rather than guessing from an operating-system id.

### Reverse proxy (R2)

Routes HTTP and upgrade/WebSocket traffic from `/games/<id>/...` to the correct active private game runtime. It must remain transport-agnostic and must not inspect game payloads.

The proxy resolves only a canonical raw game ID against the configured registry and routes only when that same game is the supervisor's active `running` runtime. For that game it reads the config and the manifest in the folder it was started from, and skips the manifests of other folders, so another game's fault (including one that claims the same ID) does not refuse its players. If that does not confirm the same folder, ID and command, the whole library decides, as it always does for the game list, Start and every other game. The browser-facing game prefix is removed and the remaining path/query is forwarded to the private listener. `/games/<id>` redirects permanently to the canonical mount root `/games/<id>/`, preserving its query, so browser-relative resources remain within the game mount. Request and response bodies are streamed rather than buffered, so ordinary HTTP bodies, SSE, and other long-lived responses retain their transport behavior. A downstream disconnect is registered before target resolution and cancels any corresponding upstream request. If an upstream HTTP or rejected-upgrade response aborts, errors, or closes incomplete after headers, Nexus destroys the downstream response/socket rather than leaving it hung. WebSocket upgrades use the same route resolution and private runtime port; Node socket piping supplies backpressure, and Nexus removes WebSocket extension negotiation rather than enabling compression implicitly.

Nexus sets the framing of every request it sends to a game: chunked when the player's request was, otherwise the declared length, and nothing on an upgrade. Requests share pooled connections to the game, so an unframed body would be read as the next request, reaching the reserved namespace or answering another player. Upgrades never use a pooled connection. An answer that cannot be relayed, such as an impossible status, becomes `502 GAME_UNAVAILABLE`. Someone opening a missing or stopped game in a browser sees a short page linking to the library; other requests get JSON.

HTTP hop-by-hop fields are not forwarded. A game's `Service-Worker-Allowed` is removed, so its service worker can control only its own pages, never the portal or another game. Client-supplied client-attribution and URL-override values (`Forwarded`, `X-Forwarded-*`, `X-Original-Forwarded-*`, `CF-*`, `True-Client-IP`, `X-Real-IP`, `X-Client-IP`, `X-Cluster-Client-IP`, `X-Original-URL` and `X-Rewrite-URL`) are also removed on every surface so games cannot mistake attacker-supplied attribution for Nexus-derived data. Nexus itself uses `CF-Connecting-IP`, on the player surface only, to group visitors for its [limits](#player-limits).

The private runtime-management namespace is a deliberate exception to prefix forwarding. After the same path canonicalization used for security decisions and removal of `/games/<id>`, Nexus treats a first path segment that equals ASCII `__nexus` **case-insensitively** as reserved. Therefore `/__nexus`, `/__NEXUS`, `/__Nexus`, and any encoded form that canonicalizes to one of those case aliases are never player-proxyable, whether the target is the segment itself or anything beneath it. Nexus uses the canonical lowercase namespace only across the private Nexus-to-game management seam, including `GET /__nexus/status`.

Nexus performs this decision on the raw request target before WHATWG URL dot-segment normalization. It splits raw path segments before percent-decoding once, rejects malformed encoding, encoded separators, nested escape sequences, controls, backslashes, duplicate separators, `.`/`..` segments, and matrix-parameter semicolons in every post-prefix segment, then compares the complete first post-prefix segment with an ASCII-only case fold. A literal decoded percent that is not the start of an escape sequence remains valid route data. The validated segments are re-encoded into the backend request target. The raw game-ID component itself must already be the canonical ASCII ID; encoded aliases are rejected. Rejecting matrix parameters across the whole post-prefix path prevents a backend router from stripping one before dot/empty-segment normalization can turn a player route into `__nexus`. This gives HTTP and WebSocket routing one path interpretation and fails closed on encoded separators, encoded traversal, matrix-normalization variants, and mixed-case/encoded management aliases while leaving distinct whole segments such as `__nexusx` and `__nexus-status` game-owned.

## Security model

The default profile targets a trusted home LAN, and the split profile adds a player site for friends on the internet. Neither is hostile multi-tenant hosting. In both:

- configuration and runtime commands are server-side only;
- public static paths are allowlisted rather than mapped directly to arbitrary filesystem paths;
- manifests are local trusted configuration, not remotely supplied launch instructions;
- the local process launcher uses executable + argument arrays with explicit `shell: false` rather than shell interpolation;
- supervisor-owned `HOST`/`PORT`/`BASE_PATH`/`NEXUS_LAUNCH_TOKEN` values override inherited names at the launch boundary;
- the Linux local launcher also overrides `NEXUS_LIFECYCLE_TOKEN` with a fresh per-launch value before starting its lifecycle controller;
- the per-launch readiness token stays inside the launch environment/private management surface and is not exposed in the active-runtime snapshot;
- the lifecycle token is not player/game authorization and is not exposed through Nexus's public API;
- supervised local output has an explicit non-blocking disposition rather than unconsumed hidden pipes;
- the Linux local launcher contains ordinary runtime-owned descendants in a controller-anchored process group and does not release lifecycle ownership while live members from that launch generation remain;
- destructive Linux group signals originate inside the still-owned group, so later numeric PGID reuse cannot redirect them to an unrelated group; this includes cleanup after Nexus itself dies, which the controller performs on its own, and a restarted Nexus only inspects and never signals;
- the runtime ownership record is written before the runtime exists, in an owner-only state directory, is evidence that must be re-verified against the live system, and is removed only once termination is confirmed;
- unverifiable or ambiguous leftover ownership keeps the single active slot and the private-port claim and blocks replacement;
- the supervisor-facing launch seam does not assume a same-identity child and can reject that mechanism before execution when a distinct security boundary is required;
- invalid or unregistered public game routes must be rejected;
- the reserved private game-management first path segment must never be forwarded from a player route under any ASCII case alias after canonicalization.

Friends-only internet exposure is governed by [`REMOTE-PLAY.md`](REMOTE-PLAY.md). It deliberately keeps players unauthenticated, adds a stronger public-ingress threat model and private admin boundary, and is supported on an installation only after its acceptance gate has passed there.

## Design rule

**Nexus knows how to run games; Nexus does not know how games work.**

A new game integrates by satisfying `GAME-CONTRACT.md`, not by adding game-specific logic to Nexus.
