# Tabletop Nexus — contract baseline, real adapters, and a usable LAN library

Status: **active roadmap**. Adopted 5 October 2026. Milestones below describe intended work; adoption does not mark implementation or acceptance complete.

## Roadmap authority and preserved detail

This is the active project plan. The [previous plan](archive/PLAN-before-adoption-2026-10-05.md) is preserved verbatim, including the local edits present at adoption. Its detailed product requirements and regression cases remain references; its old sequencing/status text is superseded here. Current game-law, runtime-contract, and verification documents retain their established authority. No retired agent-role or exact-SHA attestation workflow is reinstated.

The baseline observations below are dated snapshots. Recheck source and working changes before implementation; historical commits, PR descriptions, and prior test counts are not fresh acceptance evidence.

Updated 30 December 2026. Repository: `Defirion/tabletop-nexus`.

## Outcome

A host opens one usable portal, starts Captain Flip or Pirate Island, and gives players a single Nexus-origin link. The selected game handles its own sessions and rules. Switching/stop/restart behavior is clear and releases the old runtime safely. Both games remain fully playable without a TV; Captain Flip's optional shared board is discoverable from the portal.

The LAN portal and friends-only remote play are implemented. This page covers the software; the state of a particular installation belongs in that installation's own records.

## Current next step — what remote play still lacks

