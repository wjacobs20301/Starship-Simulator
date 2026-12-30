#!/usr/bin/env bash
# Update the live site from GitHub (run on the server, as the user the containers run as).
#   deploy/deploy.sh               pull, build, publish
#   deploy/deploy.sh --if-changed  the same, only for a branch with a new commit (for the timer)
#   deploy/deploy.sh --force       the same, without waiting for the checks (an emergency)
#
# Only a commit whose checks have passed on GitHub (.github/workflows/check.yml) is deployed: one
# still being checked waits for the next run, one that failed is never put up, and the site stays
# as it is meanwhile (so too when GitHub can't be asked).
#
# Two sites from two branches:
#   main -> https://starship.wjacobs.space/       the game
#   dev  -> https://starship.wjacobs.space/dev/   the next version, for testing before it goes to
#                                                 main (not listed by search engines)
# The build runs in a Node container: nothing to install on the host.
set -euo pipefail
BASE="${STARSHIP_HOME:-$HOME/starship}"
MODE="${1:-}"
case "$MODE" in
  '' | --if-changed | --force) ;;
  *) echo "Usage: deploy.sh [--if-changed | --force]" >&2; exit 2 ;;
esac
REPO="${STARSHIP_REPO:-wjacobs20301/Starship-Simulator}"
cd "$BASE/app"

# Have this commit's checks passed? checked <branch> <commit>. (GitHub's public API, no login: 60
# questions an hour, and only a new commit asks one. GITHUB_TOKEN, if set, is used: needed if the
# repo is private.)
checked() {
  local auth=() answer
  [[ "$MODE" == "--force" ]] && return 0
  [[ -n "${GITHUB_TOKEN:-}" ]] && auth=(-H "Authorization: Bearer $GITHUB_TOKEN")
  if ! answer="$(curl -fsS --max-time 30 --retry 2 -H 'Accept: application/vnd.github+json' ${auth[@]+"${auth[@]}"} \
    "https://api.github.com/repos/$REPO/actions/workflows/check.yml/runs?head_sha=$2&event=push&status=success&per_page=1")"; then
    echo "Not deploying $1 ${2:0:7}: couldn't ask GitHub whether its checks passed" >&2
    return 1
  fi
  [[ "$answer" =~ \"total_count\":\ *[1-9] ]] && return 0
  echo "Not deploying $1 ${2:0:7}: its checks haven't passed (still running, or failed)" >&2
  return 1
}

# Build a checkout in the Node container: build <dir> [vite base].
build() {
  podman run --rm --pull=newer -v "$1:/app:Z" -w /app docker.io/library/node:22-slim \
    sh -c "npm ci --no-audit --no-fund --loglevel=error && npm run build -- --base=${2:-/}"
}

# Publish a build: hashed assets first, then the page (so a visitor never gets a page whose files
# are missing). The previous builds' code files are kept for a week: a page that loaded just
# before this deploy still finds everything it asks for (players already flying are never
# interrupted: the game is loaded once, in their browser, and a new build only reaches them when
# they reload). publish <dist> <site dir> [rsync excludes...]
publish() {
  local dist="$1" site="$2"
  shift 2
  mkdir -p "$site"
  rsync -a --exclude index.html "$@" "$dist/" "$site/"
  rsync -a --delete --exclude /assets/ "$@" "$dist/" "$site/"
  find "$site/assets" -type f -mtime +7 -delete
}

# --- main: the game ---
git fetch --quiet origin main
MAIN="$(git rev-parse origin/main)"
if [[ "$MODE" != "--if-changed" || "$(git rev-parse HEAD)" != "$MAIN" ]] && checked main "$MAIN"; then
  # (The server's copy is never edited by hand: it always matches GitHub.)
  git reset --hard --quiet "$MAIN"
  build "$BASE/app" /
  # (The dev site lives inside the main one, at /dev/: left alone.)
  publish "$BASE/app/dist" "$BASE/site" --exclude /dev/
  # Pick up any Caddyfile change without dropping connections.
  if podman container exists starship-web; then
    podman exec starship-web caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 ||
      systemctl --user restart starship-web.service
  fi
  echo "Deployed main: $(git log -1 --format='%h %s')"
fi

# --- dev: the next version, at /dev/ (only if there's a dev branch on GitHub) ---
if git fetch --quiet origin dev 2>/dev/null; then
  DEV="$BASE/app-dev"
  TIP="$(git rev-parse origin/dev)"
  # (Its own checkout, sharing the main one's history.)
  [[ -d "$DEV" ]] || git worktree add --quiet --detach "$DEV" "$TIP"
  cd "$DEV"
  if [[ "$MODE" != "--if-changed" || ! -f "$BASE/site/dev/index.html" || "$(git rev-parse HEAD)" != "$TIP" ]] && checked dev "$TIP"; then
    git reset --hard --quiet "$TIP"
    build "$DEV" /dev/
    publish "$DEV/dist" "$BASE/site/dev"
    echo "Deployed dev: $(git log -1 --format='%h %s')"
  fi
fi
