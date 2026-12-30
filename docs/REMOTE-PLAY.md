# Remote Play & Security Architecture

**Status:** Implemented; supported on an installation once it has passed the gate in section 15  
**Scope:** Friends-only remote play over the public internet  
**Primary threat model:** Opportunistic bots, scanners, malformed clients, scripted abuse, and ordinary dependency vulnerabilities  

This document records the remote-play architecture, the reasoning behind its trust boundaries, and the gate an installation must pass before its remote play is called supported. `AGENTS.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `GAME-CONTRACT.md`, and merged PR state remain authoritative for current behavior. [`deploy/TUNNEL.md`](../deploy/TUNNEL.md) holds the operating procedures.

Implemented: the isolated game runner, separate player and admin listeners, the protected player socket, proxy hardening, player limits, the audit log, traffic measurements, the tunnel connector, and the player-site switch. Section 14 lists what the software still lacks.

**Owner's decisions, 24 December 2026.** They take precedence over anything older in this document:

- **No login of any kind for players:** no e-mail code, account, app or VPN. Friends get
  a link in a chat, or scan the QR code, and play.
- **Anyone may open a table** in the game that is running.
- **Only the host page starts, stops or changes the game**, and opens or closes the
  player site. The player site has no request that can do any of these.

Tailscale may run on the VM or on the firewall in front of it. Section 2.4 describes both
and what the second one leaves open.

## 1. Product goal

The target experience is deliberately low-friction:

1. The host reaches Nexus administration privately through Tailscale.
2. The host shares one stable HTTPS Nexus URL or QR code.
3. Friends open it in an ordinary browser with no VPN, account, OTP, or special client.
4. The host starts a game from the private admin surface.
5. Nexus launches the game on a private port and exposes it through the player proxy.
6. Players choose the running game; the game owns its own room/lobby semantics.
7. Nexus provides traffic measurements, abuse limits, and a fast public-ingress kill switch.

The initial service is for trusted friends, not hostile multi-tenant hosting.

## 2. Confirmed decisions

### 2.1 Threat target

Design for hostile public HTTP/WebSocket traffic, including:

- scanners and bots;
- invalid route enumeration;
- malformed/oversized HTTP requests;
- path traversal and header/Host spoofing;
- abusive request/connection rates;
- malformed WebSocket upgrades and message floods;
- long-lived/slow connection exhaustion;
- normal vulnerabilities in trusted game/runtime dependencies.

Installed games are trusted code selected by the host. They are not treated as malicious tenants in the initial design. That trust does **not** mean a game process compromised through a dependency exploit may reach Nexus control-plane authority; the runtime and deployment boundaries below remain required. Cloud-hosted profiles have one further credential boundary, described in Appendix A.

### 2.2 VM and process isolation

A dedicated Linux VM is the primary physical-host blast-radius boundary. Give the VM explicit CPU/RAM limits.

Inside the VM, games execute in a separate runner container with its own UID and no network, driven by Nexus over Unix sockets (`deploy/compose.isolated.yaml`; design in [`ARCHITECTURE.md`](ARCHITECTURE.md#isolated-game-runner)). Required properties:

- `cloudflared`, Nexus, and the game runtime execute under separated unprivileged security identities;
- the game launch/supervision mechanism applies that separation even though Nexus initiates lifecycle actions;
- game processes cannot open the trusted Nexus player-ingress socket;
- game processes cannot connect to the Nexus admin listener/control plane from the local host;
- games do not inherit/read `cloudflared` credentials;
- per-game/process CPU, memory, task/process, and file-descriptor limits exist;
- graceful and forced stop exist, and a crashed game waits for the host instead of being restarted automatically, so it cannot loop.

A direct child that retains Nexus's effective OS identity is not sufficient for supported remote play, because local filesystem/socket identity is part of the security boundary: code executing in the game-runtime context must not be able to use Nexus's local privileges.

VM-only limits protect the physical host but do not prevent one runaway or compromised game from starving or controlling Nexus inside the VM, hence both resource limits and control-plane isolation are required.

### 2.3 Zero-friction players

Ordinary players are **not authenticated** by Nexus or Cloudflare Access in the initial design.

The public URL is intentionally easy to share and anyone who learns it can reach the public player portal. Rate limits and a player site that starts closed are compensating abuse controls, not identity.

If a game needs private rooms, join codes, host admission, or random room IDs, that remains the game's responsibility.

### 2.4 Private administration

Tailscale is the initial admin identity/network boundary. Configure explicit Tailscale grants/ACLs for the intended administrator identity/device(s); do not rely on broad default tailnet reachability.

**When Tailscale runs on the firewall** and routes to the VM, publish the host page on the
VM's own address, over plain http, for example `NEXUS_ADMIN_BIND_IP=192.168.1.20` and
`NEXUS_ADMIN_ORIGIN=http://192.168.1.20:8400`. What that means:

