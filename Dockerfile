FROM node:24-slim AS webbuild
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
ENV VITE_API_URL=/api
RUN npm run build

FROM caddy:2-alpine AS web
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=webbuild /web/dist /srv

FROM python:3.12-slim AS api
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 SIGN_ASSET_DIR=/app/signs
COPY backend/requirements.txt .
RUN pip install -r requirements.txt
COPY backend/ .
COPY data/Initial-sigml-files /app/signs
RUN useradd --system app
USER app
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--proxy-headers", "--forwarded-allow-ips", "*", "--no-access-log"]
