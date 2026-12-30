# Hosting: starship.wjacobs.space

The game is a static site: the physics, the menus and everything else run in each player's
browser. The server only hands out files:

- **starship-web**: Caddy serving the built site (`~/starship/site`) and the map tiles
  (`~/starship/tiles`, ~10 GB, not in git).
- **starship-tunnel**: `cloudflared`, connecting out to Cloudflare. No router ports are opened and
  the home IP isn't exposed; Cloudflare does HTTPS and caches the files at its edge.

Both are rootless Podman containers run by systemd (Quadlets), started at boot.

```
~/starship/app          this repo (a clone of GitHub)
~/starship/site         the built site (deploy.sh fills it)
~/starship/tiles/terrain       map tiles, copied from the dev machine
~/starship/tiles/globe/tiles   globe tiles, copied from the dev machine
~/starship/tunnel.env   TUNNEL_TOKEN=... (secret, not in git)
```

## One-time setup

### 1. SSH into the server (from the dev machine)

On the server: `sudo systemctl enable --now sshd`, and note its address (`ip -4 addr`).
From the Mac: `ssh-copy-id USER@SERVER`.

### 2. A read-only deploy key for the private repo

On the server:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/starship_deploy -N "" -C "starship-deploy"
printf 'Host github-starship\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/starship_deploy\n  IdentitiesOnly yes\n' >> ~/.ssh/config
```

Add `~/.ssh/starship_deploy.pub` to the repo as a **read-only** deploy key (GitHub → repo →
Settings → Deploy keys), or from the Mac: `gh repo deploy-key add starship_deploy.pub --title server`.

```bash
git clone git@github-starship:wjacobs20301/Starship-Simulator.git ~/starship/app
```

### 3. Copy the map tiles (from the Mac, ~10 GB, ~770k files)

```bash
cd "Starship Sim/public"
tar --exclude .DS_Store -cf - terrain globe/tiles | ssh USER@SERVER 'mkdir -p ~/starship/tiles && tar -C ~/starship/tiles -xf -'
```

After rebuilding tiles later, send only what changed:

```bash
rsync -a --delete --exclude .DS_Store public/terrain USER@SERVER:~/starship/tiles/
rsync -a --delete --exclude .DS_Store public/globe/tiles USER@SERVER:~/starship/tiles/globe/
```

The 2026 survey of Starbase (`public/terrain/noaa2026`, `npm run terrain:noaa`, ~75 MB) is laid
over the terrain's own tiles: nothing of theirs is changed, and a build of the game from before it
ignores the folder. Send its tiles first and its index last, so that nobody is ever told of a
tile the server hasn't got yet (the server lets a "not found" be kept for a month like any tile):

```bash
rsync -a --exclude .DS_Store --exclude index.json public/terrain/noaa2026 USER@SERVER:~/starship/tiles/terrain/
rsync -a --delete --exclude .DS_Store public/terrain/noaa2026 USER@SERVER:~/starship/tiles/terrain/
```

After a rebuild that changes its picture, bump `VERSION` in `scripts/terrain/build-noaa.ts` (the
tiles go in a new folder: none of the old ones, kept by browsers for a month, is shown among
the new).

### 4. The Cloudflare tunnel

Cloudflare dashboard → Zero Trust → Networks → Tunnels → **Create a tunnel** → Cloudflared → name it
`starship`. Copy the token (the long string after `--token` in the install command) into
`~/starship/tunnel.env` on the server:

```
TUNNEL_TOKEN=eyJh...
```

Then the tunnel's **Public hostname**: subdomain `starship`, domain `wjacobs.space`, service
**HTTP** → `starship-web:80`.

### 5. Start it

```bash
~/starship/app/deploy/setup.sh
```

It installs the container units, keeps them running without a login (`loginctl enable-linger`),
builds the site and starts both containers. Check `http://localhost:8080` on the server, then
https://starship.wjacobs.space.

### 6. Cloudflare caching (important: saves the home upload)

Caching → Cache Rules → **Create rule**:
- When: hostname equals `starship.wjacobs.space` **and** URI path starts with `/terrain/`, `/globe/`,
  `/models/` or `/assets/`
- Then: **Eligible for cache**; Edge TTL: **use cache-control header if present**.

(Without it, Cloudflare doesn't cache the `.bin` elevation tiles, and every player's terrain comes
from the home connection.)

### 7. Keep the machine awake

Turn off automatic sleep / suspend (System Settings → Power Management, and in Game Mode's power
settings).

## Updating the site

Push to `main` on GitHub: the site updates within 10 minutes of its checks passing (the types, the
build and the tests: `.github/workflows/check.yml`, a few minutes themselves). A commit whose
checks fail isn't put up: the site stays as it was until one passes.

Push to `dev` for the test site, https://starship.wjacobs.space/dev/ : the next version, built
the same way (into `~/starship/site/dev`, from its own checkout `~/starship/app-dev`), not
listed by search engines, and nothing but its hashed code cached. The game at `/` is untouched
until `dev` is merged into `main`. (Its map tiles come from the same folder, but Cloudflare's
cache rule only covers `/terrain/` and `/globe/`: add `/dev/terrain/` and `/dev/globe/` to it if
the dev site's terrain loads slowly.)

Or deploy both straight away, on the server:

```bash
~/starship/app/deploy/deploy.sh
```

That asks for passed checks too. To put a commit up without them (an emergency, or GitHub's checks
being down): `~/starship/app/deploy/deploy.sh --force`. What the timer did and why:
`journalctl --user -u starship-deploy`.

The server also checks GitHub every 10 minutes and deploys new commits by itself (the timer is
on; to go back to deploying by hand: `systemctl --user disable --now starship-deploy.timer`):

```bash
systemctl --user enable --now starship-deploy.timer
```

After changing a model or image (their names don't change between builds), purge Cloudflare's
cache for it (Caching → Configuration → Purge Cache).

## Handy commands (on the server)

```bash
systemctl --user status starship-web starship-tunnel    # running?
journalctl --user -u starship-tunnel -f                 # tunnel log
journalctl --user -u starship-web -f                    # web server log
systemctl --user restart starship-web starship-tunnel   # restart
podman auto-update                                      # newer Caddy / cloudflared images
```
