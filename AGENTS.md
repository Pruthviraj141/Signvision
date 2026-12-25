# SignVision contributor guide

## Current deployment

The active client is `web/`: Vite, React, TypeScript, and Capacitor 9. It builds as a browser app and as an Android app. `Application/` is the legacy Expo client; do not use it for new work. Android APKs are built by GitHub Actions, not on the EC2 instance.

The production topology is:

- Caddy serves the static web build and local `.sigml` files, terminates HTTPS, and proxies `/api/*`.
- `backend/` is a FastAPI service on the private Compose network. It uses spaCy `en_core_web_sm` for local English processing, Groq for supported Indic-language translation/semantic extraction, configured fallbacks, and `/transcribe` speech transcription, and Redis for response caching and rate limiting.
- `data/Initial-sigml-files/` contains the local sign assets. CWASA itself is loaded by the client from its current CDN.
- Redis and the API have no published host ports. Only Caddy publishes ports 80 and 443.
- `video-service/` and the old `Application/` tree are not part of this deployment.

## Important invariants

- Keep the API input limit at 500 characters and preserve its per-IP rate limit.
- CORS must list only the configured HTTPS domain, `https://localhost` for Capacitor, and the local Vite development origins. Do not use wildcard origins.
- Do not log user text or secrets. Keep `.env`, PEM files, and Android signing material out of Git and Docker build contexts.
- Keep the spaCy model available at startup. `/health` must fail when it is unavailable.
- Preserve sentence order and visible errors for unavailable or missing signs; never fabricate a sign mapping or `.sigml` asset.
- Do not add camera inference, FFmpeg transcription, Chroma, or SentenceTransformers to the production API.
- Build `web/dist` before building the `web` Docker target. The Dockerfile intentionally does not run npm, so the EC2 host never builds the frontend.

## Main code locations

- `web/src/`: UI and client features (including `web/src/features/video/` for browser-side MediaPipe video-to-English); `web/src/lib/api.ts` reads `VITE_API_URL` (defaults to `/api`).
- `tools/export_browser_classifier.py`: exports the trained classifier for `web/scripts/prepare-video-assets.mjs` during web builds.
- `backend/app/main.py`: HTTP routes, CORS, rate limiting, health, and response assembly.
- `backend/app/core/nlp_engine.py`: normalization, English NLP, ISL grammar rules, and GLOSS output.
- `backend/app/services/multilingual_service.py`: language routing and combined Groq translation/semantic extraction.
- `backend/app/services/word_lookup.py`: dictionary and local sign lookup.
- `compose.yaml`, `Dockerfile`, and `Caddyfile`: production containers and routing.

## Validation and release

```bash
.venv/bin/python -m pytest backend/tests
cd web && npm ci && npm run build
```

The `Build SignVision Android APK` workflow builds Android artifacts. Set the repository variable `VITE_API_URL` to the deployed HTTPS API URL before building a release APK. The `Build and publish SignVision images` workflow tests the backend before publishing API and web images to GHCR.

The server's two-minute pull timer updates image revisions only. It does not update `compose.yaml`, environment settings, systemd units, or deployment scripts; those require a deliberate server-side update.
