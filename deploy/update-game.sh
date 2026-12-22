#!/usr/bin/env bash
# Update one bind-mounted Nexus game from its git remote, then install its
# dependencies inside the Nexus image so they match the runtime Nexus uses.
#
#   update-game.sh <folder> [--ref <branch|tag|commit>] [--reinstall] [--force]
#
# <folder> is the game's directory name under $NEXUS_HOME/games. Run on the
# Docker host as a user that owns the game clones and can use docker. See
# deploy/README.md.
set -euo pipefail

NEXUS_HOME="${NEXUS_HOME:-/srv/homestack/nexus}"
NEXUS_CONTAINER="${NEXUS_CONTAINER:-tabletop-nexus}"
NEXUS_IMAGE="${NEXUS_IMAGE:-tabletop-nexus:local}"
GAMES_DIR="$NEXUS_HOME/games"

die() { echo "update-game: $*" >&2; exit 1; }
note() { echo "update-game: $*"; }

usage() {
  cat <<'EOF'
Usage: update-game.sh <folder> [--ref <branch|tag|commit>] [--reinstall] [--force]

  <folder>      game directory name under $NEXUS_HOME/games (a git clone)
  --ref REF     check out REF instead of the remote's default branch
                (a branch name means origin/<branch>; use a commit to roll back)
  --reinstall   reinstall dependencies even when the commit is unchanged
  --force       skip the "game must not be running" check; use only when
                Nexus cannot answer and you know this game is not running
EOF
}

name=""
ref=""
reinstall=0
force=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) [[ $# -ge 2 ]] || die "--ref needs a value"; ref="$2"; shift 2 ;;
    --reinstall) reinstall=1; shift ;;
    --force) force=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; die "unknown option: $1" ;;
    *) [[ -z "$name" ]] || die "only one game folder per run"; name="$1"; shift ;;
  esac
done

