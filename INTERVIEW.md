# SignVision architecture — interview notes

## Architecture

The client is one Vite + React TypeScript app. It runs in a browser or inside a Capacitor 9 Android WebView; Preferences and app lifecycle use Capacitor plugins, while voice input records audio in-browser and uploads it to `/transcribe`. Client-side sign-to-text (`/video-to-english`) runs MediaPipe Hand Landmarker and an exported classifier inside a Web Worker with no server compute. Caddy serves the static client and local SiGML assets on the same origin and proxies `/api/*` to a single-worker FastAPI service. FastAPI uses spaCy `en_core_web_sm` and deterministic ISL rules for covered English, calls Groq only for difficult English, Hindi/Marathi translation, or `/transcribe` audio transcription, resolves signs against the dictionary, and uses Redis for final response caching and request limits. The client fetches local SiGML XML and passes its text to the CWASA iframe; CWASA scripts and avatar models still come from the UEA CDN.

```mermaid
flowchart LR
  User --> Client[Vite React: browser or Capacitor Android]
  Client -->|same-origin /api| Caddy
  Client -->|/signs/*.sigml| Caddy
  Caddy -->|/api/*| API[FastAPI, one Uvicorn worker]
  API --> NLP[spaCy small model + ISL rules]
  API -->|fallback only| Groq
  API <--> Redis
  Client -->|SiGML XML text| CWASA[CWASA iframe + UEA CDN engine]
```

## Five decisions and trade-offs

1. **Vite + Capacitor instead of Expo/React Native.** A browser-first UI shares its code between web and Android and reduces the client runtime. The trade-off is that native capabilities need plugins and the avatar still depends on WebView/WebGL behavior; Android device testing remains necessary.
2. **Local-first NLP with conditional Groq.** spaCy and ISL rules avoid network and LLM cost on covered English. Hindi/Marathi and difficult English need Groq, so those paths remain network-dependent and may be slower.
3. **Caddy is the only public service.** One HTTPS origin serves the app, API, and sign files, simplifying CORS and TLS. API and Redis are private Compose services; a single EC2 remains a single point of failure.
4. **Bundle the existing sign files and keep a canonical dictionary.** The 1,207 local SiGML assets are about 0.5 MB of file data (about 1.3 MiB on disk); the sync script copies `backend/data/` to client copies. Eight dictionary entries still lack matching local files and remain unavailable. Local bundling improves deployment predictability but does not make CWASA itself offline.
5. **Redis plus one API worker fits the small deployment.** Redis caches successful final responses for seven days and limits `/process`; if Redis is unavailable, processing falls back without the cache. One worker avoids duplicating spaCy memory but limits parallel CPU throughput.

## Limitations and verification

This is not unrestricted ISL translation: server-side camera inference is excluded (the `/video-to-english` recognizer runs locally in the browser), and all GLOSS expectations need human review by an ISL expert. Speech transcription (`/transcribe`) requires `GROQ_API_KEY` and Groq availability, and microphone support varies by browser/device. The avatar requires external CWASA CDN resources. No production latency, peak RSS, or t3.micro capacity claim is made without deployment measurements. The Android workflow produces a debug APK; a signed release needs a separately protected keystore and a configured HTTPS API URL.
