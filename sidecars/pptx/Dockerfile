# PPTX sidecar — Python 3.12 + python-pptx + FastAPI.
#
# Single-purpose service: receives a JSON slide spec, returns a binary .pptx.
# No DB, no Redis, no auth — only the worker calls it via the Docker network.
# Health check at /health.
FROM python:3.12-slim

WORKDIR /app

# curl for the docker healthcheck. Slim image otherwise (no Python build tools
# needed — python-pptx + Pillow ship wheels for linux/amd64 + linux/arm64).
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py render.py fonts.py ./

# Drop root. The sidecar reads server.py + render.py + fonts.py at boot, then
# only accepts JSON on HTTP and writes PPTX bytes back — it never writes disk
# in the request path. Running as a fixed non-root UID gives defense in depth
# against any python-pptx / Pillow parsing exploit.
RUN groupadd -r -g 1000 app && useradd -r -u 1000 -g app -s /sbin/nologin app
USER app

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -sf http://localhost:8000/health || exit 1

CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
