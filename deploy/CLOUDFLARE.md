# Prepare Cloudflare Tunnel on the public-services VM

**To connect the real player site, follow [TUNNEL.md](TUNNEL.md) instead.** It starts
closed, so it doubles as the connection check. This older page remains for testing
Cloudflare on a machine where the split Nexus profile is not running.

This prepares a **connection check**, alongside the working LAN service. It does
not publish playable games. The new process has no game/config mounts, runtime
launcher or admin routes, and no TCP listener. The existing Nexus Compose project
and port 8400 stay separate. For the real player listener, set up the split profile and
its own tunnel with [TUNNEL.md](TUNNEL.md).

You can do this from the Debian VM's **Console** in Proxmox. SSH is an optional
way to reach that same shell later; no SSH hostname needs deciding first. Use the
existing VM administrator account with `sudo` and Docker access. These commands
run on the VM, not in Windows PowerShell or on the Proxmox host.

## Prepare locally on the VM, without a tunnel

First get a Nexus revision containing `deploy/compose.ingress-check.yaml` onto
the VM, using the normal source update process. Keep the working LAN release
image and container as they are. From that checkout (normally `~/tabletop-nexus`):

```bash
cd ~/tabletop-nexus
sudo install -d -o root -g root -m 0755 /srv/homestack/nexus-ingress-check
sudo install -d -o 1000 -g 2100 -m 0750 /srv/homestack/nexus-ingress-check/ingress
sudo install -d -o root -g root -m 0700 /srv/homestack/nexus-ingress-check/credentials
sudo install -o "$USER" -g "$(id -gn)" -m 0600 deploy/ingress.env.example \
  /srv/homestack/nexus-ingress-check/ingress.env
nano /srv/homestack/nexus-ingress-check/ingress.env
```

Set `NEXUS_PUBLIC_ORIGIN` to the HTTPS address you intend to share, for example
`https://play.yourdomain.com`, without a trailing slash. No live DNS entry or
Cloudflare account token is needed for this first stage. Keep the separate
`NEXUS_INGRESS_IMAGE` tag so this build does not overwrite the LAN release image.
The example pins a cloudflared release; review/pin updates deliberately.

Define a convenience function for this checkout. Repeat it when opening a new
shell; it uses the env file as Compose substitutions, not executable shell code:

```bash
nexus_ingress() {
  docker compose --project-name tabletop-nexus-ingress-check \
    --env-file /srv/homestack/nexus-ingress-check/ingress.env \
    -f "$HOME/tabletop-nexus/deploy/compose.ingress-check.yaml" "$@"
}
nexus_ingress config --quiet
nexus_ingress build ingress-check
nexus_ingress up -d --no-build --wait ingress-check
nexus_ingress exec ingress-check node src/ingress-check.js --probe
nexus_ingress ps
```

Adjust the checkout path in the function if yours differs. The container should
be healthy with **no published ports**. Only `ingress-check` starts; cloudflared
is behind the explicit `tunnel` profile. No credentials file is required yet.
The health probe uses the socket and the configured Host, checking the exact
connection-check marker rather than just any HTTP 200.

The service runs as UID 1000/GID 2100. Its directory is `0750`, socket `0660`.
The future connector runs as UID 65532/GID 2100 with a read-only socket-directory
mount: it can connect, but cannot replace the socket. Do not add games or other
services to that group or mount. Neither service gets the Docker socket.

## Later: create the tunnel in your Cloudflare account

Use a domain active in your Cloudflare account. Create a **remotely managed
Cloudflare Tunnel** in the dashboard and give it a distinct name, such as
`nexus-ingress-check`. Cloudflare's [setup instructions](https://developers.cloudflare.com/tunnel/get-started/)
cover the account steps. We use a per-tunnel token file; the VM does not need an
account API token or the account-wide `cert.pem` login credential.

Copy **only the tunnel token** from the dashboard's connector command. Do not
run that generated command or paste the token into chat, `ingress.env` or Git.
On the VM, enter it at a hidden prompt:

```bash
sudo -v
set +x
read -r -s -p 'Paste tunnel token: ' NEXUS_TUNNEL_TOKEN
printf '\n'
sudo install -o 65532 -g 65532 -m 0400 /dev/null \
  /srv/homestack/nexus-ingress-check/credentials/tunnel-token
printf '%s' "$NEXUS_TUNNEL_TOKEN" | sudo tee \
  /srv/homestack/nexus-ingress-check/credentials/tunnel-token >/dev/null
unset NEXUS_TUNNEL_TOKEN
```

