# SignVision

SignVision turns English, Hindi, and Marathi text (with automatic language detection) into ISL GLOSS and plays available signs with the CWASA avatar. The current client is a Vite + React web app that can also run inside an Android Capacitor shell, and includes client-side video-to-English sign recognition (`/video-to-english`). Sentence processing and speech transcription are handled by FastAPI, spaCy `en_core_web_sm`, ISL rules, and conditional Groq calls.

This group engineering project explores bidirectional communication between Indian Sign Language users and spoken-language users, with deployment on a single EC2 instance.

[Project demo](https://signvision.work.gd/) · [Engineering write-up on Medium](https://medium.com/p/bc74044fc50f)

## Run locally

Requirements: Python 3.12, Node.js 24+, and npm.

```bash
# Terminal 1: core NLP API
python -m venv .venv
. .venv/bin/activate
pip install -r backend/requirements.txt
uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000

# Terminal 2: web app
cd web
npm ci
npm run dev
```

Open the Vite URL (normally `http://localhost:5173`). Its `/api` requests proxy to `http://127.0.0.1:8000`; local SiGML files are served from `web/public/signs`. Note that `web` `predev`/`prebuild` runs `web/scripts/prepare-video-assets.mjs`, which uses `.venv/bin/python` (or `PYTHON`) with `joblib` and `scikit-learn` to export the browser classifier. Set `GROQ_API_KEY` in the shell or a private root `.env` for Hindi/Marathi translations, hard English cases, and `/transcribe` speech transcription.

## Build and run Android

Capacitor 9 requires Node.js 24+, Android SDK 37, and JDK 21. Android APKs are built by GitHub Actions, not on the EC2 instance or this local machine. `web/.env.android.example` shows the full API URL format. Set the GitHub repository variable `VITE_API_URL` to the deployed HTTPS API base URL, then manually run the **Build SignVision Android APK** workflow with its `api_url` input (automatic APK builds on push are currently paused). Download `SignVision-debug-apk` from the workflow run's Artifacts section. Until an API URL is configured, the APK will show a clear configuration error when connecting.

## Current scope & limits

SignVision supports text input (with `auto`, English, Hindi, and Marathi), audio recording transcribed via `/transcribe` (Groq Whisper, 10 MB / 30 s limit), word lookup, history, avatar playback, locally bundled SiGML files, and browser-side video-to-English recognition (`/video-to-english` via MediaPipe + exported classifier in a Web Worker). Server-side camera inference and iOS builds are not included. Eight dictionary records currently have no local `.sigml` asset; the app marks missing signs instead of inventing animations. All expected GLOSS examples in `tests/golden.jsonl` need review by an ISL expert.

See [DEPLOY.md](DEPLOY.md) for the single-EC2 container deployment and [INTERVIEW.md](INTERVIEW.md) for architecture decisions and trade-offs.
