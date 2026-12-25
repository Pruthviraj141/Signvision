FROM caddy:2-alpine AS web
ARG SOURCE_REVISION=local
LABEL org.opencontainers.image.revision=$SOURCE_REVISION
COPY Caddyfile /etc/caddy/Caddyfile
COPY web/dist /srv
COPY data/Initial-sigml-files /srv/signs

FROM python:3.12-slim AS api
ARG SOURCE_REVISION=local
LABEL org.opencontainers.image.revision=$SOURCE_REVISION
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 SIGN_ASSET_DIR=/app/signs
COPY backend/requirements.txt .
RUN pip install -r requirements.txt
COPY backend/app ./app
COPY backend/data ./data
COPY data/Initial-sigml-files /app/signs
RUN useradd --system app
USER app
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--proxy-headers", "--forwarded-allow-ips", "*", "--no-access-log"]