- There is no login on the host page. Every device the firewall lets reach that address
  can operate Nexus, so the firewall and Tailscale rules are the boundary.
- **The tunnel container can reach the host page's port.** With the default loopback
  address it could not. Nexus refuses requests carrying Cloudflare's headers
  (`CF-Connecting-IP`, `CF-Ray`), so a tunnel pointed there by mistake shows nothing.
  That is a safety net, not a wall. Someone who took over the connector could leave those
  headers out, and whoever controls the Cloudflare account can also route raw network
  connections through the tunnel, which may not carry them. Section 2.10 describes the
  egress rule that closes this.
- Games still cannot reach it, because the isolated runner has no network.

The public Cloudflare route must never expose process-control or admin endpoints.

Because public traffic intentionally reaches game runtimes on the same VM, Tailscale alone is not the whole local boundary: the game-runtime execution context must also be unable to connect to the Nexus admin listener. Browser CSRF/Host/frame protections do not authenticate a raw local process and cannot substitute for that host-local isolation.

No separate Nexus admin login is required initially, but the admin HTTP surface still requires browser-layer defenses:

- strict expected-Host validation;
- HTTPS over the private/Tailscale browser path where practical;
- CSRF protection on every state-changing action;
- no admin browser state: Nexus sets no cookies, and any added later needs SameSite handling;
- frame denial (`frame-ancestors 'none'` or equivalent);
- generic error responses;
- structured admin-action audit events.

Add application-layer admin authentication if the admin population/tailnet grows or the threat model changes.

### 2.5 Public URL and shared origin

Use the existing path model:

```text
https://play.example.com/
https://play.example.com/games/<game-id>/
```

This preserves `BASE_PATH` and R2's `/games/<id>/` design.

Games share one browser origin and are therefore mutually trusted at the browser-origin level. Games should:

- namespace browser storage;
- avoid origin-wide cookies;
- scope cookies to `BASE_PATH` where practical;
- avoid service workers unless necessary;
- never allow a service worker to control the Nexus portal or sibling game paths.

Nexus-owned portal/admin pages should use a strong Nexus-owned CSP and security headers. Nexus should not impose one restrictive CSP on all proxied games because their legitimate needs differ. Per-game subdomains remain a future hardening option.

### 2.6 Invitation and rooms

The initial invitation is the stable Nexus URL, not a secret or per-game bearer URL:

```text
https://play.example.com/
```

The portal shows a QR code for the running game; tapping it copies the link. On https it also has **Share the link**, which opens the phone's own share menu. Browsers do not offer that on a plain-http host page.

In practice the host shares a game's table link in a chat. A friend who taps it too early, or after the game was stopped, gets a page that looks again every 10 seconds at the same address, so the game opens by itself.

The host starts games privately. Players may also use the public portal to enter a running game. Games create/manage rooms themselves, and anyone may open one.

### 2.7 Idle shutdown

Games are manually started through the private admin plane and may be automatically stopped after configurable inactivity. This is not implemented.

Idle shutdown is lifecycle convenience, **not a security boundary**: an idle game exposes the same surface as a game in use, for longer. The same holds for closing the player site automatically. Rejected/probing traffic must not reset the timer. Nexus may count valid proxied traffic/established streams according to a game-agnostic policy, but it must not inspect game semantics to decide whether a user is “really playing.” Locked phones drop their connections, so a short timer would end tables that are still in play.

