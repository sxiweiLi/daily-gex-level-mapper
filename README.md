# GEX Level Drawer

Premarket dealer **Gamma Exposure (GEX)** screener — a CLI and an interactive local
website. Type a ticker, it pulls the full CBOE options chain, computes dealer gamma
under the SqueezeMetrics convention (dealers **long calls, short puts**), and surfaces
the levels that matter before the 9:30am ET open: the net-GEX regime, the top strikes
by absolute GEX, the **call wall**, the **put wall**, and the **gamma-flip (zero-gamma)**
level.

There are **two builds** of the web app:

| Build | Where it runs | Hosting |
|-------|---------------|---------|
| **Static** (`docs/`) | All math in the browser (JS); CBOE fetched through a public CORS proxy | **GitHub Pages** — free `*.github.io` link, no server |
| **Server** (`app.py` + `static/`) | Math in Python (numpy/scipy); Flask proxies CBOE | Local, or Fly.io |

Both render the identical UI and produce the same numbers — the static build is a faithful
JS port of `gex_core.py`.

## The CORS constraint

CBOE's delayed-quotes CDN returns the data but sends **no `Access-Control-Allow-Origin`
header**, so a browser can't fetch it cross-origin. The **server build** solves this with a
Flask proxy. The **static build** (for GitHub Pages, where there is no server) routes the
request through a public CORS proxy instead — see below.

## Deploy a GitHub Pages link (static, zero-server) — `docs/`

The simplest public link. No backend, no Docker, no account beyond GitHub.

1. Create a GitHub repo and push this project.
2. Repo **Settings → Pages → Build and deployment → Source: "Deploy from a branch"**,
   pick branch **`main`** and folder **`/docs`**, Save.
3. Wait ~1 minute → your site is live at `https://<you>.github.io/<repo>/`.

```bash
git init && git add . && git commit -m "GEX Level Drawer"
git branch -M main
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
# then set Settings → Pages → main /docs
```

How the static build works (`docs/gex.js`, `docs/app.js`):
- All GEX/Black-Scholes math is ported to JavaScript (`docs/gex.js` mirrors `gex_core.py`).
- The full CBOE chain is fetched **once** through a public CORS proxy
  (`api.codetabs.com`, with `api.allorigins.win` as fallback), then parsed once and held in
  memory. Every DTE/spot change — including the spot-scrub slider — recomputes locally in
  ~30 ms with no refetch.
- **Tradeoff (you accepted this):** the big index chains (SPX/NDX ≈ 13 MB) come through a
  free proxy, so the **first** load of a ticker takes ~5–20 s. After that it's instant.
  Public proxies can also be flaky/down — if a load fails, hit ↻ to retry. Nothing here is
  rate-limited or authenticated.

## Install & run

```bash
pip install -r requirements.txt

# Website:
python app.py            # open http://127.0.0.1:5000

# CLI:
python gex.py SPX --dte 1 --spot 5990
python gex.py SPY                 # uses CBOE prior close, warns about staleness
python gex.py QQQ --dte all
```

## Deploy to a public URL (Fly.io)

The same app runs in the cloud via Docker + gunicorn (see `Dockerfile`, `fly.toml`).
Because CBOE has no CORS, the Python backend has to run on the host — so this deploys as
a small always-available web service, not a static site.

```bash
# one-time
curl -L https://fly.io/install.sh | sh     # or: iwr https://fly.io/install.ps1 -useb | iex   (Windows)
fly auth signup                            # or `fly auth login`

# from this folder
fly launch --copy-config --no-deploy        # claims a unique app name, keeps our fly.toml
fly deploy                                   # builds the image on Fly's remote builders (no local Docker needed)
fly open                                     # opens https://<your-app>.fly.dev
```

Notes:
- **App name** in `fly.toml` must be globally unique — `fly launch` will rename it for you,
  or edit the `app = "..."` line.
- **Remote builds**: `fly deploy` builds the Docker image in the cloud, so you don't need
  Docker installed locally.
