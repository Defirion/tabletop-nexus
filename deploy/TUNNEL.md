# Connect the player site to the internet

This puts the player site behind your public address through a Cloudflare Tunnel.
Host controls stay private on Tailscale. No router port is opened.

**Use a test address and keep it to yourself until every check at the end of this
page and the rest of the [remote-play gate](../docs/REMOTE-PLAY.md#15-remote-play-support-gate)
pass.** The automated tests use a stand-in connector, so nothing but these checks covers
your live tunnel.

## Turn it off

Learn these before turning it on. Any one of them is enough.

| Where you are | Do this | What it does |
| --- | --- | --- |
| Any device on your tailnet | Host page: **Close player site** | Disconnects everyone and shows a closed page. The game keeps running. |
| The VM (Proxmox console works) | `docker stop tabletop-nexus-tunnel` | Disconnects the VM from Cloudflare within seconds. Stays off after a reboot. |
| Any browser, even if the VM is down or untrusted | Cloudflare: delete the tunnel's published application, then rotate its token with **Also disconnect existing replicas** selected | Cuts the VM off from outside. |

If you think Nexus or the VM itself has been taken over, do not rely on the first
one: use Cloudflare, then shut the VM down in Proxmox.

Nexus always starts with the player site closed. After a restart, update or power cut,
nobody gets in until you press **Open player site**.

Files that Cloudflare or a friend's browser has already saved, such as card images, can
still load after the site is closed. To remove Cloudflare's copies, purge its cache.

## Before you start

- The [split profile](README.md#separate-players-from-host-controls) is running on the
  VM, and you can open the host page through Tailscale. If Tailscale runs on your firewall,
  the host page is on the VM's own address, for example `http://192.168.1.20:8400`
  ([settings](README.md#separate-players-from-host-controls)). The connector can then reach
  that port as well. Nexus refuses requests with Cloudflare's headers there, but never
  publish that address in the tunnel.
- `NEXUS_PLAYER_ORIGIN` is the public address you will create below. Changing it
  later needs Nexus to be recreated.
- Your domain is active in your Cloudflare account, with two-factor sign-in enabled.

The host page should say the player site is closed. Leave it closed.

## 1. Create the tunnel in Cloudflare

Create a **remotely managed tunnel** in the dashboard
([Cloudflare's instructions](https://developers.cloudflare.com/tunnel/get-started/)),
for example `nexus-players`. Add one published application and nothing else:

| Setting | Value |
| --- | --- |
| Public hostname | The hostname in `NEXUS_PLAYER_ORIGIN` |
| Service | `unix:/run/nexus-player/player.sock` |
| HTTP Host Header (additional settings, HTTP) | The same hostname |

Do not add private networks, wildcards or any other address to this tunnel: the
connector can reach your home network, so whoever controls its settings could too.
These files do not restrict that; a firewall rule on the VM can
([what to allow](../docs/REMOTE-PLAY.md#210-egress)).
Dashboard labels may differ slightly from these.

Do not run the install command the dashboard shows. You only need the token in it.

## 2. Save the token on the VM

The token lets anyone run your tunnel. Never put it in chat, an env file or Git.
Run these three blocks one at a time, because the second waits for you to paste the
token (nothing is shown as you paste):

```bash
sudo install -d -o root -g root -m 0700 /srv/homestack/nexus-tunnel
```

```bash
read -r -s -p 'Paste tunnel token: ' TOKEN; printf '\n'
```

```bash
sudo install -o 65532 -g 65532 -m 0400 /dev/null /srv/homestack/nexus-tunnel/tunnel-token
printf '%s' "$TOKEN" | sudo tee /srv/homestack/nexus-tunnel/tunnel-token >/dev/null
unset TOKEN
```

Only the connector can read this file. Nexus and the games never see it. VM backups
contain it, so protect them accordingly.

## 3. Connect

```bash
cd ~/tabletop-nexus
docker compose -f deploy/compose.tunnel.yaml up -d --wait
docker logs --tail 20 tabletop-nexus-tunnel
```

It is a separate Compose project, so updating Nexus never starts or stops it. If Docker
says the external volume is missing, the split profile is not running. Set
`NEXUS_PLAYER_VOLUME` if you changed the project name.

## 4. Check the kill switches first

Use a phone with Wi-Fi off, in a private window. Check each step before the next one.

1. Open your public address. Expect **The table is closed**.
2. On the host page, press **Open player site** and start a game. The phone opens the
   player site by itself within about 10 seconds, and can join.
3. With the game open on the phone, press **Close player site**. The phone loses the
   game, and reloading shows the closed page, which opens by itself once you open the site again.
4. On the VM, run `docker stop tabletop-nexus-tunnel`. The phone gets a Cloudflare
   error page, and the host page still works over Tailscale. Reboot the VM and confirm that
   `docker ps` does not list the tunnel. Start it again with step 3 of this guide.
5. From another device, use the Cloudflare row in the table above. Confirm the phone
   gets an error, then restore the published application and save the new token.
6. The phone must get a "not found" answer for `/admin`, and the host page's address
   must not open on it.

Then confirm the host page's actions were recorded:

```bash
docker exec tabletop-nexus grep player-access /var/lib/nexus-audit/admin-audit.jsonl
```

Close the player site when you finish. Write down the date and results: they are the
evidence for the gate, and for a security portfolio.

## Caching and your upload speed

Leave Cloudflare's default caching on. Game files that are marked as permanent, such as
Pirate Island's card art, are then sent from Cloudflare instead of your home connection
after the first download. Nexus marks its game list, errors and closed page as never
stored, has browsers check its own pages for changes each time, and allows only the
visitor's browser to keep a game's cover. Do not add
a "cache everything" rule: it could serve one player's game data to another. Leave
"Always Online" off too, so a closed site looks closed.

## If something is wrong

| What you see | Likely cause |
| --- | --- |
| **The table is closed** | Press **Open player site** on the host page |
| `REQUEST_FORBIDDEN` | The HTTP Host Header, public hostname and `NEXUS_PLAYER_ORIGIN` do not match |
| Cloudflare error 1033 | The connector is stopped or cannot reach Cloudflare |
| Cloudflare error 502 | The connector is running, but Nexus is not |
| The connector keeps restarting | See its log. "Token is not valid" means save it again |

The connector needs outbound port 7844 (UDP, or TCP as a fallback) and DNS. Keep debug
logging off, because it can record visitors' requests.

## Change the token or update the connector

Rotate the token in Cloudflare, repeat step 2, then recreate the connector. Rotating
alone leaves existing connections running, unless you select **Also disconnect existing
replicas** ([Cloudflare's procedure](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/)).

```bash
docker compose -f deploy/compose.tunnel.yaml up -d --wait --force-recreate
```

The connector version is pinned to the one that was tested. To update it, read
Cloudflare's [release notes](https://github.com/cloudflare/cloudflared/releases), set
`CLOUDFLARED_IMAGE`, recreate it, and repeat the first two kill switch checks.
