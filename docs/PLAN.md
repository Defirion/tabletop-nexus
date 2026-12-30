# Tabletop Nexus — roadmap

Updated 30 December 2026. This page lists what is finished, what is decided and what is still open. The state of a particular installation belongs in that installation's own records.

## Finished

| Part | What exists | Described in |
|---|---|---|
| Game contract | Manifest schema 3 and readiness payload schema 2; older manifests are rejected, never upgraded automatically | [`GAME-CONTRACT.md`](../GAME-CONTRACT.md) |
| Runtime | One active game, private ports, launch without a shell, readiness tied to the launch, graceful then forced stop, recovery after a Nexus restart | [`ARCHITECTURE.md`](ARCHITECTURE.md) |
| Routing | HTTP, WebSocket and SSE through one port; the private `__nexus` namespace is never served to players | [`ARCHITECTURE.md`](ARCHITECTURE.md) |
| Portal | Start, stop and switch, clear failure messages, share links and QR codes, game covers, local diagnostics for the host | [`ARCHITECTURE.md`](ARCHITECTURE.md) |
| LAN deployment | Docker Compose profile, setup guide for a Debian VM | [`deploy/`](../deploy/README.md) |
| Remote play | Games isolated without a network, separate player and host entrances, player limits, audit log, tunnel connector, off switches | [`REMOTE-PLAY.md`](REMOTE-PLAY.md) |

"Finished" means implemented and covered by the automated tests. Remote play additionally has to pass the [support gate](REMOTE-PLAY.md#15-remote-play-support-gate) on each installation.

## Decided

- Nexus knows how to run games, not how they work. No game-specific branches for rules, rooms or credentials.
- Every game must be fully playable without a TV. A shared board is optional.
- One game runs at a time.
- A Nexus restart ends the live game. Nexus never adopts a game that survived a crash; it reports it and waits until the processes are gone.
- Players never log in, and anyone may open a table. Only the host page operates games and the player site (24 December 2026).
- No expected-player settings, presence cookies or graded anomaly levels (30 December 2026); the reasons are in [`REMOTE-PLAY.md`](REMOTE-PLAY.md#7-traffic-visibility).
- No copyrighted game rules, art or data in this repository.

## Open

**Remote play**

- [ ] Supply a tested rule that restricts the connector's egress to Cloudflare and DNS.
- [ ] Check representative phones: secure-context features, WebSocket and SSE reconnects, browser headers, service-worker containment.
- [ ] Write the operations documents for the supported profile: updates, monitoring and incident response.
- [ ] Optional: local ingress for playing at home without internet, idle shutdown, automatic closing of the player site, and the missing browser security headers ([details](REMOTE-PLAY.md#14-remaining-work)).

**Games on real devices**

- [ ] Record which phones, browsers and player counts were tried, and check accessibility. So far full games were played on phones without noting those details.

**Public project**

- [ ] Choose and add a license.
- [ ] Add an entirely original demo game.
- [ ] Add contribution guidance.
- [ ] Document installation on Windows and macOS, stating what was tested.
- [ ] Define how future contract versions are introduced and old ones retired.

**Portal**

- [ ] Optional: remember a display name and suggest it to games. It never becomes an identity, a seat or a credential.

## Working on it

Run `npm run verify` before a change counts as complete. Some checks need Linux and are skipped elsewhere. Game rules, sessions and reconnecting are tested in each game's own repository.

The dated working notes behind this page, with the test results of each step, are in the [version of 30 December 2026](https://github.com/Defirion/tabletop-nexus/blob/664e289/docs/PLAN.md). The [plan before October 2026](archive/PLAN-before-adoption-2026-10-05.md) is archived.