### 2.8 Logging

Baseline logging is two append-only JSON Lines files, one for host actions and one for refused traffic, plus traffic measurements, one line per minute with visitors and one per hour otherwise ([`ARCHITECTURE.md`](ARCHITECTURE.md#audit-log)). An optional Loki/Grafana profile may add dashboards, retention, alerts, and GRC-style evidence, but must remain optional observability infrastructure, not a gameplay dependency.

### 2.9 Credential handling

Remote play uses a remotely managed Cloudflare Tunnel with its per-tunnel token in a host-private file mounted only into `cloudflared` (`--token-file`). Consequences and requirements:

- `cloudflared` runs as a distinct service identity;
- Nexus/games cannot read its runtime credential;
- games do not inherit its environment;
- secrets never enter Git or application logs;
- account-wide Cloudflare API credentials and `cert.pem` stay off the game VM;
- rotation/revocation must be documented (`deploy/TUNNEL.md`);
- public ingress must be disable-able from Cloudflare externally even if the VM is unavailable/untrusted.

Remote management is what makes the external kill switch possible. Its cost is that the Cloudflare account becomes part of the trust boundary: whoever controls it can point the connector at anything the connector can reach. The account therefore requires MFA, and the connector's own reach should be limited as described below.

### 2.10 Egress

**Games** have no network interface except loopback, because no current game needs one. That removes the LAN, tailnet, metadata and admin-listener paths together instead of filtering each. The positive control is that players can still play through Nexus. A future game that needs the internet requires a deliberate, filtered network that denies the LAN, the tailnet, the Nexus admin listener and, on a cloud profile, the surfaces in Appendix A.

**The tunnel connector** needs only DNS and Cloudflare's tunnel endpoints (port 7844). It runs on an ordinary container bridge, so without further control it can reach the LAN and an admin listener published on the VM's address. Restrict it to those destinations with a firewall rule on the VM. The Compose files do not provide this rule.

**The VM** otherwise keeps ordinary public-internet egress for updates. A complex destination-by-destination default-deny policy is not required, but the VM should not have unnecessary access to sensitive home-LAN administration surfaces, desktop file shares or unrelated Tailscale peers.

## 3. Target topology

```text
HOST / ADMIN DEVICE
        |
    Tailscale
   explicit grant
        |
        v
+------------------------+
| Nexus admin interface  |
| start/stop/status      |
| open/close player site |
+-----------+------------+
            |
            v
+--------------------------------------------------+
|             Dedicated Linux VM                   |
|                                                  |
| Nexus supervisor -> isolated game runtime        |
|                                                  |
| cloudflared -> Nexus player Unix socket          |
+----------------------+---------------------------+
                       |
               outbound tunnel
                       |
                 Cloudflare edge
                       |
                   HTTPS/WSS
                       |
            https://play.example.com/
                       |
                friends' browsers
```

Existing public website hosting can remain separate:

```text
example.com / www.example.com -> GitHub Pages
play.example.com              -> Cloudflare Tunnel -> Nexus VM
```

## 4. Cloudflare-to-Nexus trust boundary

### 4.1 Supported Linux default: Unix socket

For supported Linux remote play, prefer a permission-controlled Unix socket:

```text
cloudflared
    |
/run/nexus-player/player.sock
    |
Nexus player listener
```

Required properties:

- no player TCP listener exposed to LAN/internet;
- restrictive socket-directory ownership and permissions;
- game processes cannot open the socket, including after code execution inside the game runtime;
- only trusted ingress services may use it. `cloudflared` is currently the only one.

The game-runtime identity/sandbox must make the socket denial real. If Nexus directly launches a child under the same effective OS identity that owns/opens the socket, ordinary Unix permissions cannot distinguish that child from Nexus and the boundary is not satisfied.

The restricted channel is also what allows Nexus to trust the client address it is given (section 6.3).

### 4.2 Additional local ingress

A second ingress may be added for playing at home without internet: a local HTTPS front that answers the same public hostname and forwards to the same player socket. It joins the trust boundary, so it must:

- overwrite `CF-Connecting-IP` with the client address it observes, and never forward a client-supplied value;
- accept only the configured public hostname;
- reach the player socket only, never the admin listener;
- hold no Cloudflare credential.

If it forwarded a client-supplied value, any local client could forge its address and evade the limits. If it supplied none, all local players would share one allowance. **Close player site** closes this ingress too; stopping the tunnel or disabling it in Cloudflare does not.

## 5. Public/player boundary

Expose only intended player functionality:

```text
/                       player portal and its allowlisted static files
/healthz                health only
/api/games              safe public game/lifecycle metadata
/covers/<registered-id> the picture on a game's box
/games/<registered-id>/* reverse proxy to running game, except reserved management paths
```

While the player site is closed, only `/healthz` answers normally. Everything else gets a 503 that reveals no library or game state.

The safe public game API may continue to describe configured/registered games, but the public surface must not expose start/stop/process controls. Player UI must clearly distinguish unavailable games from player-routable ones, and a game route becomes enterable only after Nexus readiness says the runtime may receive players.

Never expose through the public route:

```text
/admin/*
/api/admin/*
/games/<id>/__nexus
/games/<id>/__nexus/*
ASCII case aliases such as /games/<id>/__NEXUS/*
runtime command/args
filesystem paths/config
sensitive logs
arbitrary process control
```

`/__nexus` is the canonical private runtime-management namespace after the game `BASE_PATH` is removed. The player proxy must never forward a request whose canonical post-prefix **first path segment** equals ASCII `__nexus` case-insensitively. That whole-segment reservation covers `/__nexus`, `/__NEXUS`, `/__Nexus`, and encoded forms that canonicalize to those aliases, whether the target stops at the segment or continues beneath it. This keeps `GET /__nexus/status` and any future management surface private independently of the backend game's route-case behavior.

The reservation is not a prefix wildcard over arbitrary longer names: a distinct first segment such as `__nexusx` or `__nexus-status` remains an ordinary game-owned name unless another rule rejects it.

## 6. R2 proxy hardening requirements

[`ARCHITECTURE.md`](ARCHITECTURE.md) describes the implementation. These are the requirements that changes to it must preserve.

### 6.1 Route and path validation

- `<game-id>` must resolve to an actual registered game.
- Never derive arbitrary backend destinations from untrusted path text.
- Canonicalize/validate URL paths before proxying and use one well-defined path interpretation for routing/security decisions.
- Reject escaped/ambiguous traversal such as `..`, encoded `..`, and other forms that could escape `/games/<id>/`.
- After canonicalization and removal of `/games/<id>`, compare the first path segment to ASCII `__nexus` case-insensitively and reject the target when it matches; backend framework/router case sensitivity is not part of this security boundary.
- Encoded namespace characters/separators, encoded mixed-case aliases, dot-segment forms, duplicate-separator forms, or other ambiguous encodings that could resolve into any ASCII case alias of the reserved segment must fail closed rather than reaching the game.
- Regression tests must cover lowercase, mixed-case and encoded variants of `/games/<id>/__nexus/status`. As controls, they must show that ordinary game routes and near-names such as `/games/<id>/__nexusx/status` still proxy, and that Nexus's own private readiness poll still works.

### 6.2 Host validation

- player listener accepts only the configured public hostname(s);
- admin listener accepts only its configured private hostname(s);
- Host values do not control backend selection or untrusted redirect generation.

Admin Host validation is required even on Tailscale to reduce malicious-browser/DNS-rebinding-style exposure.

### 6.3 Forwarded headers and client attribution

Strip/replace untrusted copies of proxy/internal headers before forwarding to games.

Potentially sensitive headers include:

```text
Forwarded
X-Forwarded-For
X-Forwarded-Host
X-Forwarded-Proto
X-Real-IP
True-Client-IP
CF-*
```

Use one canonical client-attribution source for rate/security telemetry.

`CF-Connecting-IP` may be treated as trusted client attribution only because every service allowed to open the player socket overwrites it: Cloudflare does so for the tunnel, and section 4.2 requires it of any local ingress. If another local process can reach the listener, that trust no longer follows.

Do not blindly parse arbitrary `X-Forwarded-For` chains as enforcement identity.

### 6.4 HTTP limits and framing

Define/calibrate limits for:

- header size;
- request body size;
- header/request/idle timeouts;
- concurrent connections;
- per-source request rates. There are no separate per-route limits.

A source address is not a person. Friends behind one home router share one address, and mobile carriers may also share addresses between customers, so per-source limits must leave room for a whole table. Current values are in [`ARCHITECTURE.md`](ARCHITECTURE.md#player-limits).

Use the standard hardened HTTP stack rather than a custom parser. Regression tests must cover malformed/ambiguous framing, including conflicting `Content-Length` / `Transfer-Encoding` and malformed chunked requests.

### 6.5 WebSockets

- proxy upgrades only for registered game routes;
- validate browser `Origin` against the public origin;
- cap connections and message/frame sizes;
- implement backpressure;
- support/test heartbeat and reconnect behavior. Nexus closes a connection that has been silent for 150 seconds, Cloudflare terminates live connections during its own releases and phones drop them when locked, so reconnecting to the same seat is a normal event, not an error path.

`Origin` validation prevents browser CSWSH-style attacks; it is **not authentication** and scripted clients can forge it.

WebSocket compression should default to disabled through Nexus unless a selected implementation/game demonstrates a need and bounded behavior.

### 6.6 SSE/streaming

Verify long-lived streams, cleanup on disconnect, reconnect behavior, and connection limits.

### 6.7 Safe failure responses

- Nexus-down while tunnel remains up -> generic unavailable/502-style response, no socket/stack detail.
- game-down while Nexus remains up -> controlled game-unavailable response, no backend details.

## 7. Traffic visibility

Nexus monitors transport activity, not authoritative in-game player membership. It may observe registered route activity, connections and streams, but it must not learn room/game rules.

Refused traffic is counted per kind with its source addresses, and traffic measurements record answer times, failures, live connections and slow or unknown paths. The host can read both after or during an evening.

Expected-player settings, client-presence cookies and graded anomaly levels were considered and dropped. They would require input for every gathering, and phones that lock and reconnect would raise false alarms. The limits in section 6 act without them, and the host can always close the player site.

## 8. Edge abuse protection

Cloudflare is the public traffic shield, not the player identity provider in this mode.

Cloudflare's DDoS protection and default cache policy apply. Dynamic Nexus/API routes must not be accidentally cached, so no "cache everything" rule may be added.

Two edge controls stay off by default:

- **Rate limiting.** Cloudflare's free plan offers one rule, counted per IP address over 10 seconds. Nexus already limits per source with values chosen for a whole table. Reserve the edge rule for an actual attack and set it above what Nexus permits, so it never blocks traffic Nexus would accept.
- **Bot Fight Mode.** It may challenge legitimate clients and supports no exceptions.

Any edge rule must be tested against legitimate mobile browsers, WebSocket upgrades, reconnects, and normal game traffic.

## 9. VM/network and game binding

High-level desired network state:

```text
Public inbound to VM:                              none
Cloudflare:                                        outbound tunnel
Tailscale (on the VM or on the firewall):          explicit admin-only access
Nexus -> game ports:                               local/private
Game ports -> LAN/internet:                        unreachable
Game runtime -> any network:                       none (loopback only)
Game runtime -> Nexus player socket:               denied
Game runtime -> Nexus admin listener:              denied
Connector -> anything but Cloudflare and DNS:      denied (VM firewall rule, section 2.10)
VM -> sensitive LAN/Tailscale:                     denied unless required
VM -> ordinary public internet:                    allowed
```

Verify IPv4 **and IPv6**.

Games receive `HOST`, `PORT`, and `BASE_PATH` and must honor the assigned private bind host. A game that cannot bind privately must be rejected for supported remote play or wrapped by deployment-level enforcement before use.

The local-isolation checks must be executed from the same security identity/sandbox used by the real game runtime.

Positive controls should prove that Nexus can still reach the assigned game listener, `cloudflared` can still open the player socket, and the intended administrator can still reach the admin listener over the private path.

## 10. Browser/HTTPS security

Remote play must verify secure-context behavior on representative mobile browsers, including motion/orientation permissions and user-gesture requirements for games that use them.

Also verify WSS, reconnect behavior, background/resume behavior where relevant, and QR navigation.

Nexus-owned portal/admin pages should set a strong baseline appropriate to their own content, including as applicable:

- `X-Content-Type-Options: nosniff`;
- restrictive Nexus-owned CSP;
- frame denial for admin;
- sensible Referrer-Policy;
- narrow Permissions-Policy;
- non-cacheable handling for dynamic/admin/API responses;
- HSTS once the HTTPS public hostname is stable and ready for that commitment.

The split listeners set the first four and send API responses and closed pages with `no-store`; static portal files use `no-cache`. `Permissions-Policy` and HSTS are not set.

Do not impose one restrictive game CSP centrally. Service workers, if used by a game, must remain scoped beneath its own `BASE_PATH`.

Public errors must not expose filesystem paths, socket names, child command lines, or stack traces.

## 11. Logging and GRC artifacts

Baseline structured events cover:

- Nexus start and stop;
- each host request to start or stop a game, with its outcome;
- each game status change, with a failure reason that distinguishes a failed start, an unexpected exit and an unconfirmed cleanup;
- player site opened/closed;
- refused hostnames, cross-site requests, invalid routes and WebSocket upgrades, and attempts to enter the reserved runtime-management namespace through player routing in any case or encoding;
- size/rate/connection-limit events;
- refused requests to the host page.

Whether a stop had to be forced is not recorded.

Do not log tunnel tokens, cookies unnecessarily, full sensitive headers, or game payloads. Refused-traffic records contain visitors' addresses; treat copies as personal data.

Proposed companion artifacts:

```text
THREAT-MODEL.md
DEPLOYMENT-HARDENING.md
LOGGING-MONITORING.md
INCIDENT-RESPONSE.md
```

`LOGGING-MONITORING.md` may define an optional Loki -> Grafana profile for dashboards/alerts/evidence.

## 12. Operations and kill switches

Document reasonable patch/update handling for the Linux VM, Node/Nexus, Tailscale, `cloudflared`, and installed games. Keep VM time synchronized and back up configuration/persistent game state required to rebuild.

Use MFA and sound account hygiene on infrastructure control accounts (Cloudflare, Tailscale, registrar/DNS provider, GitHub) where available.

### 12.1 Local kill switch

A host-level action such as stopping/disabling `cloudflared` must sever public ingress without stopping Tailscale administration.

Implemented as `docker stop tabletop-nexus-tunnel`. The host page also has a **Close player site** switch inside Nexus, usable from any admin device. It is a convenience, not a substitute: it relies on Nexus itself still being trustworthy. The player site starts closed after every Nexus start.

### 12.2 External kill switch

A separate trusted device must be able to disable the public Cloudflare tunnel/route from Cloudflare's control plane even if Nexus/VM/Tailscale access is unavailable or the VM is suspected compromised.

Suggested incident sequence:

1. disable public ingress;
2. retain private admin access only if the VM remains trusted;
3. stop affected games;
4. inspect logs;
5. rotate credentials if indicated;
6. restore ingress only after the issue is understood/mitigated.

## 13. Accepted risks / deliberately deferred complexity

Accepted for the initial friends-only mode:

- trusted installed games rather than hostile tenants, while still containing ordinary game/runtime compromise away from Nexus control-plane authority;
- no mandatory player identity;
- anyone with the stable URL can reach the public portal and join or occupy an open table, which blocks a game that has only one;
- Cloudflare terminates TLS and can read all player traffic;
- the Cloudflare account is part of the trust boundary (section 2.9);
- a distributed flood can exhaust shared limits; the response is to close the player site;
- game-specific room privacy is game-owned;
- one shared browser origin;
- no enterprise SIEM/IDS;
- no second Nexus admin MFA/login;
- no secret/session invite URLs.

Do not make these mandatory without a changed threat model:

- Kubernetes;
- per-game containers;
- separate `cloudflared` VM;
- service mesh;
- enterprise secrets manager;
- mandatory Loki/Grafana;
- player accounts/OTP;
- expected-player settings, presence cookies or graded anomaly levels;
- complex destination-by-destination internet-egress allowlists;
- per-game subdomains.

## 14. Remaining work

The original implementation sequence (process supervision, proxy hardening, local security boundary, public ingress) has been carried out apart from the items below. It remains available in this file's Git history.

This list covers the software. What a particular installation still has to do is section 15, and belongs in that installation's own records.

1. Supply a tested firewall rule for the connector's egress with the deployment files (section 2.10). Until then each installation writes its own.
2. Optional: supply the local ingress for playing at home without internet (section 4.2).
3. Optional: idle shutdown and automatic closing of the player site (section 2.7).
4. Optional: `Permissions-Policy` and HSTS on Nexus-owned pages (section 10).

## 15. Remote-play support gate

Remote play is supported on an installation once every item below has been verified **on that installation**. Automated tests must also pass in the installed image; they cover framing, traversal, encoded path variants, WebSocket and stream behavior in more depth than a manual check can. Record dates and results with the installation's own records, not in this public repository. After a change, repeat the items it could affect.

- [ ] **Player ingress carries no control.** With the player site open, lifecycle and open/close requests sent to the public hostname are refused, and `/admin` is not found.
- [ ] **No other public exposure.** No router port is forwarded, and a scan from outside finds no admin or game port over IPv4 or IPv6.
- [ ] **Game runtime is isolated.** From the actual game-runtime identity, there is no network beyond loopback, and opening the player socket or connecting to the admin listener fails, while Nexus can still reach the game.
- [ ] **Player socket is restricted.** Ownership, mode and mounts admit only trusted ingress services, and a client-supplied `CF-Connecting-IP` is overwritten on every ingress path.
- [ ] **Admin is private.** The admin listener opens from the administrator's devices over the intended path, and not from another LAN device or from outside.
- [ ] **Admin rejects foreign requests.** Wrong Host, cross-origin state-changing requests, and requests carrying Cloudflare's headers are refused, and the page cannot be framed.
- [ ] **Management namespace is private.** `/games/<id>/__nexus/status`, its case aliases and its encoded variants are refused on the public hostname, while ordinary game routes still work.
- [ ] **Limits hold without harming players.** Limits are active, and a full table behind one address plays without being throttled or disconnected by them.
- [ ] **Credentials are contained.** Only `cloudflared` can read the tunnel token, logs contain no secrets, and the Cloudflare and Tailscale accounts use MFA.
- [ ] **Kill switches work.** Closing the player site, stopping `cloudflared` and disabling the route in Cloudflare each end a live session, tested from separate control paths, and the player site is closed after a Nexus restart.

Each game additionally needs a check on real phones before friends rely on it: it reconnects to the same seat after a short loss of connection, it opens from the chat applications in use, and any secure-context features it needs, such as motion sensors, work over the public HTTPS address.

## 16. Future decision triggers

Revisit this architecture if any of these become true:

- arbitrary third-party games are installable;
- Nexus becomes broadly/publicly advertised;
- users gain persistent accounts or sensitive data;
- multiple unrelated groups share one Nexus;
- paid hosting is offered;
- game repositories cannot be treated as trusted;
- public abuse makes zero-auth access impractical.

For the last case, the first response is a random code inside the shared link. Friends still only tap the link, so it adds no login, account or typed code.

## Appendix A. Cloud-hosted profiles

A home-hosted VM has no provider identity. A cloud VM may: provider metadata, workload/service-identity endpoints, credential agents, or bootstrap/user-data services can hand usable credentials to any process that can reach them. A distinct Unix identity alone does not prevent this.

On a supported cloud profile, the game-runtime context must not be able to obtain usable provider/host credentials or sensitive control data from any of these surfaces. The isolated runner satisfies this for games by giving them no network. A profile that gives games a network must close the path separately, for example by attaching no service identity, restricting metadata delivery, or isolating those endpoints from the game context.

Before calling a cloud profile supported, document its attached identity (including `none`) and verify the property from the actual game-runtime identity. [`DEPLOYMENT-MODEL.md`](DEPLOYMENT-MODEL.md#cloud-local-credential-isolation-for-supported-cloud-profiles) holds the full requirement, including the endpoint forms to cover.
