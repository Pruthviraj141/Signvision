FROM node:22-slim AS webbuild
WORKDIR /web
COPY Application/package.json Application/package-lock.json ./
RUN npm ci
COPY Application/ ./
ENV EXPO_PUBLIC_API_URL=/api
RUN npx expo export -p web

FROM caddy:2-alpine AS web
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=webbuild /web/dist /srv
COPY data/Initial-sigml-files /srv/signs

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
