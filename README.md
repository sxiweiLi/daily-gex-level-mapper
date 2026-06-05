# GEX Level Drawer

Premarket dealer **Gamma Exposure (GEX)** screener — a CLI and an interactive local
website. Type a ticker, it pulls the full CBOE options chain, computes dealer gamma
under the SqueezeMetrics convention (dealers **long calls, short puts**), and surfaces
the levels that matter before the 9:30am ET open: the net-GEX regime, the top strikes
by absolute GEX, the **call wall**, the **put wall**, and the **gamma-flip (zero-gamma)**
level.

## Why a local server (and not a static page)

CBOE's delayed-quotes CDN returns the data but sends **no `Access-Control-Allow-Origin`
header**, so a browser cannot fetch it cross-origin. A small Flask app proxies CBOE
(with the required `User-Agent: Mozilla/5.0`), runs the math, and serves the UI.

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
| `static/` | Frontend (`index.html`, `app.js`, `style.css`, vendored Chart.js). |
| `cache/` | Raw CBOE JSON per ticker per day (gitignored). |

## DTE filter

`--dte N` keeps expiries within N calendar days (default 5). `--dte 0` = 0DTE only.
`--dte all` = full chain. Near-dated gamma dominates same-day dealer hedging, so the
default is tight.
