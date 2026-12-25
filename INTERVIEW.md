# SignVision deployment design

## Architecture

One Ubuntu EC2 runs three containers. Caddy serves the static Expo web export and local SiGML files, and proxies `/api/*` to a single-worker FastAPI API. The API uses Redis for final-response caching and per-IP process rate limiting; Groq is called only for difficult English or Hindi/Marathi inputs. The CWASA avatar remains on its existing CDN.

## Five design decisions and trade-offs

1. **One public entry point:** Caddy serves both the app and API on one domain, avoiding browser CORS preflights. The trade-off is that all traffic and TLS terminate on one small VM.
2. **Local-first language processing:** spaCy `en_core_web_sm` and the ISL rules handle ordinary English locally; Groq covers difficult English and the combined Hindi/Marathi translation-plus-meaning path. This reduces average latency and API usage, but difficult translation needs network access and valid credentials.
3. **Redis stores final responses:** a normalized text/language/version hash identifies a seven-day cache entry. Redis also limits process requests per IP; cache failures bypass caching, with a one-worker local rate-limit fallback. This keeps the API usable during a Redis interruption without creating multiple response caches.
4. **Signs are static local files:** Caddy serves checked-in SiGML files from `/signs/`, reducing dependencies on S3 for playback. Eight dictionary entries currently have no matching local file and remain unavailable; no replacement assets were fabricated.
5. **Ship a web-only, small runtime:** Expo is exported to static files on the build machine, while Chroma, sentence-transformers, server transcription, and camera recognition are left out of the running API. The trade-off is no Android/iOS builds, server-side transcription, semantic-vector search, or camera recognition in version 1.

## Limitations

The t3.micro has little memory headroom; 2 GB of swap is a safety margin, not a substitute for RAM. The deployment has one VM and no high availability. Hindi/Marathi inputs outside the small offline phrase set depend on Groq. Browser speech support varies by browser, and all golden glosses require review by an ISL expert. HTTPS requires a public domain pointed at the instance.