The code for N4 is in place: isolated games, separate player and host listeners, player
limits, the audit log, traffic measurements, the tunnel connector and the player-site
switch. [`REMOTE-PLAY.md`](REMOTE-PLAY.md#14-remaining-work) lists the rest:

1. a tested firewall rule for the connector's egress, supplied with the deployment files;
2. optional: local ingress for playing at home without internet, idle shutdown, automatic
   closing of the player site, and the two missing browser security headers.

**Decisions, December 2026.** Players never log in, anyone may open a table, and only the
host page operates games and the player site (24 December). Expected-player settings,
presence cookies and graded anomaly levels are dropped (30 December); the reasons are in
[`REMOTE-PLAY.md`](REMOTE-PLAY.md#7-traffic-visibility).

### How it was built (October–December 2026)

Dated notes from the time of each slice. Their "next" steps and limits have been
overtaken by the section above.

**Direction agreed 18 October 2026:** the user reports everything migrated to the
public-services VM. Proceed with N4 using the confirmed access model: players use
a shared public HTTPS link without a VPN or account; administration stays private
through Tailscale. This report supersedes the earlier deployment deferral. It is
not fresh evidence of VM isolation, network controls, resource measurements or
remote support-gate acceptance.

The first implementation slice adds opt-in `admin` and `player` surfaces to
`createNexusServer`, sharing one supervisor. Player routes cannot execute lifecycle
actions, expose only ready game links and safe availability metadata, and show no
host controls. The admin surface does not proxy game HTTP or WebSocket content.
Both split surfaces require an explicit canonical origin and validate Host;
admin actions use the configured origin for CSRF checks, player WebSocket
upgrades require that player's origin, and Nexus-owned responses deny framing.
Focused integration tests exercise real fixture startup, player proxying and
private stop with the same supervisor, plus hostile requests and UI/offline behavior.

Verification for this slice: `npm run verify` passed on Windows (185 passed,
26 platform/opt-in skips, no failures); `git diff --check` passed. This run does
not establish Linux isolation or remote-profile acceptance.

This is a server-construction seam only. `npm start` and Compose retain the LAN
profile; no tunnel, second listener or VM change is enabled by this slice. Next:
establish the isolated game launcher/private network and protected player socket,
then wire the split listeners into that profile. Inventory the public-services
VM's other services, networks, mounted credentials and control sockets before
choosing the runtime sandbox. Complete proxy limits/attribution, admin audit,
network/credential controls, ingress kill switches and the remaining
[`REMOTE-PLAY.md`](REMOTE-PLAY.md) gate before advertising remote support.

The Cloudflare preparation slice adds a separate, game-free connection check in
[`deploy/CLOUDFLARE.md`](../deploy/CLOUDFLARE.md). It can be installed through the
Proxmox VM console without SSH. Its server binds a protected Unix socket only;
the dedicated Compose profile has no game/config mounts or published TCP ports.
Cloudflared is opt-in and gets a private per-tunnel token file. The guide covers
creating a remotely managed tunnel, exact Host/socket routing, rotation and
local/external disable. No Cloudflare account/tunnel or VM installation was
changed by this repository work. Testing HTTPS against this fixed page is
separate from publishing playable games; the runtime-isolation work above remains.

Verification after preparation: `npm run verify` passed on Windows (187 passed,
30 skips) and in an unprivileged read-only Linux Node 22 container (213 passed,
four opt-in Docker skips). The two new Docker tests passed separately, including
real socket access as the connector UID/group, denial for an unrelated UID, and
container stop/restart. Linux verification uses the full Node image for Git and
executable temporary storage for existing updater test doubles. The pinned
cloudflared image's `--token-file` help was checked with networking disabled;
no authenticated/live tunnel was tested.

**Game isolation implemented 22 December 2026.** `deploy/compose.isolated.yaml` runs
games in a separate container with its own UID, no network and resource limits;
Nexus controls it over Unix sockets and fails closed without it. Design and residual
risks: [`ARCHITECTURE.md`](ARCHITECTURE.md#isolated-game-runner). It is opt-in, and the
default Compose profile is unchanged. `test/isolation-deployment.test.js` runs a probe
game through both profiles. Captain Flip and Pirate Island also started, served their
pages and assets, and switched in the isolated profile on Docker Desktop; full games
were not replayed there and the VM is not yet changed.

**Split listeners connected 22 December 2026.** `deploy/compose.split.yaml`, added to the
isolated profile, serves players only on a protected Unix socket and host controls only
on the machine's loopback, intended for Tailscale Serve. Startup refuses partial
settings. The container tests cover connector-only socket access, admin refusal of
wrong hostnames and public-ingress traffic, play through the socket, and a game trying
to redirect its socket back into Nexus. No tunnel, Tailscale configuration or VM was
changed or tested.

**Player limits and audit log added 22 December 2026.** The player surface has rate,
concurrency, size and time limits, and the split profile keeps a durable log of host
actions and refused traffic. Attack testing found that unread downloads could exhaust
the game container through kernel socket buffers; those are now capped, and the
container test repeats the attack while another visitor plays.

**Tunnel and kill switches prepared 22 December 2026.** `deploy/compose.tunnel.yaml`
connects cloudflared to the player socket, and the host page can open and close the player
site, which starts closed. The container test cuts off a live download through both local
switches, using a stand-in connector, and confirms the game and host controls continue.
The real connector was only run without a network. No live tunnel, Cloudflare setting or
VM has been tested.

**Finished for real use 23–28 December 2026.** Proxy framing, abandoned requests and
unread streams were hardened, pages tell an open game that it left the table, waiting pages
look again by themselves, links open the phone's own share menu, and games show covers.
Traffic measurements and `deploy/health.sh` report speed, probing and waste.

### Previous VM preparation (11 October)

**Direction agreed 11 October 2026:** accept the user's successful full game
play-throughs as the practical gameplay baseline and move the working setup to
the homelab VM. Additional device/browser/accessibility matrix reconciliation is
follow-up work, not a blocker for this deployment. Historical acceptance notes
below retain their original evidence limits; they do not impose another gameplay
checklist before the move.

Deployment preparation lives in [`deploy/PROXMOX.md`](../deploy/PROXMOX.md), with
copyable VM environment/library examples. Compose supports a selected LAN IPv4
binding and versioned local Nexus image tag, retains automatic restart and
read-only mounts, and allows 30 seconds for container shutdown. Games remain
independently prepared host clones. Next: select the VM address and release
commits, install/start the stack there, and confirm it returns after a VM reboot.
**Historical deployment deferral, 11 October:** wait for additional Proxmox RAM,
expected in the next few days. HTTPS preparation can proceed in a separate chat
before that move; this does not authorize public exposure or claim N4 support.
The preparation work did not deploy or measure the Proxmox guest; the user's
18 October migration report above supersedes its pending-deployment status.
Optional names/artwork and public-project polish can follow. N4 remote play
remains a separate milestone after this LAN deployment.

Preparation verification: `npm run verify` passed on Windows (181 passed,
26 platform/opt-in skips) and in an unprivileged read-only Linux Node 22 container
(205 passed, two opt-in Docker skips). The three opt-in deployment tests passed
separately against Docker Desktop, covering resolved VM/default Compose settings
and live atomic config replacement. This validates preparation, not the target VM.

## Baseline at adoption (5 October 2026)

- Local `main` HEAD is `3e49051e6d8129451e524433b47c6797a773adc9`, with substantial uncommitted changes to contract/docs/registry/tests and a new `src/game-compatibility.js` helper.
- Published GitHub `GAME-CONTRACT.md` is manifest schema 2. The working contract/validator promote manifest schema 3; the working roadmap marks this revision gate implemented. Verify/finalize this existing work rather than redesigning it.
- Runtime supervision and single-port HTTP/WebSocket/SSE routing are implemented. Preserve private bind, launcher-owned identity, management-route reservation, and owned-process shutdown boundaries.
- Schema-3 game manifests are distinct from schema-2 readiness payloads. Published schema-2 games are rejected by the current working validator, making this an explicit migration.
- The current portal renders game cards and lifecycle status but has no player-facing start/stop/open controls in the inspected `public/app.js`.
- The compatibility helper checks successful landing and optional board routes plus redirect containment. It does not validate game actions, rooms, assets, transport recovery, or TV-less play.
- Pirate Island has a schema-2 adapter. Captain Flip needs a one-listener production runtime and complete phone hosting.

## N0 — Finalize the existing schema-3 contract and implementation

**Dependencies:** none. **First shared execution slice.**

**Status: completed 6 October 2026; merged into `main` 9 October 2026.** This establishes the reproducible schema-3 adapter baseline. It preserves the adoption changes and archived plan.

Fresh verification: focused registry/compatibility/server/launcher checks passed, followed by `npm run verify` (100 tests: 94 passed, 6 Linux-only checks skipped on Windows; no failures). The full gate includes real fixture HTTP/board routes, WebSocket/SSE behavior, reserved management aliases, current-launch readiness, and runtime switching. Linux process-group acceptance remains N1/N3 work; this result does not establish a supported Linux deployment or real-game compatibility.

The contract, validator, fixture, and docs agree on manifest schema 3 and private readiness payload schema 2. Registry/API regression coverage verifies mandatory TV-less support, typed capabilities, executable/argument arrays, rejection of old manifests, and exclusion of paths/commands/tokens/unknown metadata from public output. The route checker uses the proxy's path parser, rejects cross-origin/out-of-base/reserved/ambiguous/credential redirects, bounds navigation redirects and request time, and releases response bodies. It checks route availability only; game-owned behavior and browser assets remain adapter acceptance work.

Migration impact is explicit: schema-2 registrations (including the current Pirate Island adapter) fail the library load until removed or migrated. No manifest or capability is automatically upgraded. Portal controls and the optional presentation-profile transport remain N2 work.

1. Inspect and preserve current uncommitted changes; identify which changes belong to the contract revision. Verify the baseline before integrating other repositories.
2. Keep `GAME-CONTRACT.md` normative, with architecture/authoring/roadmap docs aligned. Explicitly state manifest schema 3, unchanged readiness schema 2, schema-2 manifest rejection, and the migration impact on currently configured games.
3. Verify required `tvLess`, capability validation, dedicated-display semantics, browser-safe public metadata, and direct executable/argument-array launch. Do not expose repository paths, runtime arguments, or launch tokens in `/api/games`.
4. Verify same-origin/base-path behavior, optional service-worker containment, session create/joinable discovery/recovery, and clean shutdown are documented as game obligations. The optional display-name suggestion is not shared identity or authorization.
5. Validate the compatibility helper's public landing/optional-board routing and redirect containment, including negative cases. Preserve its narrow boundary; do not make it infer game rules or credentials.
6. Run focused registry/compatibility tests and `npm run verify`. Reconcile checked roadmap items with actual implemented behavior, then integrate the revision through ordinary Git workflow when executing the plan.

**Exit:** one tested/reproducible schema-3 baseline that the game adapters can name. Record whether it is local, committed, or published accurately. No automatic manifest upgrade that silently advertises behavior a game has not implemented.

## N1 — Prove both real adapters through the platform

**Dependencies:** N0; Pirate PI1 and Captain CF1–CF2. Coordinate game-owned integration checks PI2 and CF3 during this milestone.

**User-reported full mobile games, 10 October 2026:** after allowing TCP 8400 and ICMPv4 echo on the Windows host's Private Wi-Fi interface for its local subnet, the user completed Pirate Island and Captain Flip through the Docker Desktop LAN portal and reported that everything worked. This establishes successful full game play on the user's devices alongside the automated/browser integration evidence below. Device models, OS/browser versions, player counts, board/Map/promo setup, and accessibility/recovery scenarios were not supplied, so those detailed PI3/CF4 matrix entries remain unverified. R3's implementation items below are now reconciled with the actual adapters and coverage. Under the 11 October direction above, those extra matrices are not a blocker; next is N3's always-on Debian/Proxmox deployment. Optional N2 profile/artwork work remains available afterward; N4 remote play follows the accepted LAN deployment.

**Docker preparation and mobile stack, 10 October 2026:** local working changes add a common locked npm/pinned-pnpm installer and move Pirate compilation to its install-time `build` script. Pirate now launches prepared web/server artifacts without TypeScript installed and keeps Nexus-mode client diagnostics in `/tmp`. Full gates passed: Nexus Windows 181 passed / 25 platform skips; Nexus Linux 205 passed / one Windows-only skip; Pirate 278 tests plus typechecks, assets and runtime smoke. Both games were installed and built inside the Nexus image, then passed the combined real-game campaign with an unprivileged user, read-only root and game mounts, and no external network. A separate actual Docker Desktop Compose stack passed complete two- and five-player Pirate games, a complete Captain game, reconnect, SSE/WebSocket stop/switch closure, management-route rejection, and writable temporary diagnostics through the host's LAN ingress. The container uses the normal read-only Compose profile and publishes only port 8400. This tests local Docker Desktop operation. The later user report above adds full mobile play-through evidence; the detailed PI3/CF4 matrices and final N3 acceptance remain open.

**Partial Captain Flip check, 10 October 2026:** the Windows-hosted Nexus served Captain Flip through both loopback and the host's LAN address. Separate browser sessions completed a five-player Board H game with chosen Maps and both promos, then a two-player Board A/Base Map game with the observer tab closed. Room discovery, capacity rejection, lobby leave/rejoin, host handover, setup validation, tile/Map actions, Undo, refresh recovery, observer scoring, and Play Again were exercised. Confirmed Stop, unexpected runtime exit, failure reporting, and three further stop/start cycles passed; public readiness aliases were blocked. `npm run verify` passed 146 tests with 22 Linux-only checks skipped; Captain Flip's `npm run verify:local` passed 712 tests and typechecks. These same-host browser checks do not establish physical-device, mobile-layout, clipboard, Linux real-game, Pirate Island, or combined-switch acceptance; N1 remains open.

**Combined real-game checks, 10 October 2026:** tested Nexus `b3b6ae1`, Pirate Island `f16805e`, and Captain Flip `b73c73a`. Both adapters declare manifest schema 3. Fresh full gates passed: Nexus on Windows, 177 passed / 25 platform skips; Nexus in an unprivileged Linux Node 22 container, 201 passed / one Windows-only skip; Pirate `pnpm verify:local`, 277 tests plus typechecks, browser/asset checks, the retained 10,000 seeded games, and runtime smoke; Captain `npm run verify:local`, 712 tests plus data validation and typechecks. The Linux test container needs executable temporary storage for the deployment-script command fixtures (`--tmpfs /tmp:exec`); a first run with non-executable temporary storage failed that fixture, then the corrected full gate passed.

An isolated Nexus campaign passed on both platforms: public landing/advertised-board compatibility, exact current-launch private readiness, public metadata filtering, case/encoded management-route blocking, same-origin Pirate assets, complete two- and five-player Pirate games over HTTP/SSE, capacity and cross-room credential rejection, duplicate-intent rejection, and reconnect without another authoritative roll. Captain's real WebSocket clients completed a two-player game, verified directory discovery and observer restrictions, reclaimed a seat, and used Play Again. Pirate Stop closed SSE; Captain-to-Pirate switching closed sockets; three further complete switch cycles released each old private listener. Unexpected Pirate exit reported failure and allowed a fresh start. Both real games also passed clean `SIGTERM` and crash `SIGKILL`/restart through the actual Nexus CLI on Linux, with controller termination, listener release, and a fresh session after restart. Linux used temporary game snapshots: Pirate ran its real build/launch command with portable compiler dependencies; Captain used its prepared server/web build and portable `ws` dependency. These are local container checks, not acceptance of a deployed host profile.

Same-host browser checks used separate loopback/LAN-origin storage on Windows: Pirate create/discover/join/start, matching card/dice state, observer control restrictions, refresh recovery around a roll, banking and turn handover, a 390 × 844 viewport, and portal Stop/Switch confirmation. A test-only same-origin CSP blocked external assets while the cannon rendered. Physically removing the renderer module from an isolated build produced an HTML module response and activated the authoritative fallback; two fresh clients could draw, roll, bank, and advance the turn. The complete-game checks above were protocol clients; this does not claim a complete Pirate browser game, representative physical phones, audio/haptics, clipboard, or the remaining PI3/CF4 device checklist. N1 remains open for final browser checklist reconciliation; N3 remains open.

- Register games using local configuration, keeping paths and personal game assets out of public Nexus metadata/source.
- Use Pirate Island first because its runtime seam already exists. Complete its schema migration, room discovery, and same-origin physics delivery in its repository.
- Integrate Captain Flip after its single runtime, path-safe links, game-owned creation/hosting, and optional board route exist in its repository.
- Execute the shared public-route checker after Nexus launch for each game. Verify `dedicatedDisplay: true` requires the canonical board route; Pirate can remain false without a board-route requirement.
- Add observable integration coverage for HTTP assets/navigation, Captain's WS, Pirate's SSE, readiness identity, graceful stop, unexpected exit, and repeated game switching. Use generic original fixtures for ordinary automated platform regression coverage; use the real games for adapter acceptance without copying their rules/art into Nexus.
- Keep game-specific create/join/reconnect/authority assertions in game tests. The combined campaign launches via Nexus and exercises them using game-owned test clients; Nexus production code must not branch on game IDs to understand their protocols.
- Verify a wrong/missing launch token cannot make a process on the assigned port ready. Test public encoded/case aliases of the private `__nexus` segment and preserve the existing near-name controls.
- On Linux, verify graceful and forced shutdown, root/helper exit, unexpected controller disappearance, and process/port ownership. Never release the old lease and launch a replacement while old owned listeners/helpers remain unresolved.

**Acceptance matrix:** start Pirate → create/join/play/reconnect → stop → start Captain → create/join/phone-host/optional-board/reconnect → switch back. Old streams/sockets close, listener leases do not leak, and public requests stay beneath the selected game path.

**Exit:** both schema-3 adapter checklists pass. R3 roadmap items can be marked implemented only where the actual corresponding behavior and regression coverage exist. Real-device game observations remain in PI3/CF4 if not yet completed.

## N2 — Finish library UX and restart resilience

**Dependencies:** N1 for accepted game behavior; interface work may be prepared earlier against the fixture.

**Status: first interface slice implemented 8 October 2026; merged into `main` 9 October 2026.** This work adds supervisor-backed lifecycle POSTs, current status polling, start/stop/switch/restart controls, session-ending confirmation, safe failure summaries, and ready Nexus-origin game/advertised-board links. Concurrent requests and stale active-game actions are rejected. Open links require the current installed runtime identity; removed/invalid registrations do not prevent targeted Stop. Unresolved cleanup keeps the active ownership summary and pauses new starts in the portal. The phone layout and keyboard focus behavior are exercised with the original fixture and browser checks; this does not establish real-game or real-device acceptance.

Fresh `npm run verify`: 113 tests, 107 passed, six existing Linux-only checks skipped on Windows, no failures. New coverage includes actual fixture start/switch/stop and released listeners, Starting/Stopping visibility, bounded startup failure/recovery, unexpected exit, stale/concurrent requests, changed registration identity, public-data filtering, focused polling controls, confirmation, and connection-loss recovery. **QR sharing implemented and merged, 9 October 2026:** ready game and advertised board links each appear as a themed QR ticket on the score pad, rendered by the dependency-free `public/qr.js` (the 8 October first slice used per-link "Show QR" toggles; the approved A5 portal design replaced them, and pressing a ticket now copies its link); see `docs/ARCHITECTURE.md`. Post-merge `npm run verify` on `main`: 121 tests, 115 passed and six Linux-only checks skipped on Windows; all 121 pass with none skipped in a Linux Node 22 container. The Docker LAN profile (`deploy/`) was exercised end to end with the fixture: start, game and board routes, reserved `__nexus` aliases, QR rendering and container stop/start. **Restart recovery implemented, 9 October 2026** (branch `r4-restart-recovery`; see "Restart behavior" below and `docs/ARCHITECTURE.md`): a Nexus restart ends the live game and never adopts one; `SIGINT`/`SIGTERM` stops the active game first; after a crash the game's own controller removes its runtime, and the restarted Nexus verifies that from a write-ahead ownership record and reports truthfully, blocking replacement while ownership is unresolved. N2 remains incomplete: optional profile transport/UX, metadata/artwork hooks, and final N1-backed acceptance remain open. Host-local diagnostic collection is implemented in the 10 October slice below.

**Host-local runtime diagnostics implemented 10 October 2026** on `codex/host-runtime-diagnostics`: the normal entry point records bounded launch history/output in a private host file, including startup failures, crashes and unresolved cleanup. An owned drain preserves the non-blocking output policy on direct and Linux controller launches; disk failure leaves lifecycle operations usable. Fresh `npm run verify`: Windows 186 tests (163 passed, 23 platform-specific checks skipped, none failed); unprivileged Linux Node 22 container with read-only source/root and writable temporary storage, all 186 passed with none skipped. Coverage includes noisy output, split UTF-8/tokens, coalesced/failed storage, stream/collector errors, launch/switch/stop/failure retention, private file permissions, public API exclusion, and final CLI shutdown snapshots. This is fixture-backed platform verification; combined N1 acceptance remains pending both real adapters and will follow Pirate Island readiness.

### Usable host and player surfaces

- Add host-facing start/stop/switch controls, visible Starting/Running/Stopping/Stopped/Failed state, and clear bounded startup failures. Use current lifecycle APIs rather than duplicating the supervisor in browser code.
- Provide an **Open game** action only for a ready runtime and build its URL from the registered game base path. Show an **Open board display** link/QR only when the manifest advertises dedicated display. All links use the public Nexus origin.
- Keep platform stop/switch separate from a game's host/seat controls. Display that switching ends the active game's current session unless that game later adds persistence.
- Keep interface text useful to a host/player; show technical log details in an optional host diagnostic surface, not as the normal user flow. A failure never exposes tokens, filesystem secrets, or raw unsafe command strings publicly.
- Make cards, actions, status, and error recovery usable on a phone, with keyboard/focus support and clear state changes.

### Restart behavior

- Recover the configured library after Nexus restart and show truthful lifecycle state. Explicitly document whether a clean restart ends live games; do not imply saved rooms or seamless game resume.
- Reconcile stale runtime/port state only when ownership is established by the existing generation-aware boundary. If ownership is ambiguous, stop replacement and show an actionable host diagnosis; do not signal an unrelated process or erase its lease to appear healthy.
- Test clean restart, crash/restart, interrupted launch, and failed cleanup. Keep one-active-game behavior consistent across these cases.

**Status: implemented 9 October 2026.** Design and outcome table: `docs/ARCHITECTURE.md` → Restart behavior. Decisions recorded there:

- A restart *ends* the live game; Nexus does not adopt a surviving runtime (it has no authority channel to it and rooms are in memory anyway). The contract states this for game authors.
- Cleanup after a Nexus crash is done by the launch-time controller from inside its own group, not by the restarted Nexus, so the "never signal by OS id" rule is unchanged. The restarted Nexus only inspects (process group **and** lifecycle token) and reports.
- The ownership record is written before the runtime exists (the controller starts inert and launches the game only after the record is on disk), so interrupted launches are covered; a failed write aborts the launch.
- Unverifiable leftovers hold the active slot and the private-port claim, pause starts, and clear by themselves once the processes are gone. There is deliberately no "forget it" override.
- Linux only: other platforms cannot prove ownership, so they write no record and a surviving game after a crash there stays undetected; orderly shutdown still stops it.

Fresh `npm run verify`, 9 October 2026: on Windows 167 tests (145 passed, 22 Linux/POSIX-only checks skipped, none failed); in a Linux Node 22 container as the unprivileged `node` user all 167 pass, with none skipped, and 60 consecutive container runs were clean. The Docker LAN profile (read-only root, tmpfs `/tmp`, `init: true`) was exercised with the fixture: owner-only record created, game running under the controller, `docker stop` handled `SIGTERM` and exited 0. Real-game and real-host acceptance is not claimed.

Coverage: platform-independent supervisor/portal tests for clean restart, crash/restart, interrupted launch, failed cleanup, ambiguity and a damaged record (`test/restart-recovery.test.js`); journal and launcher-inspection unit tests; and real-process Linux scenarios (`test/serial/restart-recovery-linux.test.js`, run in their own pass because they start many processes and would otherwise widen other files' port-probe race window), including SIGKILL of a Nexus-like process, a game that ignores `SIGTERM`, a controller killed first (survivors reported, never signalled), a recycled group number, and the real `src/server.js` entry point with `SIGTERM` and `SIGKILL`.

### Optional presentation profile

After the core controls work, a small browser-local display-name profile can satisfy the planned R4 handoff: editable suggestion, absent-by-default compatibility, and no authoritative meaning. First define/test one versioned transport for the suggestion in the contract. Never forward Nexus's opaque browser/profile ID as a room, seat, host, or reconnect credential.

This profile is not a blocker for the first useful LAN release; each game's own create/join name entry remains sufficient.

**Exit:** a host can operate both games through the portal without commands; failures/switching are understandable; restart behavior is deterministic and accurately documented. Game-owned authority remains entirely separate.

## N3 — Integrated LAN release

**Dependencies:** N1's successful real-game baseline and N2's usable portal controls. Further Pirate PI3/PI4 and Captain CF4 matrix work is non-blocking under the 11 October direction.

1. Run `npm run verify` for changed deployment behavior. Retain the existing real-game campaign and successful user play-throughs as the gameplay baseline.
2. Deploy to the Debian Docker VM on Proxmox and verify portal/game reachability plus return to an idle library after VM reboot. Windows/macOS instructions must distinguish actually verified behavior from unverified platform assumptions.
3. Use [`deploy/PROXMOX.md`](../deploy/PROXMOX.md) for the repeatable setup: prepare locked dependencies/assets, configure game paths, start Nexus, choose game, share game/board links, stop/switch, update/roll back and troubleshoot.
4. Document manifest/readiness version compatibility and future contract migration policy. Keep an entirely original demo/fixture and distributable library metadata; do not copy the personal games' copyrighted assets into Nexus.
5. Reconcile `docs/PLAN.md`, `README.md`, architecture, adapter acceptance results, and restart limitations. Decide remaining R5 license/contribution/public-project polish separately where it does not affect functional acceptance.

**Done:** both games can be played through one LAN portal; one-runtime switching and cleanup pass; phone-only and advertised display behavior pass; no game-specific logic enters Nexus; setup and supported-platform claims match actual evidence.

## N4 — Friends-only remote-play milestone

**Status: implemented December 2026.** See "Current next step" above. Each installation passes the support gate for itself.

**Dependencies:** accepted LAN release. This is a separate substantial milestone, governed by the existing `docs/REMOTE-PLAY.md` support gate.

Group its work into these bounded outcomes rather than starting certificates independently in each game:

1. Separate private administration and public player ingress; establish the supported Linux protected-ingress boundary and admin protections.
2. Launch games under a distinct security identity/sandbox with tested denial of control-plane/provider credentials and appropriate resource/crash-loop limits.
3. Complete public proxy/WS/SSE canonicalization, origin, framing, size/time/backpressure/cleanup behavior and client-attribution controls.
4. Resolve tunnel credential ownership/rotation/revocation, IPv4/IPv6 exposure, public disable/kill switches, and necessary network restrictions.
5. Deliver stable trusted HTTPS invite/link/QR UX and documented operational support. Idle shutdown is optional; presence and anomaly signals are dropped.
6. Verify every applicable existing remote support-gate item on one documented profile before claiming remote support. Then coordinate game secure-context checks and any separately promoted Pirate Shake work.

Deployment, tunnel/provider configuration, and detailed operations are separately scoped execution work after the accepted LAN baseline; the runtime contract remains portable.

## Starting files and verification ownership

Read `AGENTS.md`, `GAME-CONTRACT.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `docs/GAME-AUTHORING-GUIDE.md`, and `docs/DEPLOYMENT-MODEL.md`. Read `docs/REMOTE-PLAY.md` for N4, not as a prerequisite to every LAN patch.

Core files: `src/registry.js`, `src/game-compatibility.js`, `src/server.js`, `src/game-proxy.js`, `src/runtime/supervisor.js`, `readiness.js`, `process-launcher.js`, private-port/process-group modules, and `public/app.js`. Existing focused tests include registry, compatibility, routing, server, readiness, launcher, supervisor, and process-group ownership coverage.

Use `npm run verify` for normal completion, game gates for game-owned behavior, and a real combined Nexus/browser/device campaign for the user-visible seam. Run `git diff --check` and inspect the scoped changes. These plans add no independent-agent roles, generated attestations, or workflow tooling requirements.

## Existing roadmap traceability

| Original scope | Execution grouping above |
|---|---|
| R0–R2 and schema-3 revision | Present on the adoption working tree; N0 verifies/finalizes the revised baseline |
| R3 real adapters | N1 plus the game-owned PI/CF milestones |
| R4 UX/resilience | N2; profile and metadata remain retained R4 work even if the first usable LAN release precedes them |
| R5 public-project polish | N3 release work plus the retained license/contribution/demo/support-documentation tasks |
| R6 remote play | N4; all detailed original support-gate obligations remain |

The original checkbox inventory below is preserved from the adoption working tree. It records implementation status on that tree; retaining an `[x]` is not a fresh test PASS. The execution milestones above refine sequencing, and do not drop unchecked product requirements. Do not mark all of R4 or R5 complete while their retained profile, metadata, license, contribution, or documented-platform tasks remain unfinished.

### Existing implementation inventory

## R0 — Platform baseline

- [x] Establish public project scope and architecture boundary.
- [x] Define schema-1 `boardgame.json` integration contract.
- [x] Make TV-less play mandatory for compatible games.
- [x] Add a runnable portal/API scaffold.
- [x] Add local configuration discovery and manifest validation.
- [x] Verify the scaffold with automated product checks.

## R1 — Runtime supervisor

- [x] Allocate private game ports.
- [x] Spawn manifest-declared game processes without shell interpolation.
- [x] Keep the launch boundary compatible with the remote-play isolation requirement: supported internet-facing deployment must be able to run games under a security identity/sandbox distinct from Nexus rather than relying on a same-OS-identity child as the only separation from trusted player ingress or administration.
- [x] Supply `HOST`, `PORT`, and `BASE_PATH` as environment variables and require the child to bind the assigned private host/port.
- [x] Migrate the game contract to schema 2 and replace configurable `runtime.healthPath` with the fixed private `GET /__nexus/status` readiness surface, updating `GAME-CONTRACT.md`, manifest validation, and tests atomically rather than redefining schema 1 in place.
- [x] Poll the fixed Nexus readiness surface and expose lifecycle state.
- [x] Implement graceful `SIGTERM` stop on Linux plus forced-shutdown fallback.
- [x] Enforce the initial one-active-game policy: stop the current runtime and release its process/port resources before starting another game runtime.
- [x] Add lifecycle tests using a tiny original fixture game.

## R2 — Single-port routing

- [x] Reverse-proxy HTTP under `/games/<id>/`, stripping the game `BASE_PATH` before forwarding to the private runtime except that any canonical post-prefix first path segment equal to ASCII `__nexus` case-insensitively is reserved and never player-proxyable.
- [x] Support WebSocket upgrades on the same game runtime/port.
- [x] Verify SSE/streaming behavior.
- [x] Reject invalid/unregistered game routes and any public path whose canonical post-prefix first segment is an ASCII case-insensitive match for `__nexus`, including encoded forms that canonicalize to such a case alias.
- [x] Add end-to-end routing tests against the fixture game, including lowercase `/games/<id>/__nexus/status`, direct mixed-case aliases such as `/games/<id>/__NEXUS/status` and `/games/<id>/__Nexus/status`, encoded mixed-case/canonicalization variants, unchanged ordinary game routes, near-name controls such as `/games/<id>/__nexusx/status` and `/games/<id>/__nexus-status`, and direct private Nexus readiness polling as a positive control.

## Contract revision gate before R3

The deliberately selected stricter common game shape is now promoted into the normative contract and implementation; real-game adapters may proceed.

- [x] Decide whether the remaining promoted behavioral requirements require a further contract/schema revision; do not silently redefine an already-supported contract version. (Schema 3.)
- [x] Promote the remaining selected runtime/browser/session requirements recorded in `docs/GAME-AUTHORING-GUIDE.md`, including same-origin browser behavior, service-worker containment, clean shutdown compatibility checks, server-authoritative shared state, session/recovery expectations where applicable, mandatory TV-less/standalone play, and the canonical optional `BASE_PATH/board/` entrypoint when dedicated-display support is advertised.
- [x] Define the future dedicated-display capability semantics so advertising dedicated-display support means the canonical public board entrypoint exists, while games that do not advertise it have no board-route requirement and every compatible game remains fully playable without that display.
- [x] Define the minimal optional Nexus player-presentation handoff: a reusable display name remains distinct from any opaque Nexus browser/profile ID, and neither replaces game-owned room/seat/reconnect identity or authorization.
- [x] Add reusable public landing/advertised-board availability and redirect-containment checks without teaching Nexus game rules or game-specific payloads. Broader browser/session/TV-less obligations require game-owned adapter acceptance in N1; the HTTP helper does not establish them.


### Retained remaining product scope

## R3 — First real adapters

- [x] Adapt Pirate Island to the game contract.
- [x] Adapt Flipping Stories/Captain Flip to a one-process LAN runtime.
- [x] Add base-path support to both games.
- [x] Add/verify TV-less standalone mode in both games.
- [x] Expose Captain Flip's existing TV/shared-board experience through the canonical optional `BASE_PATH/board/` entrypoint while keeping complete play possible without it.
- [x] Keep those game repositories independent; no copyrighted content enters Nexus.

## R4 — Library UX and resilience

- [x] Start/stop controls and visible lifecycle state. (Fixture-backed N2 interface slice; final adapter acceptance remains pending.)
- [x] Friendly startup/crash summaries and host-local runtime diagnostics. Implemented 10 October 2026: an owned stdout/stderr drain, four launch records with 32 KiB tails per stream, token redaction across chunks, bounded asynchronous private-file snapshots, and retained failure/exit details. No raw diagnostics are served to browsers. See `docs/ARCHITECTURE.md` and the README troubleshooting instructions. Final real-game acceptance remains N1/N3 work.
- [x] Use a host-configured player-facing `publicOrigin` for Open links, shared links and QR codes when the host opens Nexus through a loopback or internal address. Implemented 10 October 2026; without the setting, links follow the browser origin with the existing loopback warning. Format validation and regression coverage do not establish physical-device reachability; that remains N3 acceptance.
- [x] Distinguish runtime crashes from failed startups in the portal and clear stale success feedback. Implemented 10 October 2026 with explicit allowlisted failure causes, separate cleanup/recovery feedback, and regressions for crashes, late Start responses and delayed clipboard completion.
- [ ] Add the reusable Nexus player-presentation profile UX using the defined optional display-name handoff.
- [x] When the active game advertises dedicated-display support, offer an **Open board display** action/QR that opens its canonical `BASE_PATH/board/` entrypoint on an extra tablet, TV, monitor, or browser.
- [x] Game metadata/artwork hooks using only distributable assets. (Covers implemented 25 December 2026: a manifest names a picture in the game's own repository.)
- [x] Recover cleanly after Nexus restarts. (Implemented 9 October 2026 for the Linux launcher; other platforms stop the game on orderly shutdown only. Real-game and real-host acceptance remains N1/N3 work.)
- [x] Mobile-friendly portal. (Browser viewport and focus checks; representative real-device acceptance remains N3 work.)
- [x] Port the approved portal visual direction, **A5 "Top-Down Table + QR"** (approved 8 October 2026), from the reference mock in [`docs/design/portal-a5/`](design/portal-a5/index.html) into `public/`. Keep `public/app.js` lifecycle behaviour and tests intact and reuse `public/qr.js` instead of the mock's CDN QR library. Self-host the fonts rather than loading Google Fonts, so the portal makes no third-party requests and works without internet. Mock-only fields (play time, genre, cover art) wait for the metadata/artwork hook above. (Ported 9 October 2026: lifecycle tests unchanged; the join and board-display QR tickets copy their link instead of showing it; box art is generated from the game name until the artwork hook exists; fonts are bundled under `public/fonts/` with their OFL licences. Browser-checked at desktop and 390px widths; real-device acceptance remains N3 work.)

## R5 — Public-project polish

- [ ] Add an entirely original fixture/demo game.
- [ ] Decide and add project license.
- [ ] Add contribution guidance.
- [ ] Document installation on Windows/Linux/macOS.
- [ ] Define compatibility/versioning policy for future contract revisions.

## R6 — Friends-only remote play support

`docs/REMOTE-PLAY.md` is the detailed architecture and acceptance gate for this milestone. The roadmap items below group that work; they do not weaken or replace its support-gate requirements. A tick means implemented and covered by the automated tests, not verified on an installation; each installation does that with the gate.

- [x] Separate private administration from public player ingress, with supported Linux player ingress using a protected Unix socket or a documented compensated exception.
- [x] Run supported remote game runtimes under a distinct security identity/sandbox from Nexus and deny the real game execution context access to trusted player ingress, the Nexus admin control plane, and provider/host credential or sensitive-control surfaces.
- [x] Establish per-game resource limits, crash-loop controls (a crashed game is never restarted automatically), and the deployment-profile checks needed to prove the supported game sandbox retains required game networking while remaining isolated from local control authority.
- [x] Complete remote-player proxy hardening for canonical path/traversal handling, Host validation, forwarded-header/client attribution, HTTP framing and size/time/connection limits, WebSocket Origin/message/backpressure behavior, SSE cleanup, and generic failure responses.
- [x] Add admin Host, CSRF, frame, and audit protections.
- [x] Resolve the Cloudflare Tunnel credential model and document credential storage, ownership, rotation/revocation, and the external disable procedure before production public ingress.
- [x] Supply player-only Cloudflare ingress that publishes no game port or admin surface. (Each installation verifies its own exposure over IPv4 and IPv6.)
- [x] Add local public-ingress kill switches, document the external one, and keep games off every network.
- [ ] Supply a tested rule that restricts the connector's egress to Cloudflare and DNS.
- [x] Add route/IP/connection counts, structured events, and safe throttling. (Expected-player configuration, presence and graded anomaly signals were dropped 30 December 2026.)
- [x] Add the stable HTTPS friend invite flow, including copy-link, share and QR actions and no-login joining.
- [ ] Optional: configurable idle shutdown.
- [ ] Verify representative secure-context/mobile-browser behavior, WSS/SSE and reconnect flows, Nexus-owned security headers, and service-worker containment.
- [ ] Produce the security/operations companion documentation required for the supported deployment profile, including patch/update handling and any threat-model, hardening, monitoring, or incident-response artifacts needed by the final support gate.

## Real-game roadmap ownership

- [Pirate Island](<../../pirate-island/PLAN.md>) owns its M7 acceptance, schema migration, room discovery, local assets, and game session/recovery behavior.
- [Captain Flip](<../../Captain Flip/docs/PLAN.md>) owns its single production runtime, one-table create/host flow, public paths, game authority, and optional board pairing.
- Both games implement [GAME-CONTRACT.md](../GAME-CONTRACT.md). Manifest schema 3 and readiness payload schema 2 must not be conflated.

Nexus must not create game-specific branches for rules, rooms, credentials, forecast, or dice semantics. Supporting a game does not make its personal/copyrighted content part of the Nexus project.
