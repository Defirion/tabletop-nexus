# Docker deployment (homelab LAN profile)

To connect players over the internet, set up the [split profile](#separate-players-from-host-controls)
and then follow [TUNNEL.md](TUNNEL.md), which also covers how to turn access off. To test
Cloudflare without it, use [CLOUDFLARE.md](CLOUDFLARE.md). That separate Unix-socket connection test runs no
games, publishes no TCP ports and starts no connector by default.

For the always-on Debian VM on Proxmox, follow [PROXMOX.md](PROXMOX.md). It covers
the VM, Docker installation, both real games, LAN links, reboot behavior,
updates/rollback and backups. Copyable VM settings are in
[`vm.env.example`](vm.env.example) and
[`nexus.config.vm.example.json`](nexus.config.vm.example.json).

Nexus runs as one container. Games are **not** in the image: they are git clones on the host, bind-mounted read-only at `/games`. Nexus re-reads its config and every `boardgame.json` on each library request, so adding or updating a game needs neither a rebuild nor a Nexus restart.

This is the LAN profile. By default games run as child processes inside the Nexus container under the same user, which is the original trusted-LAN model; [Isolate games from Nexus](#isolate-games-from-nexus) moves them into their own container. Do not use the LAN profile for remote play; that needs the split profile and the gate in [`../docs/REMOTE-PLAY.md`](../docs/REMOTE-PLAY.md).

## Host layout

```text
/srv/homestack/nexus/
├── config/                  mounted at /config (read-only)
│   └── nexus.config.json
└── games/                   mounted at /games (read-only)
    ├── pirate-shake/        git clone; node_modules installed by update-game.sh
    └── other-game/
```

`config/nexus.config.json` lists games by their path **inside the container**:

```json
{ "games": [ { "path": "/games/pirate-shake" } ] }
```

## One-time setup

On the Docker host, with `git` installed and a user in the `docker` group:

```bash
sudo mkdir -p /srv/homestack/nexus/games /srv/homestack/nexus/config
sudo chown "$USER": /srv/homestack/nexus /srv/homestack/nexus/games /srv/homestack/nexus/config

git clone <nexus-repo-url> ~/tabletop-nexus
cd ~/tabletop-nexus
cp deploy/nexus.config.example.json /srv/homestack/nexus/config/nexus.config.json
docker compose -f deploy/compose.yaml up -d --build
```

The portal is on host port `8400` (override with `NEXUS_PORT`). `NEXUS_HOME` overrides `/srv/homestack/nexus`. `NEXUS_BIND_IP` selects the published host IPv4 address (default `0.0.0.0` for existing installations); set the VM's reserved LAN address for the Proxmox profile. `NEXUS_IMAGE` selects the build/runtime image tag (default `tabletop-nexus:local`); export the same value for `update-game.sh`.

The whole config directory is mounted so editors that save by atomic rename are visible on the next library refresh. `NEXUS_CONFIG` inside the container remains `/config/nexus.config.json`.

For an existing installation, move the old file into the new directory and recreate the container once with the updated Compose file (stop the active game first):

```bash
mkdir -p "${NEXUS_HOME:-/srv/homestack/nexus}/config"
mv "${NEXUS_HOME:-/srv/homestack/nexus}/nexus.config.json" "${NEXUS_HOME:-/srv/homestack/nexus}/config/nexus.config.json"
docker compose -f deploy/compose.yaml up -d
```

## Add a game

```bash
git clone <game-repo-url> /srv/homestack/nexus/games/pirate-shake
bash ~/tabletop-nexus/deploy/update-game.sh pirate-shake
```

Then add `{ "path": "/games/pirate-shake" }` to `config/nexus.config.json`. The game appears in the portal within a second.

Private repositories need read access from the host, for example a read-only deploy key per repository.

## Update a game

When and in which order: [`docs/RELEASING-GAMES.md`](../docs/RELEASING-GAMES.md). This section is the server part.

Push to GitHub from your PC, then on the host:

```bash
bash ~/tabletop-nexus/deploy/update-game.sh pirate-shake
```

The script:

1. fetches and resolves the remote's default branch (or `--ref <branch|tag|commit>`);
2. validates the target `boardgame.json` with Nexus's own parser **before** checking it out, because one invalid manifest fails the whole library;
3. refuses while that game is the active runtime, or while Nexus is mid-start/stop;
4. checks out the commit (detached; the server copy is deploy-only, local edits are discarded);
5. installs locked dependencies inside the Nexus image, so they match the runtime's Linux and Node. npm games require `package-lock.json`. pnpm games require `pnpm-lock.yaml` and an exact `packageManager: "pnpm@X.Y.Z"` in `package.json`; the installer downloads that version into its disposable `/tmp`. A game with a `build` script gets full dependencies, runs its build, then removes development dependencies (using a frozen production install for pnpm workspaces).

Games must launch from those prepared artifacts. The running container mounts `/games` read-only and has no build tools installed globally. Pirate Island prepares its web client and compiled server with `pnpm build`; Captain Flip uses `npm run build`. Both are handled by the same updater.

Roll back with `--ref <older-commit>`. Use `--reinstall` to reinstall dependencies without a new commit.

The running-game check happens before the install. Don't start that game in the portal while an update is in progress.

## Test on phones

Set `publicOrigin` in `config/nexus.config.json` to the Docker host's LAN URL, for example `http://192.168.10.210:8400`, so the portal's QR codes and share links work on phones. Open that URL on devices connected to the same LAN, then start a game from the portal. The phones use the Nexus port; no game port needs publishing.

With Docker Desktop, `NEXUS_HOME` can also be an absolute Windows directory containing `config/` and `games/`. Prepare dependencies inside Linux containers rather than copying Windows `node_modules`. The updater is a Bash host script; a local source snapshot can be prepared with its same installer, before launching Compose:

```powershell
$env:NEXUS_HOME = 'C:/path/to/nexus-home'
docker compose -f deploy/compose.yaml build
docker run --rm --user 1000:1000 -e HOME=/tmp -e npm_config_cache=/tmp/.npm -v "${env:NEXUS_HOME}/games/pirate-island:/work" -w /work tabletop-nexus:local node /app/deploy/install-game.mjs
docker compose -f deploy/compose.yaml up -d
```

Run the installer once per game folder, and list each `/games/<folder>` in the config. Stop the game before preparing another version. Source snapshots need refreshing explicitly; Git clones managed by `update-game.sh` support the normal update/rollback flow above.

If the portal works on the Windows host but other LAN devices cannot reach it, check Windows Firewall as well as the published port. On a trusted Private network, an elevated PowerShell can add a rule limited to the local subnet and the active Wi-Fi interface (replace the interface name with the one shown by `Get-NetConnectionProfile`):

```powershell
New-NetFirewallRule -Name 'TabletopNexus-LAN' -DisplayName 'Tabletop Nexus (private LAN)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8400 -Profile Private -RemoteAddress LocalSubnet -InterfaceAlias 'Wi-Fi 2'
```

Ping uses a separate ICMP rule; a failed ping alone does not establish that the portal port is blocked. The 10 October 2026 Docker Desktop mobile run passed after scoped TCP 8400 and ICMP echo rules were enabled on the host's Private Wi-Fi interface.

## Isolate games from Nexus

Add the second Compose file to run games in a locked-down container of their own, with no network and no access to Nexus's configuration or controls:

```bash
docker compose -f deploy/compose.yaml -f deploy/compose.isolated.yaml up -d --build
```

Stop the active game first, because Nexus is recreated. Use **both** `-f` options in every later command for this installation; leaving the second one out returns games to the Nexus container. The Nexus log confirms the mode: `Game isolation: runner at /run/nexus-runner`.

Nothing changes for players, `update-game.sh` or the game folders, whose files must stay world-readable (the default `umask 022`). A game that needs internet access will not work in this profile.

Optional settings: `NEXUS_GAME_MEMORY` (default `1g`), `NEXUS_GAME_CPUS` (default `2`) and `NEXUS_MEMORY` for Nexus itself (default `512m`). These are starting points, not measured needs. A game that exceeds its memory limit stops and the portal reports it.

If games will not start, check `docker compose -f deploy/compose.yaml -f deploy/compose.isolated.yaml ps`: `game-runner` should be healthy. It restarts itself when a game leaves processes behind. Both containers must use the same image; recreate them together. To go back, stop the game and run the original single-file command with `--remove-orphans`.

This is one part of the [remote-play gate](../docs/REMOTE-PLAY.md); on its own it does not make the portal safe to publish.

## Separate players from host controls

This is the arrangement remote play needs, including limits on what one visitor can demand and an audit log. **Before you share a public address,** test the kill switches and the rest of the [remote-play gate](../docs/REMOTE-PLAY.md#15-remote-play-support-gate) on this machine. The player site starts closed every time Nexus starts; **Open player site** on the host page lets people in, and **Close player site** disconnects everyone. Until a tunnel is connected, players cannot reach this profile from a browser, so keep using the LAN profile for actual play.

It needs isolated games and Docker Compose 2.24 or newer. Add two settings to the environment file you use for Compose:

```bash
# The address players will use. HTTPS only, no trailing slash.
NEXUS_PLAYER_ORIGIN=https://play.example.com
# The private address you will open for Start/Stop. A different hostname.
NEXUS_ADMIN_ORIGIN=https://nexus-vm.your-tailnet.ts.net
```

```bash
docker compose -f deploy/compose.yaml -f deploy/compose.isolated.yaml -f deploy/compose.split.yaml up -d --build
```

| | Players | Host controls |
| --- | --- | --- |
| Reached through | Unix socket in the `player-socket` volume, group 2100 only | `127.0.0.1:8400` on this machine, unless `NEXUS_ADMIN_BIND_IP` is set |
| Can start or stop games | No | Yes |
| Serves game pages | Yes | No; links lead to the player address |

The next step, connecting the player socket to the internet, is in [TUNNEL.md](TUNNEL.md).

`NEXUS_BIND_IP` no longer applies: the portal leaves your LAN. To open host controls from your own devices, install Tailscale on this machine, enable HTTPS certificates for the tailnet, and run:

```bash
sudo tailscale serve --bg --https=443 127.0.0.1:8400
sudo tailscale serve status
```

**When Tailscale runs on your firewall** and routes to this machine, publish host controls on
the machine's own address, so a phone on your tailnet can open them. For example:

```bash
NEXUS_ADMIN_BIND_IP=192.168.1.20
NEXUS_ADMIN_ORIGIN=http://192.168.1.20:8400
```

Then open `http://192.168.1.20:8400`. There is no login: every device your firewall lets
reach that address can operate Nexus, so allow only your own. The tunnel container can reach
this port too. Nexus refuses requests carrying Cloudflare's headers, which stops a tunnel
pointed there by mistake, but not someone who has taken over the connector itself.
Over plain http the page has no **Share the link** button; tap the QR code to copy the link.

To keep host controls off the network altogether, leave them on the loopback address and
open them through SSH from your own PC instead. Set
`NEXUS_ADMIN_ORIGIN=http://localhost:8400`, then run this on the PC and open that address:

```bash
ssh -N -L 8400:127.0.0.1:8400 <user>@<vm-address>
```

With Tailscale Serve, `status` must describe it as available within your tailnet only. Never use `tailscale funnel`, which publishes to the internet; Nexus refuses Funnel and Cloudflare traffic on this address as a safety net. Limit who can reach the machine with Tailscale access rules: everyone who can open this address can operate Nexus. Turn it off with `sudo tailscale serve --https=443 127.0.0.1:8400 off`.

A `403` from host controls usually means the address in the browser differs from `NEXUS_ADMIN_ORIGIN`. If Nexus will not start, its log names the missing or conflicting setting. `update-game.sh` works unchanged.

Nexus and the game may each use up to 1 GB of memory in this profile (`NEXUS_MEMORY`, `NEXUS_GAME_MEMORY`). Do not lower these without repeating the deployment tests: they are what keeps a flood of unread downloads from ending the game.

### Read the audit log

```bash
# Who started or stopped a game or opened the player site, and any crashes
docker exec tabletop-nexus tail -n 20 /var/lib/nexus-audit/admin-audit.jsonl
# Refused traffic, summarised once a minute
docker exec tabletop-nexus tail -n 20 /var/lib/nexus-audit/security-events.jsonl
```

An empty second file is normal. `player.request-rate` or `player.active-requests` from one address means one visitor was slowed down; if it is a friend's address during normal play, the limits in `src/player-limits.js` are too tight. The files contain Tailscale user names and, for refused traffic, visitors' IP addresses, so treat copies as personal data.

The log lives in the `audit-log` volume and survives updates. `docker compose down -v` deletes it. If Nexus says it could not write its audit log, check free disk space; Stop keeps working meanwhile. To keep a copy:

```bash
docker cp tabletop-nexus:/var/lib/nexus-audit ./nexus-audit-$(date +%F)
```

### Check speed, probing and waste

```bash
bash ~/tabletop-nexus/deploy/health.sh      # the last 7 days; add a number for other days
```

It says in plain words whether games answer quickly, who is poking at the site and what is wasteful, and only reads. Times are measured on this machine: they show a slow game, not a friend's slow connection or phone. Probing shows what Nexus refused; it cannot recognise someone who misuses a game through its normal pages.

## Update Nexus itself

Follow [Updates and rollback](PROXMOX.md#updates-and-rollback): check out the chosen commit, build it under a **new** `NEXUS_IMAGE` tag, and keep the old image so you can go back without rebuilding.

Pass **every** `-f` file this installation already uses. Running `compose.yaml` alone on an isolated installation succeeds, but puts games back inside the Nexus container. Afterwards, the Nexus log must still say `Game isolation: runner at /run/nexus-runner`.

Stop the active game in the portal first. Recreating the container ends every process inside it, games included, and Nexus starts with no active game. `docker stop` sends `SIGTERM`, which Nexus handles by stopping the active game before exiting.

## Container settings

- `init: true` runs a small init as PID 1 so stray processes are reaped.
- `restart: unless-stopped` brings Nexus back when Docker starts, except after an intentional stop. The portal returns idle; live games are not restored. The healthcheck reports health but does not restart an unhealthy container.
- `stop_grace_period: 30s` allows the active game's shutdown before Docker forces container termination.
- `read_only: true` with a tmpfs at `/tmp`, and log rotation, per the homestack conventions.
- Nexus keeps a small restart-recovery record under `/tmp` (the tmpfs; override with `NEXUS_STATE_DIR`). It never needs to survive the container: a recreated container has no processes to recover. Because the root filesystem is read-only, a missing writable `/tmp` would make game starts fail rather than run untracked.
- Only the Nexus port is published. Game ports are private `127.0.0.1` ports inside the container that runs the game.
- In the default profile Nexus and the active game share the container's memory. The isolated profile gives each its own limit.

## Inspect game diagnostics

Nexus prints its host-local `runtime-diagnostics.json` path in `docker logs tabletop-nexus`. In the default profile, read it without exposing a new HTTP route:

```bash
docker exec tabletop-nexus cat /tmp/tabletop-nexus-1000/runtime-diagnostics.json
```

The file appears after the first game launch. It retains the latest four launches and bounded stdout/stderr tails, including failures and exits. It uses the `/tmp` tmpfs and is lost when the container stops or is recreated; copy needed excerpts before then. A custom `NEXUS_STATE_DIR` needs a private directory writable by the container's `node` user. Readiness/lifecycle tokens are removed, but games can print other private information, so keep diagnostics on the host and review excerpts before sharing.
