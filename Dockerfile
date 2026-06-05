# GEX Level Drawer — production image (Fly.io / any container host)
FROM python:3.11-slim

# Faster, quieter Python in containers
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Install deps first for better layer caching
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# App code
COPY gex_core.py app.py ./
COPY static ./static

# Cache lives on the ephemeral container FS (per-day, best-effort). Override with
# GEX_CACHE_DIR + a mounted volume if you want it to persist across restarts.
ENV GEX_CACHE_DIR=/app/cache
RUN mkdir -p /app/cache

# Run as non-root
RUN useradd -m appuser && chown -R appuser /app
USER appuser

EXPOSE 8080

# 2 workers x 4 threads: numpy/scipy release the GIL during the flip-sweep, so
# threads overlap the CPU work; --timeout covers a cold cache fetch from CBOE.
# $PORT is honored if the host injects one (Fly routes to 8080 via fly.toml).
CMD ["sh", "-c", "gunicorn --bind 0.0.0.0:${PORT:-8080} --workers 2 --threads 4 --timeout 120 app:app"]