The root-only host credentials directory prevents other host users traversing
it. Only cloudflared receives the token's read-only mount at
`/run/secrets/tunnel-token`; the connection-check container gets no credential
mount or token environment variable. Compose file-backed secrets preserve host
permissions, so keep the ownership/mode above.

In that tunnel's published-application settings, add exactly this mapping:

| Setting | Value |
| --- | --- |
| Public hostname | The hostname from `NEXUS_PUBLIC_ORIGIN` |
| Service type | Unix socket / UNIX |
| Service URL | `unix:/run/nexus-player/player.sock` |
| HTTP Host Header (origin setting) | The hostname from `NEXUS_PUBLIC_ORIGIN`, including a port if explicitly configured |

Cloudflare supports [Unix-socket application routes](https://developers.cloudflare.com/tunnel/concepts/routing/).
The path is inside the connector container. Do not point this route at the VM's
LAN Nexus port, a game port, the Proxmox UI, or any administration service. Use
the default nonmatching-route rejection and add no wildcard/private-network
routes to this dedicated tunnel. No player Access login is part of this model.

Start the opt-in connector:

```bash
nexus_ingress --profile tunnel pull cloudflared
nexus_ingress --profile tunnel up -d --no-build --wait
nexus_ingress --profile tunnel logs --tail 40 cloudflared
```

The image uses [`--token-file`](https://developers.cloudflare.com/tunnel/reference/run-parameters/#token-file)
(supported since 2025.4.0). It has a private Docker bridge for outbound tunnel
connections and no published ports; the connection-check container itself has
networking disabled. The connector's bridge is not connected to other Compose
services. It is not a firewall against the host/LAN; restricting the connector's
[egress](../docs/REMOTE-PLAY.md#210-egress) needs a rule on the VM. No router port forwarding is needed.

Open the public HTTPS address on a phone with Wi-Fi off. Expect **Tabletop Nexus
connection check** and “Gameplay is not enabled here.” `/healthz` should return
`mode: "ingress-check"` and `gameplayEnabled: false`; `/api/games`, `/admin` and
`/games/...` must return 404. A successful check establishes tunnel connectivity,
not remote gameplay support.

## Stop, rotate, update and recover

Disable public access locally, leaving the connection test available only over
its local socket:

```bash
nexus_ingress --profile tunnel stop cloudflared
```

For an external disable path, delete/disable the published-application route in
Cloudflare from another device; verify the public URL no longer serves the page.
If compromise is suspected, remove the tunnel/its connections and rotate its
token from Cloudflare, even if the VM is unreachable. Token rotation alone does
not necessarily end established connections; follow Cloudflare's
[rotation/forced-disconnection procedure](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/).

For routine rotation: stop cloudflared, refresh the token in Cloudflare, replace
the file using the hidden-prompt commands above, then **recreate** the connector
with `nexus_ingress --profile tunnel up -d --no-build --force-recreate cloudflared`.
Confirm connectivity and that the old token cannot establish a new connection.
Treat token-containing VM backups as secrets. Keep recovery access to the
Cloudflare account outside this VM.

For image updates, stop the connector, change its pinned image tag in
`ingress.env`, pull it and recreate it. Review updates regularly; do not enable
unattended image updates. The connection-check and cloudflared resource caps
are preparation defaults, not measured game-session limits.

An orderly stop removes `player.sock`; container restarts recreate it. After an
unclean exit (crash, OOM kill, VM power loss) a stale socket can remain. Startup
replaces it only when it is a socket owned by the service UID and connecting to
it is refused, so the service recovers on its own. It refuses every other existing
path: a live listener, a regular file, a symlink or another owner's socket. If
startup reports that the path already exists, stop this project before
inspecting/removing it:

```bash
nexus_ingress --profile tunnel down
sudo stat /srv/homestack/nexus-ingress-check/ingress/player.sock
sudo ss -xlpn
```

Only after confirming what the path is, that no process listens on it, and that
no other instance is using this directory, remove that one file (never recursively
remove the installation). Then start `ingress-check` again and run its probe.
Unreadable directories usually mean ownership/mode mismatch; a 403 indicates
the origin Host setting differs from `NEXUS_PUBLIC_ORIGIN`; a tunnel 502 usually
means the connector cannot reach the socket. Keep debug logging off: it can
include request headers. Do not share raw logs containing credentials.

This check does not prepare playable remote games. Those need the isolated and split
profiles ([README.md](README.md#separate-players-from-host-controls)) and the full
[`REMOTE-PLAY.md`](../docs/REMOTE-PLAY.md#15-remote-play-support-gate) acceptance gate.
