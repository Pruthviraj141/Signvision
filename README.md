# SignVision

SignVision turns English, Hindi, and Marathi text into ISL GLOSS and plays available signs with the CWASA avatar. The current client is a Vite + React web app that can also run inside an Android Capacitor shell. Sentence processing is handled by FastAPI, spaCy `en_core_web_sm`, ISL rules, and conditional Groq calls.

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

Open the Vite URL (normally `http://localhost:5173`). Its `/api` requests proxy to `http://127.0.0.1:8000`; local SiGML files are served from `web/public/signs`. Set `GROQ_API_KEY` in the shell or a private root `.env` for supported Hindi/Marathi translations and hard English cases.

## Build and run Android

Capacitor 9 requires Node.js 24+, Android SDK 37, and JDK 21. Android APKs are built by GitHub Actions, not on the EC2 instance or this local machine. `web/.env.android.example` shows the full API URL format. Set the GitHub repository variable `VITE_API_URL` to the deployed HTTPS API base URL, then push to `capacitor-app` or manually run the **Build SignVision Android APK** workflow with its `api_url` input. Download `SignVision-debug-apk` from the workflow run's Artifacts section. Until an API URL is configured, the APK will show a clear configuration error when connecting.

## Version 1 limits

Version 1 keeps text and browser/native speech input, word lookup, history, avatar playback, and locally bundled SiGML files. Camera recognition, server transcription, and iOS builds are not included. Eight dictionary records currently have no local `.sigml` asset; the app marks missing signs instead of inventing animations. All expected GLOSS examples in `tests/golden.jsonl` need review by an ISL expert.

See [DEPLOY.md](DEPLOY.md) for the single-EC2 container deployment and [INTERVIEW.md](INTERVIEW.md) for architecture decisions and trade-offs.
