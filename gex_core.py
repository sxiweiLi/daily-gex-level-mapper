"""
gex_core.py — single source of truth for the GEX math.

Both the CLI (gex.py) and the web app (app.py) import this module so the
gamma-exposure / Black-Scholes math is written exactly once.

Dealer convention (SqueezeMetrics): dealers are LONG calls, SHORT puts.
    GEX_call = gamma * OI * 100 * spot^2 * 0.01            (positive)
    GEX_put  = gamma * OI * 100 * spot^2 * 0.01 * (-1)     (negative)
The `100` is the contract multiplier. `spot^2 * 0.01` converts share-gamma
into dollar-gamma per 1% move (dollars of dealer delta to hedge per 1% spot
move). Reported downstream in $Bn.

Data source: CBOE delayed-quotes CDN. Field names verified live against the
endpoint — see fetch_chain / validate_shape. Greeks in the feed were computed
against `data.current_price` (the prior-session delayed close), so when the
caller supplies a live premarket spot we RECOMPUTE gamma with Black-Scholes
rather than trusting the stale feed gamma.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, date, time, timedelta
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import requests
from scipy.stats import norm

# --------------------------------------------------------------------------
# Constants
# --------------------------------------------------------------------------

CBOE_URL = "https://cdn.cboe.com/api/global/delayed_quotes/options/{symbol}.json"
# CBOE 403s without a browser-like User-Agent. This is mandatory.
HEADERS = {"User-Agent": "Mozilla/5.0"}

# Tickers served under an underscore prefix on the CBOE CDN (cash indices).
INDEX_TICKERS = {"SPX", "VIX", "XSP", "NDX", "RUT", "DJX", "SPXW", "OEX"}

# Risk-free rate used for the Black-Scholes gamma recompute.
# TODO: update from the current 3-month T-bill yield (e.g. ^IRX / 100) when it drifts.
DEFAULT_R = 0.045

ET = ZoneInfo("America/New_York")
MARKET_CLOSE = time(16, 0)  # options expire at 16:00 ET; used so 0DTE has T > 0 premarket

CONTRACT_MULTIPLIER = 100

# OSI symbol: ROOT + YYMMDD + C/P + strike*1000 (8 digits)
OSI_RE = re.compile(r"^(.+?)(\d{6})([CP])(\d{8})$")


# --------------------------------------------------------------------------
# Errors
# --------------------------------------------------------------------------

class GexError(Exception):
    """User-facing error with a clear, actionable message."""


# --------------------------------------------------------------------------
# Fetch + cache
# --------------------------------------------------------------------------

def _cboe_symbol(ticker: str) -> str:
    t = ticker.strip().upper().lstrip("_")
    return f"_{t}" if t in INDEX_TICKERS else t


def fetch_chain(ticker: str, cache_dir: str = "cache", refresh: bool = False) -> dict:
    """
    Fetch the raw CBOE options JSON for `ticker`, caching to disk per ticker per day.

    Returns a dict: {"raw": <json>, "from_cache": bool, "cache_path": str}.
    Raises GexError with a clear message on 403 / not-found / network failure.
    """
    t = ticker.strip().upper().lstrip("_")
    if not t:
        raise GexError("Empty ticker.")

    today = datetime.now(ET).strftime("%Y%m%d")
    cache_path = os.path.join(cache_dir, f"{t}_{today}.json")

    # Caching is best-effort: an ephemeral/read-only host filesystem must not break a fetch.
    try:
        os.makedirs(cache_dir, exist_ok=True)
    except OSError:
        pass

    if not refresh and os.path.exists(cache_path):
        try:
            with open(cache_path, "r", encoding="utf-8") as fh:
                return {"raw": json.load(fh), "from_cache": True, "cache_path": cache_path}
        except (OSError, ValueError):
            pass  # corrupt/unreadable cache -> fall through and re-fetch

    url = CBOE_URL.format(symbol=_cboe_symbol(ticker))
    try:
        resp = requests.get(url, headers=HEADERS, timeout=20)
    except requests.RequestException as exc:
        raise GexError(f"Network error fetching {url}: {exc}") from exc

    if resp.status_code in (403, 404):
        # The User-Agent header is already sent, so a 403/404 almost always means the
        # ticker file does not exist on the CBOE CDN (i.e. an invalid/unsupported symbol)
        # rather than a header problem. Rate-limiting is the less-likely alternative.
        raise GexError(
            f"CBOE returned HTTP {resp.status_code} for '{t}'. Most likely the ticker is "
            f"invalid or not carried by CBOE. Cash indices (SPX, VIX, NDX, RUT, XSP) are "
            f"handled automatically with the '_' prefix. If you're sure the symbol is "
            f"valid, CBOE may be rate-limiting this IP — try again shortly. (The required "
            f"User-Agent: Mozilla/5.0 header is already being sent.)"
        )
    if resp.status_code != 200:
        raise GexError(f"CBOE returned HTTP {resp.status_code} for {url}.")

    try:
        raw = resp.json()
    except ValueError as exc:
        raise GexError(f"CBOE response was not valid JSON for {t}.") from exc

    try:
        with open(cache_path, "w", encoding="utf-8") as fh:
            json.dump(raw, fh)
    except OSError:
        pass  # couldn't write cache (read-only FS) -> serve the live data anyway

    return {"raw": raw, "from_cache": False, "cache_path": cache_path}


def validate_shape(raw: dict) -> None:
    """Fail loudly if CBOE changed the JSON schema we depend on."""
    if not isinstance(raw, dict) or "data" not in raw:
        raise GexError("CBOE schema changed: top-level 'data' key missing.")
    data = raw["data"]
    if "current_price" not in data:
        raise GexError("CBOE schema changed: 'data.current_price' missing.")
    options = data.get("options")
    if not isinstance(options, list):
        raise GexError("CBOE schema changed: 'data.options' is not a list.")
    if not options:
        raise GexError("Empty options chain returned by CBOE.")
    required = {"option", "gamma", "open_interest", "iv"}
    sample = options[0]
    missing = required - set(sample.keys())
    if missing:
        raise GexError(
            f"CBOE schema changed: option contracts missing fields {sorted(missing)}. "
            f"Got keys: {sorted(sample.keys())}"
        )


def data_timestamp(raw: dict) -> str:
    """Best-effort freshness stamp from the feed."""
    return raw.get("timestamp") or raw.get("data", {}).get("last_trade_time") or ""


# --------------------------------------------------------------------------
# Parse
# --------------------------------------------------------------------------

def parse_contracts(raw: dict) -> pd.DataFrame:
    """
    Parse CBOE options into a tidy DataFrame.

    Columns: symbol, root, expiry (date), type ('C'/'P'), strike, gamma, iv,
             oi, volume, delta, bid, ask
    Drops contracts with iv <= 0 (no usable Greeks / dead strikes).
    """
    rows = []
    for o in raw["data"]["options"]:
        sym = o.get("option", "")
        m = OSI_RE.match(sym)
        if not m:
            continue
        root, yymmdd, cp, strike_raw = m.groups()
        try:
            expiry = datetime.strptime(yymmdd, "%y%m%d").date()
        except ValueError:
            continue
        rows.append(
            {
                "symbol": sym,
                "root": root,
                "expiry": expiry,
                "type": cp,
                "strike": int(strike_raw) / 1000.0,
                "gamma": float(o.get("gamma") or 0.0),
                "iv": float(o.get("iv") or 0.0),
                "oi": float(o.get("open_interest") or 0.0),
                "volume": float(o.get("volume") or 0.0),
                "delta": float(o.get("delta") or 0.0),
                "bid": float(o.get("bid") or 0.0),
                "ask": float(o.get("ask") or 0.0),
            }
        )

    df = pd.DataFrame(rows)
    if df.empty:
        raise GexError("No parseable option contracts found in the chain.")

    # Drop dead strikes: no implied vol means no usable gamma.
    df = df[df["iv"] > 0].reset_index(drop=True)
    if df.empty:
        raise GexError("All contracts had iv <= 0; nothing to compute.")
    return df


# --------------------------------------------------------------------------
# DTE filter
# --------------------------------------------------------------------------

def filter_dte(df: pd.DataFrame, dte, today: date | None = None):
    """
    Filter by days-to-expiry.
      dte = int N  -> expiry within N calendar days (inclusive)
      dte = 0      -> today's expiry only (0DTE)
      dte = 'all'  -> no filter
    Returns (filtered_df, n_expirations, n_contracts).
    """
    if today is None:
        today = datetime.now(ET).date()

    if isinstance(dte, str) and dte.lower() == "all":
        out = df.copy()
    else:
        n = int(dte)
        days = (pd.to_datetime(df["expiry"]) - pd.Timestamp(today)).dt.days
        if n == 0:
            out = df[days == 0].copy()
        else:
            out = df[(days >= 0) & (days <= n)].copy()

    out = out.reset_index(drop=True)
    if out.empty:
        raise GexError(
            f"No contracts expire within the requested DTE window ({dte}). "
            f"Try a larger --dte or 'all'."
        )
    return out, int(out["expiry"].nunique()), int(len(out))


# --------------------------------------------------------------------------
# Black-Scholes gamma
# --------------------------------------------------------------------------

def time_to_expiry_years(expiries, now_et: datetime | None = None) -> np.ndarray:
    """
    Year-fraction to expiry, measured to 16:00 ET on the expiry date so that
    0DTE contracts retain a small positive T when run premarket.
    """
    if now_et is None:
        now_et = datetime.now(ET)
    secs_per_year = 365.0 * 24 * 3600
    out = np.empty(len(expiries), dtype=float)
    for i, exp in enumerate(expiries):
        exp_dt = datetime.combine(exp, MARKET_CLOSE, tzinfo=ET)
        out[i] = (exp_dt - now_et).total_seconds() / secs_per_year
    return out


def bs_gamma(S, K, T, sigma, r: float = DEFAULT_R, q: float = 0.0):
    """
    Black-Scholes gamma (same for calls and puts), vectorized.
        gamma = N'(d1) / (S * sigma * sqrt(T))
    where d1 = [ln(S/K) + (r - q + sigma^2/2) T] / (sigma sqrt(T)).
    Returns 0 where T<=0 or sigma<=0 (caller drops those contracts upstream).
    """
    S = np.asarray(S, dtype=float)
    K = np.asarray(K, dtype=float)
    T = np.asarray(T, dtype=float)
    sigma = np.asarray(sigma, dtype=float)

    out = np.zeros(np.broadcast(S, K, T, sigma).shape, dtype=float)
    valid = (T > 0) & (sigma > 0) & (S > 0) & (K > 0)
    if not np.any(valid):
        return out

    Sv, Kv, Tv, sigv = np.broadcast_arrays(S, K, T, sigma)
    sqrtT = np.sqrt(Tv[valid])
    d1 = (np.log(Sv[valid] / Kv[valid]) + (r - q + 0.5 * sigv[valid] ** 2) * Tv[valid]) / (
        sigv[valid] * sqrtT
    )
    out[valid] = norm.pdf(d1) / (Sv[valid] * sigv[valid] * sqrtT)
    return out


# --------------------------------------------------------------------------
# GEX
# --------------------------------------------------------------------------

def _dealer_gex(gamma, oi, spot, is_call) -> np.ndarray:
    """
    Per-contract dollar GEX under the dealer convention.
        GEX = gamma * OI * 100 * spot^2 * 0.01   (calls +, puts -)
    """
    gamma = np.asarray(gamma, dtype=float)
    oi = np.asarray(oi, dtype=float)
    sign = np.where(np.asarray(is_call), 1.0, -1.0)
    return gamma * oi * CONTRACT_MULTIPLIER * (spot ** 2) * 0.01 * sign


def compute_gex(
    df: pd.DataFrame,
    spot: float,
    recompute: bool,
    r: float = DEFAULT_R,
    now_et: datetime | None = None,
) -> pd.DataFrame:
    """
    Attach a per-contract 'gex' column (dollars).

    recompute=False : use the feed's gamma as-is (valid only at the feed's spot).
    recompute=True  : rebuild gamma via Black-Scholes at `spot` using each
                      contract's feed iv and time-to-expiry (the premarket path).
                      Contracts with T<=0 are dropped.
    """
    out = df.copy()
    if recompute:
        T = time_to_expiry_years(out["expiry"].tolist(), now_et=now_et)
        out["T"] = T
        out = out[out["T"] > 0].reset_index(drop=True)
        if out.empty:
            raise GexError("All contracts have expired (T <= 0) at the given time.")
        gamma = bs_gamma(spot, out["strike"].values, out["T"].values, out["iv"].values, r=r)
        out["gamma_used"] = gamma
    else:
        out["gamma_used"] = out["gamma"].values

    is_call = (out["type"] == "C").values
    out["gex"] = _dealer_gex(out["gamma_used"].values, out["oi"].values, spot, is_call)
    return out


def aggregate_by_strike(df: pd.DataFrame) -> pd.DataFrame:
    """Per-strike call GEX, put GEX, and net GEX (dollars)."""
    is_call = df["type"] == "C"
    call = df[is_call].groupby("strike")["gex"].sum()
    put = df[~is_call].groupby("strike")["gex"].sum()
    strikes = sorted(set(call.index) | set(put.index))
    agg = pd.DataFrame({"strike": strikes})
    agg["call_gex"] = agg["strike"].map(call).fillna(0.0).values
    agg["put_gex"] = agg["strike"].map(put).fillna(0.0).values
    agg["net_gex"] = agg["call_gex"] + agg["put_gex"]
    return agg.reset_index(drop=True)


# --------------------------------------------------------------------------
# Gamma flip (zero-gamma level)
# --------------------------------------------------------------------------

def find_gamma_flip(
    df: pd.DataFrame,
    spot: float,
    r: float = DEFAULT_R,
    span: float = 0.15,
    n: int = 400,
    now_et: datetime | None = None,
):
    """
    Zero-gamma level: the hypothetical spot at which total net dealer GEX is zero.

    Computed the proper, spot-dependent way: sweep candidate spots over
    spot*(1 +/- span), recompute EVERY contract's BS gamma at each candidate S
    (iv and OI held fixed, and the spot^2 dollar term moves with S too), sum net
    GEX, and interpolate the zero crossing nearest the current spot.

    Returns the flip price (float) or None if net GEX never crosses zero on the grid.
    """
    T = time_to_expiry_years(df["expiry"].tolist(), now_et=now_et)
    mask = T > 0
    if not np.any(mask):
        return None
    K = df["strike"].values[mask]
    iv = df["iv"].values[mask]
    oi = df["oi"].values[mask]
    Tv = T[mask]
    sign = np.where((df["type"].values[mask] == "C"), 1.0, -1.0)

    candidates = np.linspace(spot * (1 - span), spot * (1 + span), n)
    net = np.empty(n, dtype=float)
    for i, S in enumerate(candidates):
        g = bs_gamma(S, K, Tv, iv, r=r)
        # dollar GEX at this candidate spot, dealer convention
        net[i] = np.sum(g * oi * CONTRACT_MULTIPLIER * (S ** 2) * 0.01 * sign)

    # Find sign changes; pick the crossing nearest the current spot.
    crossings = []
    for i in range(n - 1):
        a, b = net[i], net[i + 1]
        if a == 0.0:
            crossings.append(candidates[i])
        elif a * b < 0:
            # linear interpolation for the zero
            frac = a / (a - b)
            crossings.append(candidates[i] + frac * (candidates[i + 1] - candidates[i]))
    if not crossings:
        return None
    return float(min(crossings, key=lambda x: abs(x - spot)))


# --------------------------------------------------------------------------
# Key levels
# --------------------------------------------------------------------------

def key_levels(agg: pd.DataFrame, spot: float, top_n: int = 10) -> dict:
    """Call wall, put wall, and the top-N strikes by |net GEX|."""
    call_wall = float(agg.loc[agg["net_gex"].idxmax(), "strike"]) if (agg["net_gex"] > 0).any() else None
    put_wall = float(agg.loc[agg["net_gex"].idxmin(), "strike"]) if (agg["net_gex"] < 0).any() else None

    top = agg.reindex(agg["net_gex"].abs().sort_values(ascending=False).index).head(top_n)
    rows = []
    for _, row in top.iterrows():
        strike = float(row["strike"])
        rows.append(
            {
                "strike": strike,
                "call_gex_bn": float(row["call_gex"]) / 1e9,
                "put_gex_bn": float(row["put_gex"]) / 1e9,
                "net_gex_bn": float(row["net_gex"]) / 1e9,
                "dist_pct": (strike - spot) / spot * 100.0,
                "above_spot": strike >= spot,
            }
        )
    return {"call_wall": call_wall, "put_wall": put_wall, "top": rows}


# --------------------------------------------------------------------------
# Regime
# --------------------------------------------------------------------------

def regime(net_gex_dollars: float) -> dict:
    if net_gex_dollars >= 0:
        return {
            "sign": "positive",
            "label": "POSITIVE GAMMA",
            "text": "vol suppression, dealers fade moves, expect pinning/mean-reversion",
        }
    return {
        "sign": "negative",
        "label": "NEGATIVE GAMMA",
        "text": "vol amplification, dealers chase moves, expect trending/squeezes",
    }


# --------------------------------------------------------------------------
# One-shot orchestration (used by both CLI and web)
# --------------------------------------------------------------------------

def analyze(
    ticker: str,
    dte="5",
    spot_override: float | None = None,
    r: float = DEFAULT_R,
    cache_dir: str = "cache",
    refresh: bool = False,
) -> dict:
    """
    End-to-end: fetch -> parse -> filter -> compute -> levels.
    Returns a JSON-serializable payload shared by the CLI and the web API.
    """
    fetched = fetch_chain(ticker, cache_dir=cache_dir, refresh=refresh)
    raw = fetched["raw"]
    validate_shape(raw)

    prior_close = float(raw["data"]["current_price"])
    df = parse_contracts(raw)
    df, n_exp, n_con = filter_dte(df, dte)

    if spot_override is not None:
        spot = float(spot_override)
        recompute = True
        spot_source = "override"
    else:
        spot = prior_close
        recompute = False
        spot_source = "prior_close"

    gdf = compute_gex(df, spot, recompute=recompute, r=r)
    agg = aggregate_by_strike(gdf)
    net_dollars = float(agg["net_gex"].sum())
    levels = key_levels(agg, spot)
    flip = find_gamma_flip(gdf, spot, r=r)

    warnings = []
    if not recompute:
        warnings.append(
            "Levels are based on CBOE's prior-session close, not live premarket spot. "
            "Pass a premarket spot to recompute gamma at the real price."
        )
    warnings.append(
        "Open interest is prior-day OCC settlement (published overnight). This is correct "
        "and expected premarket — there is no intraday OI."
    )

    strikes = [
        {
            "strike": float(row["strike"]),
            "call_gex_bn": float(row["call_gex"]) / 1e9,
            "put_gex_bn": float(row["put_gex"]) / 1e9,
            "net_gex_bn": float(row["net_gex"]) / 1e9,
            "dist_pct": (float(row["strike"]) - spot) / spot * 100.0,
            "above_spot": float(row["strike"]) >= spot,
        }
        for _, row in agg.iterrows()
    ]

    return {
        "ticker": ticker.strip().upper().lstrip("_"),
        "data_timestamp": data_timestamp(raw),
        "from_cache": fetched["from_cache"],
        "spot_used": spot,
        "spot_source": spot_source,
        "prior_close": prior_close,
        "r": r,
        "dte_filter": str(dte),
        "n_expirations": n_exp,
        "n_contracts": n_con,
        "net_gex_bn": net_dollars / 1e9,
        "regime": regime(net_dollars),
        "call_wall": levels["call_wall"],
        "put_wall": levels["put_wall"],
        "gamma_flip": flip,
        "top10": levels["top"],
        "strikes": strikes,
        "warnings": warnings,
    }