[[ -n "$name" ]] || { usage >&2; exit 2; }
[[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "invalid folder name: $name"
dir="$GAMES_DIR/$name"
[[ -d "$dir/.git" ]] || die "$dir is not a git clone (clone it there first; see deploy/README.md)"
docker image inspect "$NEXUS_IMAGE" >/dev/null 2>&1 \
  || die "image $NEXUS_IMAGE not found; build it with: docker compose -f deploy/compose.yaml build"

# --- 1. Resolve the target commit -------------------------------------------
git -C "$dir" fetch --prune --tags --quiet origin
if [[ -z "$ref" ]]; then
  ref="$(git -C "$dir" symbolic-ref --quiet --short refs/remotes/origin/HEAD)" \
    || die "origin's default branch is unknown; run 'git -C $dir remote set-head origin --auto' or pass --ref"
fi
# Prefer the remote branch: a local branch of the same name is a stale clone-time copy.
target="$(git -C "$dir" rev-parse --verify --quiet "origin/$ref^{commit}" \
  || git -C "$dir" rev-parse --verify --quiet "$ref^{commit}")" \
  || die "cannot resolve ref: $ref"
current="$(git -C "$dir" rev-parse HEAD)"
# The commit whose dependencies were last installed successfully. Kept outside
# the clone so the game's working tree stays clean.
state_file="$NEXUS_HOME/.update-game/$name"
installed="$(cat "$state_file" 2>/dev/null || true)"

# --- 2. Validate the target manifest with Nexus's own parser ----------------
# A broken boardgame.json fails the whole library, so check before checkout.
manifest_id() {
  docker run --rm -i --network none "$NEXUS_IMAGE" node --input-type=module -e '
    import { parseManifest } from "/app/src/registry.js";
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    try {
      const manifest = JSON.parse(raw);
      parseManifest(manifest);
      console.log(manifest.id);
    } catch (error) {
      console.error(`  ${error.message}`);
      process.exit(1);
    }
  '
}
target_manifest="$(git -C "$dir" show "$target:boardgame.json" 2>/dev/null)" \
  || die "no boardgame.json at $(git -C "$dir" rev-parse --short "$target")"
game_id="$(manifest_id <<<"$target_manifest")" \
  || die "boardgame.json at $(git -C "$dir" rev-parse --short "$target") is not a valid schema-3 manifest"
current_id="$(git -C "$dir" show HEAD:boardgame.json 2>/dev/null | manifest_id 2>/dev/null || true)"

# --- 3. Refuse while this game is running -----------------------------------
# Updating files under a running game mixes old and new code mid-session.
check_not_running() {
  [[ "$(docker inspect -f '{{.State.Running}}' "$NEXUS_CONTAINER" 2>/dev/null || true)" == "true" ]] \
    || return 0  # Nexus is down, so no game can be running.
  local active
  active="$(docker exec "$NEXUS_CONTAINER" node -e '
    // The split profile answers only to its configured admin hostname, which
    // fetch() cannot set.
    const port = process.env.PORT || 3000;
    const admin = process.env.NEXUS_ADMIN_ORIGIN;
    const fail = (message) => { console.error(message); process.exit(1); };
    require("http").get({ host: "127.0.0.1", port, path: "/api/games", timeout: 10000,
      headers: { host: admin ? new URL(admin).host : `127.0.0.1:${port}` } }, (r) => {
      let text = "";
      r.on("data", (chunk) => { text += chunk; });
      r.on("end", () => {
        if (r.statusCode !== 200) return fail(`HTTP ${r.statusCode}`);
        const b = JSON.parse(text);
        console.log(b.busy ? "<busy>" : (b.runtime?.gameId ?? "<none>"));
      });
    }).on("timeout", () => fail("timed out")).on("error", (e) => fail(e.message));
  ')" || die "could not read Nexus state; refusing to update (fix Nexus, or use --force if this game is certainly not running)"
  [[ "$active" != "<busy>" ]] || die "Nexus is starting or stopping a game; try again in a moment"
  if [[ "$active" == "$game_id" || ( -n "$current_id" && "$active" == "$current_id" ) ]]; then
    die "$active is the active game; stop it in the portal first"
  fi
}
if [[ $force -eq 1 ]]; then
  note "--force: skipping the running-game check"
else
  check_not_running
fi

# Preserve the successful marker on a no-op, but invalidate it before checkout
# or dependency installation can change any files. A failed install must always be retryable.
short="$(git -C "$dir" rev-parse --short "$target")"
if [[ "$target" == "$current" && $reinstall -eq 0 && "$installed" == "$target" ]]; then
  note "$name is already at $short; nothing to do (use --reinstall to reinstall dependencies)"
  exit 0
fi
rm -f "$state_file"

# --- 4. Check out the target ------------------------------------------------
if [[ "$target" != "$current" ]]; then
  if [[ -n "$(git -C "$dir" status --porcelain --untracked-files=no)" ]]; then
    note "discarding local edits in $dir (the server copy is deploy-only)"
  fi
  note "$name: $(git -C "$dir" rev-parse --short "$current") -> $short"
  git -C "$dir" --no-pager log --oneline --no-decorate "$current..$target" 2>/dev/null | sed 's/^/    /' || true
  git -C "$dir" checkout --quiet --detach --force "$target"
fi

# --- 5. Install dependencies inside the Nexus image -------------------------
# Same Linux + Node as the runtime, so native modules match. Games with a
# "build" script get full deps, build, then dev deps are pruned.
if [[ -f "$dir/package.json" ]]; then
  note "installing dependencies"
  docker run --rm \
    --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e npm_config_cache=/tmp/.npm -e npm_config_update_notifier=false \
    -v "$dir:/work" -w /work \
    "$NEXUS_IMAGE" node /app/deploy/install-game.mjs
else
  note "no package.json; nothing to install"
fi
mkdir -p "$(dirname "$state_file")"
state_temp="$(mktemp "$state_file.XXXXXX")"
trap 'rm -f "$state_temp"' EXIT
echo "$target" > "$state_temp"
mv -f "$state_temp" "$state_file"
trap - EXIT

# --- 6. Final checks --------------------------------------------------------
config="$NEXUS_HOME/config/nexus.config.json"
if [[ ! -f "$config" ]] || ! grep -q "\"/games/$name\"" "$config"; then
  note "warning: $config does not list this game; add { \"path\": \"/games/$name\" } to its games array"
fi
note "$game_id is at $short ($(git -C "$dir" log -1 --format=%s)). Start it from the portal."
