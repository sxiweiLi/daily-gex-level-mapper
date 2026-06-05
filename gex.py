#!/usr/bin/env python
"""
gex.py — premarket dealer Gamma Exposure (GEX) screener (CLI).

    python gex.py SPX --dte 1 --spot 5990
    python gex.py SPY              # uses CBOE prior close, warns about staleness
    python gex.py QQQ --dte all

All math lives in gex_core.py (shared with the web app).
"""

import argparse
import sys

import gex_core as gc

# Windows consoles default to cp1252; force UTF-8 so em dashes etc. render cleanly.
try:
    sys.stdout.reconfigure(encoding="utf-8")
except (AttributeError, ValueError):
    pass


def _dte_arg(value: str):
    if value.lower() == "all":
        return "all"
    try:
        n = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("--dte must be an integer or 'all'")
    if n < 0:
        raise argparse.ArgumentTypeError("--dte must be >= 0")
    return str(n)


def _fmt_bn(x):
    return f"{x:+.2f}"


def render_output(res: dict) -> str:
    lines = []
    w = 78
    lines.append("=" * w)
    spot_note = "override" if res["spot_source"] == "override" else "prior close"
    lines.append(
        f" {res['ticker']}  |  data: {res['data_timestamp']}"
        f"{'  (cached)' if res['from_cache'] else ''}"
    )
    lines.append(
        f" spot: {res['spot_used']:.2f} ({spot_note})   "
        f"prior_close: {res['prior_close']:.2f}   r: {res['r']:.3f}"
    )
    lines.append(
        f" DTE filter: {res['dte_filter']}   "
        f"expirations: {res['n_expirations']}   contracts: {res['n_contracts']}"
    )
    lines.append("=" * w)

    # Regime
    reg = res["regime"]
    lines.append("")
    lines.append(f" NET GEX: {_fmt_bn(res['net_gex_bn'])} $Bn")
    lines.append(f" REGIME : {reg['label']} — {reg['text']}")
    lines.append("")

    # Top 10 table
    lines.append(" TOP 10 STRIKES BY |GEX|")
    lines.append(" " + "-" * (w - 2))
    lines.append(
        f" {'#':>2}  {'strike':>9}  {'net $Bn':>9}  {'call':>8}  {'put':>8}  "
        f"{'dist%':>7}  pos"
    )
    lines.append(" " + "-" * (w - 2))
    for i, row in enumerate(res["top10"], start=1):
        pos = "ABOVE" if row["above_spot"] else "below"
        lines.append(
            f" {i:>2}  {row['strike']:>9.2f}  {row['net_gex_bn']:>+9.2f}  "
            f"{row['call_gex_bn']:>+8.2f}  {row['put_gex_bn']:>+8.2f}  "
            f"{row['dist_pct']:>+6.2f}%  {pos}"
        )
    lines.append(" " + "-" * (w - 2))

    # Key levels
    lines.append("")
    lines.append(" KEY LEVELS")
    cw = res["call_wall"]
    pw = res["put_wall"]
    fl = res["gamma_flip"]
    lines.append(f"   Call wall (resistance / pin) : {cw:.2f}" if cw is not None else
                 "   Call wall (resistance / pin) : n/a (no positive-GEX strike)")
    lines.append(f"   Put wall  (support)          : {pw:.2f}" if pw is not None else
                 "   Put wall  (support)          : n/a (no negative-GEX strike)")
    if fl is not None:
        rel = "above" if fl > res["spot_used"] else "below"
        lines.append(f"   Gamma flip (zero-gamma)      : {fl:.2f}  ({rel} spot)")
    else:
        lines.append("   Gamma flip (zero-gamma)      : none within +/-15% of spot")

    # Warnings
    lines.append("")
    for warn in res["warnings"]:
        lines.append(f" ! {warn}")
    lines.append("")
    return "\n".join(lines)


def main(argv=None):
    p = argparse.ArgumentParser(description="Premarket dealer GEX screener (CBOE delayed quotes).")
    p.add_argument("ticker", help="Underlying ticker, e.g. SPX, SPY, QQQ, NDX, VIX")
    p.add_argument("--dte", type=_dte_arg, default="5",
                   help="Filter to expiries within N calendar days. 0 = 0DTE only, 'all' = full chain. Default 5.")
    p.add_argument("--spot", type=float, default=None,
                   help="Override underlying spot (premarket futures-implied). Recomputes BS gamma.")
    p.add_argument("--r", type=float, default=gc.DEFAULT_R,
                   help=f"Risk-free rate for BS recompute. Default {gc.DEFAULT_R} (update from 3M T-bill).")
    p.add_argument("--refresh", action="store_true", help="Force re-fetch from CBOE (ignore today's cache).")
    p.add_argument("--cache-dir", default="cache", help="Directory for cached CBOE JSON.")
    args = p.parse_args(argv)

    try:
        res = gc.analyze(
            args.ticker,
            dte=args.dte,
            spot_override=args.spot,
            r=args.r,
            cache_dir=args.cache_dir,
            refresh=args.refresh,
        )
    except gc.GexError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(render_output(res))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