- **Cost / cold starts**: `fly.toml` sets `auto_stop_machines` + `min_machines_running = 0`,
  so the machine scales to zero when idle (cheap) and cold-starts in a few seconds on the
  first request. Set `min_machines_running = 1` to keep it always warm.
- **Memory**: set to `512mb` — pandas + scipy + a ~14k-contract chain will OOM at 256mb.
- **Public access**: it's open to anyone with the URL. Protections in place: a per-day
  on-disk cache (so the slider never re-hits CBOE) and a per-IP token-bucket rate limit
  (~8 req/s sustained, 40 burst) to keep the CBOE connection and CPU from being hammered.
- **CBOE rate-limiting**: a busy public deploy could get the host IP throttled by CBOE.
  If that happens, the app surfaces a clear error; the per-day cache keeps prior pulls usable.

Any Docker host works the same way (Cloud Run, Railway, a VPS): `docker build -t gex . &&
docker run -p 8080:8080 gex`. Override the cache location with `GEX_CACHE_DIR`.

## The premarket spot problem

CBOE's `current_price` is the **prior-session delayed close**, and the feed's Greeks were
computed against it. Gamma is sharply peaked at-the-money, so a stale spot puts every level
at the wrong strike.

- **No override** → uses the prior close and the feed gamma as-is, and warns you.
- **`--spot 5990`** (CLI) or the **"Override spot" checkbox + slider** (web) → recomputes
  gamma for every contract with Black-Scholes at your live premarket price:
  `gamma = N'(d1) / (S · σ · √T)`, using the contract's feed IV, time-to-expiry (to 16:00 ET),
  `q = 0`, and `r` (default **0.045** — update from the current 3-month T-bill).

In the web UI, drag the spot slider and watch the call/put walls and the flip line move —
that *is* the at-the-money peak shifting.

## GEX math (dealer convention)

```
GEX_call = gamma · OI · 100 · spot² · 0.01          (positive)
GEX_put  = gamma · OI · 100 · spot² · 0.01 · (-1)    (negative)
```

`100` = contract multiplier. `spot² · 0.01` = dollar-gamma per 1% move. Net GEX = sum over
all strikes. Reported in `$Bn`.

- **Net GEX > 0** → POSITIVE GAMMA: vol suppression, dealers fade moves, expect pinning/mean-reversion.
- **Net GEX < 0** → NEGATIVE GAMMA: vol amplification, dealers chase moves, expect trending/squeezes.
- **Call wall** = strike with the largest positive GEX (resistance / pin magnet).
- **Put wall** = strike with the most negative GEX (downside support).
- **Gamma flip** = the spot at which total net GEX crosses zero, found the proper
  spot-dependent way: sweep candidate spots over ±15%, recompute every contract's BS gamma
  at each, sum net GEX, and interpolate the zero crossing nearest spot.

## Caveats baked into the output

- **Open interest** updates once per day (OCC publishes after settlement, available next
  morning). Premarket OI is the prior day's settled OI — correct and expected. The data
  timestamp is shown so you know how fresh it is. There is no intraday OI.
- Contracts with `iv <= 0` or `T <= 0` are dropped.

## Files

| File | Role |
|------|------|
| `gex_core.py` | All math (fetch, parse, BS gamma, GEX, gamma flip). Single source of truth. |
| `gex.py` | argparse CLI. |
| `app.py` | Flask server: `/api/gex` + serves `static/`. |
| `static/` | Server-build frontend (`index.html`, `app.js`, `style.css`, vendored Chart.js). |
| `docs/` | **Static GitHub Pages build** — JS math port (`gex.js`) + standalone frontend. |
| `cache/` | Raw CBOE JSON per ticker per day (gitignored). |
| `Dockerfile` / `fly.toml` | Production image + Fly.io deploy config (server build). |
| `.dockerignore` | Keeps cache/venv/CLI out of the build context. |

## DTE filter

`--dte N` keeps expiries within N calendar days (default 5). `--dte 0` = 0DTE only.
`--dte all` = full chain. Near-dated gamma dominates same-day dealer hedging, so the
default is tight.
