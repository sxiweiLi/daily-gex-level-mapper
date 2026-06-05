#!/usr/bin/env python
"""
app.py — local web server for the GEX "level drawer".

CBOE's CDN sends no CORS header, so the browser cannot fetch it directly. This
small Flask app proxies CBOE (with the required User-Agent), runs the shared
gex_core math, and serves the static frontend.

    python app.py            # then open http://127.0.0.1:5000

The spot-scrub slider just re-hits /api/gex with a new &spot=; the on-disk cache
(per ticker per day) makes that near-instant without re-hammering CBOE.
"""

import os

from flask import Flask, jsonify, request, send_from_directory

import gex_core as gc

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, "static")
CACHE_DIR = os.path.join(HERE, "cache")

app = Flask(__name__, static_folder=None)


@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/static/<path:filename>")
def static_files(filename):
    return send_from_directory(STATIC_DIR, filename)


@app.route("/api/gex")
def api_gex():
    ticker = (request.args.get("ticker") or "").strip()
    if not ticker:
        return jsonify({"error": "Missing 'ticker' parameter."}), 400

    dte = request.args.get("dte", "5")
    if dte.lower() != "all":
        try:
            int(dte)
        except ValueError:
            return jsonify({"error": "'dte' must be an integer or 'all'."}), 400

    spot_param = request.args.get("spot")
    spot_override = None
    if spot_param not in (None, "", "null"):
        try:
            spot_override = float(spot_param)
        except ValueError:
            return jsonify({"error": "'spot' must be a number."}), 400

    try:
        r = float(request.args.get("r", gc.DEFAULT_R))
    except ValueError:
        return jsonify({"error": "'r' must be a number."}), 400

    refresh = request.args.get("refresh", "0") in ("1", "true", "True")

    try:
        res = gc.analyze(
            ticker,
            dte=dte,
            spot_override=spot_override,
            r=r,
            cache_dir=CACHE_DIR,
            refresh=refresh,
        )
    except gc.GexError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:  # noqa: BLE001 - surface unexpected errors to the UI
        return jsonify({"error": f"Unexpected error: {exc}"}), 500

    return jsonify(res)


if __name__ == "__main__":
    # threaded=True so slider requests don't queue behind one another.
    app.run(host="127.0.0.1", port=5000, debug=False, threaded=True)
