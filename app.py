#!/usr/bin/env python
"""
app.py — web server for the GEX "level drawer".

CBOE's CDN sends no CORS header, so the browser cannot fetch it directly. This
Flask app proxies CBOE (with the required User-Agent), runs the shared gex_core
math, and serves the static frontend. It runs the same way locally and in the
cloud (Fly.io): locally via `python app.py`, in the container via gunicorn.

    python app.py            # local dev -> http://127.0.0.1:5000

The spot-scrub slider just re-hits /api/gex with a new &spot=; the on-disk cache
(per ticker per day) makes that near-instant without re-hammering CBOE.
"""

import os
import threading
import time

from flask import Flask, jsonify, request, send_from_directory
from werkzeug.middleware.proxy_fix import ProxyFix

import gex_core as gc

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, "static")
# Cache dir is env-overridable so a host with a mounted volume (or /tmp) can be used.
CACHE_DIR = os.environ.get("GEX_CACHE_DIR", os.path.join(HERE, "cache"))

app = Flask(__name__, static_folder=None)
# Behind Fly.io's proxy the client IP arrives in X-Forwarded-For; trust one hop so
# request.remote_addr reflects the real caller (used for rate limiting).
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)


# --------------------------------------------------------------------------
# Light per-IP rate limiting (token bucket, in-memory).
# Protects CPU (the slider recompute) and, indirectly, the CBOE connection.
# Legit single-user scrubbing (~7 req/s behind the 140ms debounce) stays under
# the refill rate; bursts up to BURST are allowed. State is per worker process,
# which is fine for "light" protection without an external store.
# --------------------------------------------------------------------------
RATE_REFILL = 8.0    # tokens added per second
RATE_BURST = 40.0    # bucket capacity
_buckets: dict[str, tuple[float, float]] = {}
_buckets_lock = threading.Lock()


def _rate_ok(ip: str) -> bool:
    now = time.monotonic()
    with _buckets_lock:
        if len(_buckets) > 10000:  # crude unbounded-growth guard
            _buckets.clear()
        tokens, last = _buckets.get(ip, (RATE_BURST, now))
        tokens = min(RATE_BURST, tokens + (now - last) * RATE_REFILL)
        if tokens < 1.0:
            _buckets[ip] = (tokens, now)
            return False
        _buckets[ip] = (tokens - 1.0, now)
        return True


@app.route("/health")
def health():
    return jsonify({"ok": True})


@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/static/<path:filename>")
def static_files(filename):
    return send_from_directory(STATIC_DIR, filename)


@app.route("/api/gex")
def api_gex():
    if not _rate_ok(request.remote_addr or "unknown"):
        return jsonify({"error": "Rate limit exceeded — slow down a moment."}), 429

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
    # Local dev server. In the container, gunicorn imports `app` instead (see Dockerfile).
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
