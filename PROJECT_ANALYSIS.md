# SignVision: End-to-End Project Analysis and Lightweight Rebuild Proposal

> **Purpose:** A source-grounded reference for understanding the current SignVision repository and evaluating a simpler, more efficient rebuild. This document describes the code as it exists in the checkout, calls out conflicts with older documentation, and separates measurements from estimates and recommendations.

## 1. Executive summary

SignVision is a cross-platform English/Hindi/Marathi-to-Indian-Sign-Language (ISL) assistant with a limited reverse sign-video recognition feature:

1. A React Native/Expo application accepts text or speech.
2. The core FastAPI service normalizes language input, translates supported Indic input to English when needed, extracts meaning, transforms it into ISL-ordered GLOSS tokens, and maps those tokens to SiGML animation assets.
3. The app embeds the University of East Anglia's CWASA avatar player and plays the returned signs one at a time.
4. A separate FastAPI service accepts a short camera recording, extracts MediaPipe hand landmarks, classifies the feature sequence into one of **23 fixed labels**, and returns a fixed English phrase.
5. Single-word lookup also runs in the app against a bundled JSON dictionary, without calling the core API; the resulting animation still needs an online SiGML asset.

The valuable product core is the **NLP-to-GLOSS path plus a verified sign dictionary and avatar playback**. The project already has a reasonable lightweight *algorithmic* path for ordinary English: a small spaCy model and local grammar rules handle covered inputs; a hosted Groq model is intended as a fallback for complex input. However, installation and startup remain heavier than this path requires because the Python environment includes sentence-transformers/ChromaDB, Redis, audio conversion and video inference dependencies, and the frontend includes a MediaPipe package even though its hand-tracking service downloads a different version dynamically from a CDN.

The camera feature is not open-ended sign-language translation. It is a small closed-set gesture classifier, trained according to its metadata on 344 clips across 23 classes. Its deployment code contains useful uncertainty gates, but no signer-independent accuracy report is included. This data/generalization limitation matters more to accuracy than swapping the small classifier for a larger model.

### Highest-priority findings

- **Current implementation differs from several docs:** source uses `en_core_web_sm`, Groq, and local MediaPipe + scikit-learn inference. It does not use a spaCy transformer, NVIDIA GPT-120b, or Gemini for video.
- **Default endpoint fallbacks are reversed in the client:** when environment URLs are absent, `apiService.ts` points the core client at port 8001 and video client at 8000, whereas the services and READMEs define core as 8000 and video as 8001.
- **The in-repo dictionary has three copies:** the Application and backend copies are identical at 1,150 records; `data/sign_language_data.json` differs at 1,149 records. Documentation claiming identical mirrors is not true for this checkout.
- **Measured local footprint:** `Application/node_modules` is 727 MB in this checkout; its installed `@mediapipe` subtree is 41 MB, while current app hand tracking imports MediaPipe from a remote URL. The repo's `to_delete/` directory is 466 MB. These are working-tree measurements, not release artifact sizes.
- **Video memory is not bounded by the 16-frame classifier input:** the service reads the complete upload into bytes, then OpenCV decodes and retains every frame before selecting 16 frames. This creates a significant avoidable peak-memory and latency cost.
- **The small JSON sign dictionary is not the main size problem:** it is about 217 KB per copy. The semantic-search dependency stack and installed JS tree dominate the heavyweight footprint.
- **Do not remove NLP to make the rebuild lighter.** Keep language normalization, semantic analysis, ISL-specific rules, GLOSS construction, and a tested sign-retrieval path. Make expensive/remote reasoning conditional and measurable.

## 2. Evidence, scope, and confidence

### 2.1 Evidence labels

- **Verified:** directly visible in checked-in source, configuration, tests, or files measured during this analysis.
- **Inferred:** follows from the implementation mechanics, but was not profiled in a running production deployment.
- **Recommendation:** a proposed design choice, not a description of current behavior.
- **Estimate:** a calculation from declared dimensions/settings; it is not a measured runtime benchmark.

### 2.2 What was and was not measured

The analysis inspected source and configuration across `Application/`, `backend/`, `video-service/`, `signvision_isl_inference_bundle/`, dictionary/model assets, tests, and major project documents. It measured current checkout directory/file sizes and dictionary record counts. It **did not** start either server, download models, run tests, inspect the contents of local environment/credential files, benchmark CPU/RSS/latency, test S3 connectivity, or establish real-world translation/classification accuracy.

Therefore:

- The 7.5 MB hand-landmarker task asset and 284 KB serialized classifier are measured file sizes, not total process memory.
- The 3.4 MB Chroma HNSW data and 4.1 MB Chroma SQLite file are measured on-disk artifacts; they do not include the embedding model or Python runtime.
- Runtime RSS, cold-start times, CPU load, network response latency, and model download/install size need measurement on target devices/servers before choosing hard capacity limits.
- Any accuracy or speed improvement attributed to the proposed architecture must be confirmed against a golden evaluation corpus and representative devices.

## 3. What the project does

### 3.1 User-facing capabilities

| Capability | Current behavior | Main implementation |
|---|---|---|
| Text-to-sign sentence translation | Sends text plus selected language to the NLP API; shows GLOSS and queues found signs. | `Application/src/components/SearchBar.tsx`, `Application/src/screens/HomeScreen.tsx`, `Application/src/services/apiService.ts`, `backend/app/main.py` |
| Single-word sign lookup | Looks up an exact word, anchor, substring, and fuzzy suggestions locally in the imported JSON dictionary. | `Application/src/services/s3Service.ts`, `Application/src/data/sign_language_data.json` |
| Speech input | Native `expo-speech-recognition` on iOS/Android; Web Speech API in browsers where available; MediaRecorder/backend transcription fallback on web and for some Indic native failures. | `SearchBar.tsx`, `apiService.ts`, `backend/app/main.py` |
| Avatar playback | Loads remote SiGML and drives CWASA in an iframe (web) or React Native WebView (native); supports multiple avatar choices and sequence controls. | `Application/src/components/AvatarWebView.tsx` |
| Word suggestions/history | Local autocomplete; recent searches persist in AsyncStorage. | `s3Service.ts`, `HomeScreen.tsx`, `HistorySheet.tsx` |
| Camera-to-text recognition | Captures about three seconds of video, uploads it, and returns one phrase from a 23-class model or “unclear.” | `CameraTranslateScreen.tsx`, `video-service/main.py`, `signvision_isl_inference_bundle/` |
| Development/diagnostic endpoints | Health, class list, word lookup, semantic search, transcription, and raw NLP routes. | `backend/app/main.py`, `video-service/main.py` |

### 3.2 Important product boundary

The two translation directions have very different scopes:

- **Text/speech → ISL:** open text is converted to a GLOSS sequence, but actual playable coverage is limited by the dictionary and available SiGML assets. The first sentence result is what `HomeScreen` currently displays/plays.
- **ISL video → English:** one short recording is classified as one known phrase/sign. It does not decode arbitrary continuous signing, sentence boundaries, non-manual features, or unrestricted English meaning. Its class list is in `signvision_isl_inference_bundle/models/model_metadata.json`.

The 23-class reverse model is therefore a constrained phrase recognizer, not a general-purpose ISL translator.

## 4. Current architecture and end-to-end flows

### 4.1 Component topology

```mermaid
flowchart LR
  User[User: text, speech, or camera]
  App[Expo React Native app: Android, iOS, Web]
  LocalDict[Bundled JSON dictionary]
  Core[Core FastAPI :8000]
  NLP[spaCy small model + local ISL rules]
  Groq[Groq hosted LLM]
  Multi[Hindi/Marathi detection and translation]
  Retrieval[Word lookup + Chroma semantic retrieval]
  Cache[Optional Redis + in-process caches]
  Video[Video FastAPI :8001]
  MP[OpenCV + MediaPipe landmarks]
  Classifier[Serialized scikit-learn classifier]
  Assets[SiGML XML: S3 and checked-in local subset]
  CWASA[CWASA player in WebView/iframe]

  User --> App
  App -->|word mode| LocalDict
  App -->|sentence and transcription| Core
  Core --> Multi
  Multi -->|Indic translation/frame| Groq
  Multi --> NLP
  NLP -->|complex/ambiguous route| Groq
  NLP --> Retrieval
  Retrieval --> Cache
  Retrieval --> Assets
  LocalDict --> Assets
  App -->|SiGML URL/XML| CWASA
  App -->|short multipart recording| Video
  Video --> MP --> Classifier --> Video
  Video -->|one label/phrase or uncertain| App
```

### 4.2 Text/speech → avatar

1. `App.tsx` mounts `HomeScreen`. The app provides a responsive mobile/desktop layout, search composer, language selection, history, avatar choice, and playback controls.
2. In **word mode**, `s3Service.lookupWord()` checks the local dictionary and returns an S3 URL. No NLP API is needed for this lookup. `HomeScreen` sets the queue and tells `AvatarWebView` to play the URL.
3. In **sentence mode**, `apiService.processSentence()` POSTs JSON to `/process`: `{text, language, use_semantic_fallback}`. The response is a list of per-sentence results containing GLOSS and sign lookup records.
4. The backend checks the Redis translation cache (if enabled), then an in-process lock prevents concurrent duplicate work for the same key within that process. It detects/translates language, invokes `process_text()`, resolves each GLOSS token, and may ask Groq to replace unsupported tokens with safe dictionary alternatives.
5. For a known local `.sigml` filename, the backend rewrites the response URL to its `/sign-assets/{filename}` endpoint; otherwise it preserves the dictionary URL. The repository has 1,214 local `.sigml` files, a subset not necessarily corresponding one-to-one with dictionary entries.
6. `HomeScreen` currently uses the first result (`response.results[0]`), filters out unresolved signs, eagerly fetches all remaining URLs in parallel to warm network caches, and starts sequential playback. Its queue/index refs coordinate animation transitions without depending exclusively on asynchronous React state updates.
7. `AvatarWebView` embeds CWASA in a `WebView` on native and an iframe on web. Its inline HTML loads CWASA CSS/JS and avatar resources from the UEA-hosted CDN. Playback/status messages cross the bridge as JSON. The separate `sigmlCompiler.ts` contains XML-fetch/combination logic, but `HomeScreen` imports `compileSentenceSiGML` without calling it; this compiler is not the current sentence playback path.

**Offline qualification:** word resolution can happen locally, but the selected animation is fetched from S3 unless the backend rewrites it to a local asset. The frontend word-only path does not use the backend's local asset endpoint. Thus “offline dictionary” does not mean offline sign animation.

### 4.3 Speech → text → signs

- **Native:** `expo-speech-recognition` requests microphone/speech permissions, chooses an `en-IN`, `hi-IN`, or `mr-IN` locale, and streams interim/final results. For some Indic cases it also requests persisted recording; if native recognition fails, the recorded URI is sent to `/transcribe`.
- **Web:** the app prefers the browser SpeechRecognition API. Where absent or rejected due to common service/network failures, it records audio via `MediaRecorder` and uploads it to `/transcribe`.
- **Backend transcription:** `SpeechRecognition` calls Google's recognition service. Non-WAV payloads are converted by pydub/FFmpeg; the endpoint returns transcript text, then the frontend submits that text to `/process`. This is a separate network call from transcription.
- The frontend and backend both remove repeated adjacent words/short phrase loops. These are useful for noisy recognition but are duplicated logic.

### 4.4 Camera recording → phrase

1. On web, `CameraTranslateScreen` opens `getUserMedia`, initializes a browser MediaPipe `HandLandmarker`, and runs detection from `requestAnimationFrame`, throttled to around 30 fps. It draws a live landmark overlay. This is **visual feedback only**: those browser landmarks are not sent to the classifier.
2. On native, Expo Camera requests camera access and records a video; client-side MediaPipe inference is not used.
3. A two-second countdown precedes a recording capped at about 3.5 seconds (UI says three seconds). Web uses `MediaRecorder`; native uses `CameraView.recordAsync` and declares a 15 MB maximum.
4. The client POSTs a multipart file to `/api/translate-video`. The client sets `is_mirrored=false`; the service flips frames to align with the trained mirrored convention.
5. The video service reads all upload bytes, writes them to a unique temporary path, and dispatches `predict_video()` using `asyncio.to_thread`.
6. OpenCV decodes the clip. The extractor retains all decoded frames, uniformly samples 16, calculates hand landmarks/features for those samples, and discards the other frames only after the full decode.
7. A loaded MediaPipe HandLandmarker produces, per hand, presence, wrist position, palm scale, 21 wrist-centered/scaled landmark coordinates, and hand distances. The 2-hand feature vector is 154 values per frame; the 16-frame clip is 2,464 values.
8. The serialized classifier produces class probabilities. The engine rejects based on hand coverage, clip length, optional motion threshold, probability threshold, and optional decision margin. The API maps a confident label to a hard-coded English phrase; all rejected output becomes “UNCLEAR SIGN SEQUENCE.”
9. The service removes the temporary video path in `finally`.

### 4.5 NLP and lookup data flow

```mermaid
flowchart TD
  Text[Input text and optional source language]
  Cache[Translation cache / in-process language cache]
  Detect[Indic script and Romanized marker heuristics]
  Offline[Exact offline phrase translations]
  Indic[Single Groq call: translate plus semantic frame]
  Google[Google public translate endpoint fallback]
  Split[Normalize contractions, deduplicate, split sentences]
  Fixed[Exact fixed-expression short circuit]
  Parse[spaCy en_core_web_sm POS, dependency parse, morphology, NER]
  Local[Local deterministic frame and ISL GLOSS rules]
  LLM[Groq JSON semantic extraction for complex English]
  Fallback[Local heuristic extraction if parser/LLM unavailable]
  Gloss[ISL grammar transforms and uppercase GLOSS]
  Lookup[Exact, aliases, morphology, semantic retrieval, fingerspelling]
  Repair[Optional Groq constrained unsupported-sign repair]
  Result[Response with translated text, gloss, and sign URLs]

  Text --> Cache --> Detect
  Detect -->|common phrase| Offline
  Detect -->|Indic / Hinglish| Indic
  Indic -->|failed| Google
  Detect -->|English| Split
  Offline --> Split
  Indic --> Split
  Google --> Split
  Split --> Fixed
  Fixed -->|matched| Result
  Fixed -->|not matched| Parse
  Parse --> Local
  Local -->|covered| Gloss
  Local -->|ambiguous/complex| LLM
  Parse -->|not loaded| Fallback
  LLM -->|failed| Fallback
  Fallback --> Gloss
  Gloss --> Lookup
  Lookup -->|missing tokens| Repair
  Repair --> Lookup
  Lookup --> Result
```

### 4.6 API surface and runtime configuration

| Service | Route | Request / response role |
|---|---|---|
| Core (`backend/app/main.py`) | `GET /` | API name/version and endpoint list. |
| Core | `GET /health` | Dictionary count plus spaCy, semantic-search and cache status; “degraded” currently includes missing/empty Chroma even though Dice fallback exists. |
| Core | `POST /process` | Body `text`, optional `use_semantic_fallback`, optional `language`; response has success/text, original and translated text, detected language, per-sentence GLOSS and sign lookup arrays, optional error and Groq token counts. |
| Core | `POST /process_text` | Similar language/NLP processing, but returns GLOSS without resolving sign assets. |
| Core | `POST /transcribe` | Multipart `file`, optional form language or `lang` query; returns success, text/language or error. Conversion of non-WAV audio uses pydub and system FFmpeg. |
| Core | `GET /lookup/{word}` | One dictionary lookup with optional semantic fallback. |
| Core | `GET /search?query=...&top_k=...` | Semantic/lexical nearest available words. |
| Core | `GET /sign-assets/{filename}` | Serves a filename-safe local SiGML file when present. |
| Video (`video-service/main.py`) | `GET /health` | Engine readiness, class count, thresholds and service metadata. |
| Video | `GET /api/classes` | Runtime list of the 23 supported model classes. |
| Video | `POST /api/translate-video` | Multipart `video`; optional threshold, hand coverage, mirroring, facing mode, margin and motion settings; returns phrase, confidence/uncertainty, gate diagnostics and timing. |

`backend/app/main.py` defines Pydantic response classes for transcription, but most other routes return plain dictionaries without attaching those classes as FastAPI response models. `Application/src/types/index.ts` is handwritten and should be treated as an intended shape, not proof of complete runtime parity.

Configuration evidence:

- `Application/app.json` configures Expo app metadata, iOS microphone/speech descriptions, Android recording permissions and hardware acceleration, bundled assets, and the `expo-speech-recognition` plugin.
- `Application/eas.json` declares development, preview and production EAS profiles. `Application/android/gradle.properties` enables Hermes, React Native's new architecture, AndroidX, hardware-oriented native app settings, and all four React Native architectures. These settings affect build/toolchain size; no APK/AAB size was measured.
- `Application/metro.config.js` adds `.html` as a Metro asset extension. The active avatar is generated as HTML in TypeScript, while the separate HTML player is legacy.
- `Application/tsconfig.json` enables strict TypeScript and JSON imports with aliases.
- `.env.example` documents Groq settings, optional Redis, video thresholds and client URLs. The backend settings default Redis on, while the example template sets it off. Never hard-code API URLs or assume Expo reads a root-level environment file in every build path.
- Both FastAPI applications configure wildcard origins with `allow_credentials=False`, matching the documented CORS constraint. This is permissive for development; production origins should be explicitly scoped if the deployment is public.

## 5. Technologies and dependencies

### 5.1 Frontend

| Technology | Current use | Assessment |
|---|---|---|
| React 19, React Native 0.83, Expo SDK 55 canary | One UI for Android/iOS/web; camera, asset, speech and build integrations. | Main cross-platform weight, but appropriate if all three targets are a requirement. Canary versions increase maintenance/reproducibility risk; measure actual release bundle before considering a platform split. |
| TypeScript 5.9 | Strict typing and frontend contracts. | Retain. Response contracts need better runtime/schema alignment with FastAPI. |
| `expo-camera`, `expo-speech-recognition`, `react-native-webview`, AsyncStorage | Camera capture, native speech, avatar embedding, and local preferences/history. | Core to current functionality. Keep only features the product intends to support. |
| `@mediapipe/tasks-vision` | Declared package dependency. | No direct code import was found; `handTrackingService.ts` dynamically imports MediaPipe JS from jsDelivr and obtains WASM/model from separate remote URLs. The installed package is a likely avoidable 41 MB in this checkout, but verify native/web build requirements before removal. |
| `@expo/ngrok` | Direct dependency with no application-source import found. | Could be an Expo CLI tunnel dependency; verify Expo workflow before treating as removable. |
| `sigmlCompiler.ts` | SiGML fetch/cache/combination helper. | `HomeScreen` imports the compiler but does not call it. CWASA HTML separately implements sequence URL fetching/combining, while current screen playback is sequential URL playback. Simplify only after confirming no external caller. |
| `avatar_player.html` | Legacy CWASA HTML template using the `vhg2020` CDN. | Current `AvatarWebView` generates HTML inline and loads `vhg2026`; the separate HTML file appears unused by current app code. Do not treat it as the active player implementation. |

There are both `Application/package-lock.json` and `Application/pnpm-lock.yaml`. Two lockfiles can produce differing dependency trees; choose one package manager as the canonical install path in a rebuild.

The app's styling uses local React Native components and design tokens, not a large UI component library. `HomeScreen` has separate responsive desktop/tablet and mobile layouts; `CameraTranslateScreen` adapts its camera viewport to device dimensions. `AsyncStorage` persists the selected avatar and up to 30 history items. The app uses `@mediapipe/tasks-vision` only through a dynamic browser import in source, not a static import of the installed package.

### 5.2 Core backend

| Technology | Current use | Weight/role |
|---|---|---|
| FastAPI, Uvicorn, Pydantic, python-dotenv | HTTP API, async request handling, validation/configuration. | Lightweight and appropriate. Most endpoints currently return dictionaries without declared response models; only `/transcribe` declares one. |
| spaCy + `en_core_web_sm` | Tokenization, POS, dependency parsing, lemmas, named entities; loaded globally at module import. | Small English model, not transformer. Core linguistic analysis; preserve unless tests prove an alternative better. No model footprint/RSS was measured. |
| Groq Python SDK | Hosted LLM for Indic translation + semantic-frame extraction, fallback extraction for difficult English, and optional unsupported-sign repair. | Avoids hosting a large local generative model but adds network latency, API dependence, cost/privacy considerations, and retries. The normal covered-English route is designed to avoid an LLM call. |
| SentenceTransformers `all-MiniLM-L6-v2` + ChromaDB | Semantic fallback retrieval across canonical entries and aliases. | Adds embedding inference and a vector store to the default backend environment/startup. Chroma persistence on disk is 7.3 MB here; Python ML dependencies and loaded embedding model cost far more than that index. |
| Redis | Optional cross-request translation-response cache, 7-day TTL, connection pool; fail-open behavior. | Useful for multiple processes/instances; unnecessary for a small single instance given existing in-process caches. Settings default it on, while `.env.example` sets it off. |
| SpeechRecognition, pydub, external FFmpeg | `/transcribe` audio-to-text and conversion. | Only needed for browser/native fallback transcription; optional feature dependencies. |
| `python-multipart` | Multipart audio upload. | Keep while `/transcribe` is retained. |

`backend/requirements.txt` is a backend-oriented manifest, but the root `requirements.txt` also combines NLP, video/MediaPipe, audio, Chroma, Redis, and test dependencies. Maintaining and installing this unified environment defeats some service isolation.

### 5.3 Video inference

| Technology | Current use | Weight/role |
|---|---|---|
| FastAPI/Uvicorn + python-multipart | Video upload API and class/health endpoints. | Small service shell. |
| OpenCV headless | Decode uploaded video and convert frames to RGB. | Video codec/decode cost and frame buffers dominate per-request work. |
| MediaPipe Tasks | Hand landmark detection, up to two hands. | Main model/runtime cost. The `.task` file is 7,819,105 bytes (about 7.5 MiB). |
| NumPy | Landmark feature arrays, frame sampling, probability handling. | Necessary but not a meaningful standalone footprint issue. |
| scikit-learn + joblib | Load/predict with serialized classifier pipeline. | Small saved model: 287,477 bytes. Current metadata says `Baseline_LogReg`; the bundle README instead claims `StandardScaler + RBF-SVM`. The checked-in model's exact estimator was not independently loaded during this analysis. |

`video-service/requirements.txt` is relatively focused. Keep video libraries isolated from the core NLP service if both features remain.

### 5.4 Data, assets, and other folders

- `data/sign_language_data.json`, `backend/data/sign_language_data.json`, and `Application/src/data/sign_language_data.json` hold the canonical-word/anchors/category/`s3_url` mapping. The two latter copies have 1,150 records and are identical; root `data/` has 1,149 and differs.
- `data/Initial-sigml-files/` contains 1,214 XML animation files (measured count). The dataset document describes 1,500+ signs and a compiler script, but there is no corresponding compiler under `scripts/` in this checkout.
- `dataset/` contains 29 JSON files including alphabet partitions, numbers, and HamNoSys-related data, plus a word list. Its relationship to the three runtime dictionaries is not reproducibly wired by a checked-in build script.
- `backend/data/chroma_db/` contains persisted Chroma files, about 7.3 MB total in this checkout.
- `signvision_isl_inference_bundle/models/` contains the 7.5 MiB MediaPipe task asset, 284 KiB classifier, and ~4 KiB metadata.
- `chatbotai/` is a standalone static “AURA” assistant demo using Three.js from CDNs; it is not wired into the SignVision Expo app or either API.
- `feats/Semantic-search/` is an experimental area. `to_delete/` is a 466 MB legacy/archive tree, mostly old test bundle data/models, and is not on the current runtime path.

## 6. NLP architecture in depth

### 6.1 Language detection and translation

`MultilingualService.detect_and_translate()` uses a 500-entry in-process cache and these routes:

1. Exact known English greetings/expressions bypass translation.
2. A hand-maintained offline phrase table maps common Hindi, Hinglish, Marathi, and Romanized Marathi phrases to English; this is phrase lookup, not a general machine-translation model.
3. Devanagari presence, marker-word sets, and a list of Romanized Indic tokens distinguish likely Indic input from English. Marathi Devanagari detection uses the character `ळ` and token marker counts; ambiguous Devanagari defaults to Hindi.
4. Other detected English goes directly to NLP without a translation LLM call.
5. Indic or explicitly non-English input makes one Groq request intended to both translate to English and return a `SemanticFrame`. If that fails, an unauthenticated Google public translation endpoint is attempted. If both fail, the service returns an error rather than parsing raw Devanagari as English.

The translation result can include a pre-extracted semantic frame (Route C), avoiding a second English semantic extraction call. The public translation fallback is a reliability/privacy boundary that should be an explicit product decision, not an invisible implementation detail.

### 6.2 English normalization and sentence segmentation

`preprocess_text()` lowercases and normalizes apostrophe variants, expands a large contraction table, removes repeated adjacent words and repeated two-word loops, splits on punctuation/newlines, strips most punctuation while retaining a question mark, and returns sentence strings. Fixed expressions are checked exactly after this stage. This is deterministic and cheap, but heuristic rules require regression tests for contractions, punctuation, and non-English content.

### 6.3 Semantic frame and routes

`SemanticFrame` carries subject, object, tense, negation, sentence type, normalized verb, adjective, question word, condition data, explicit-time flags, confidence/source, and optional raw GLOSS tokens.

- **Route A — local rule extraction:** If spaCy parsed the sentence and constructions look covered, use POS/dependency relations, morphology and tense cues to build a frame and raw GLOSS. It defers some subordinate and conjoined constructions to the LLM. This is the intended fast, zero-Groq path.
- **Route B — hosted semantic fallback:** For complex/ambiguous English, a prompt containing the sentence, tokens, and POS labels asks Groq for JSON slots and ISL-ordered raw tokens. The response is parsed/sanitized into the frame. A bounded 1,000-entry in-memory cache stores successful LLM extraction.
- **Route C — Indic combined result:** Uses the semantic frame returned with translation, validated as `SemanticFrame`; local extraction/fallback is used if validation fails.
- **Route D — local fallback:** If spaCy is unavailable or extraction/LLM fails, a second extraction path uses spaCy if possible and then hand-coded token/verb/object heuristics. It is intentionally better than no output, but it has less linguistic coverage and can misclassify arbitrary words.

The actual NLP package explicitly loads `en_core_web_sm` in `backend/app/core/nlp_engine.py` and falls back to a small handwritten tokenizer/POS guesser if loading fails. The transformer model cited in older docs is not in the active backend requirements.

### 6.4 ISL grammar and GLOSS construction

`extract_isl_gloss_sequence()`, `apply_isl_rules()`, and `build_gloss_output()` encode the current rule set:

- Remove articles, auxiliaries, fillers, and selected discourse material.
- Lemmatize verbs/nouns where spaCy labels allow it.
- Put explicit time and/or inferred past/future markers first.
- Organize material approximately as time/condition → subject/topic → object/modifiers → adjective → verb → negation → question marker.
- Convert negative forms to `NOT`.
- Move WH-question words toward the final position, and add `Q` to yes/no questions.
- Retain `raw_gloss_tokens` when the semantic extractor supplied them; otherwise assemble tokens from structured slots.

This is a deterministic project-specific grammar approximation, not a complete formal ISL grammar. The text-to-sign path's meaning quality depends on the frame and GLOSS rules, then on whether a matching sign exists. It should be evaluated by fluent ISL reviewers, not only by exact expected-token unit tests.

### 6.5 Sign grounding and fallback behavior

`WordLookupService` loads the backend JSON and builds canonical and alias maps at startup. Lookup order is:

1. Exact canonical token/normalized spelling.
2. Approved anchor/alias.
3. spaCy lemma and conservative English inflection rules.
4. Optional semantic retrieval using Chroma cosine similarity and configured threshold.
5. Structured not-found, with fingerspelling for eligible names, acronyms, single letters, or digits.

For unresolved GLOSS tokens, `_process_and_lookup()` can request dictionary suggestions and ask Groq for constrained substitutions. This can add a second model call on a sentence. Output validation checks that existing supported tokens are preserved and that new tokens are among candidate alternatives, but it still relies on the model to choose a meaning-preserving alternative.

### 6.6 Why this architecture was selected and what it buys

The hybrid design balances:

- **Low latency/cost for common English:** local parsing and fixed rules avoid model calls for supported patterns.
- **Language reach:** one combined hosted request can translate Indic text and extract semantics.
- **Coverage recovery:** semantic retrieval and constrained LLM repair can resolve words outside exact dictionary matches.
- **Fallback behavior:** simple local heuristics allow some use when spaCy or the network model is not available.

The main weakness is not a lack of components, but unevenly specified behavior: hand-maintained language heuristics, duplicated caches, route behavior that depends on whether the spaCy model is installed, broad exceptions in fallback paths, and no clearly documented, current golden benchmark that establishes where local rules are safe.

## 7. Complexity, cost, and bottlenecks

### 7.1 Measured repository footprint

| Item | Measured size/count | Interpretation |
|---|---:|---|
| `Application/` | 755 MB | Includes 727 MB `node_modules`; not a release app size. |
| `Application/node_modules/@mediapipe` | 41 MB | Installed dependency tree; app code dynamically loads MediaPipe from CDN instead of importing the package directly. |
| `Application/node_modules/expo-modules-core` | 350 MB | Large installed package subtree in this checkout; confirm package manager/build output before attributing exact runtime bundle impact. |
| `to_delete/` | 466 MB | Legacy data/archive, not referenced by active app/backend imports. |
| Chroma persisted database | 7.3 MB | Index and SQLite files only, not sentence-transformer model/dependencies. |
| Hand landmark task | 7,819,105 bytes | Main checked-in ML asset for video detection. |
| Classifier | 287,477 bytes | Small compared with MediaPipe asset and runtime libraries. |
| Each runtime JSON dictionary | ~217 KB | Small; copies and data drift are a maintainability issue rather than a serious memory problem. |
| Local SiGML asset count | 1,214 | The runtime dictionary is larger/different in count; exact coverage is not established by count alone. |

### 7.2 CPU and latency

**Verified mechanics, not benchmark claims:**

- English NLP may be local through spaCy, but actual parse cost depends on process/device and is not measured. More importantly, local-route coverage determines whether an LLM request is avoided.
- Groq and external speech recognition/translation introduce network round trips. Groq `call_llm()` uses a 10-second client timeout, minimum two attempts, retries/failover and 0.5-second sleeps; this can dominate tail latency.
- Semantic search encodes each query through SentenceTransformers and then searches Chroma. Backend startup initializes the embedding model and vector collection in the lifespan, even when exact/alias lookup might handle most requests.
- Video inference performs MediaPipe detection on 16 frames per clip; the classifier prediction itself runs on a 2,464-element vector and is likely much cheaper than image decoding/landmark extraction. No timing data was collected.
- In the web camera screen, MediaPipe runs for the live overlay at up to roughly 30 detection attempts per second while recorded video is separately uploaded for server-side inference. It does not save inference work or improve the prediction input.
- Frontend sentence playback concurrently fetches all sign XMLs before starting; that lowers pauses in some conditions but adds up-front network work and memory proportional to queue size.

### 7.3 Memory and upload costs

- **Video full decode:** `extract_video_features()` builds a list of all decoded frames, even though only 16 are analyzed. The upload is also already present as a full `bytes` object in `video-service/main.py`.
- **Estimate:** a 1280×720 BGR frame is 2,764,800 bytes. At 30 fps for 3.5 seconds (~105 decoded frames), retaining raw frames alone is about 290 MB decimal (about 277 MiB), before Python/OpenCV overhead, the original upload bytes, temporary copies, and sampled-frame references. Actual encoded video settings/decoder behavior may reduce or increase this estimate. It is not a measured peak.
- **Web upload limit:** the native client requests a 15 MB cap; the web MediaRecorder path has no explicit file-size cap. The server endpoint does not impose a configured upload-byte cap before reading the full body.
- **Multiple workers:** each backend process can load its own spaCy model, SentenceTransformer and Chroma connection; each video worker process can create its own MediaPipe detector. Increasing Uvicorn workers can therefore multiply model RAM. No production worker configuration was found that resolves this.
- **Avatar:** CWASA scripts, avatar models, SiGML animations and the web MediaPipe model/WASM are remote assets. Cold startup and ongoing playback depend on device GPU/WebGL, CDN availability and network caching, none profiled here.

### 7.4 Redundancy and unnecessary complexity candidates

1. **Multiple caches:** frontend process cache (200), NLP cache (up to 1,000), LLM frame cache (up to 1,000), multilingual cache (500), Redis sentence cache (7 days), and an in-process per-key lock. Keep only caches justified by traffic/deployment; use a clear cache key/version policy.
2. **Vector stack for a modest dictionary:** exact maps, anchors and morphology can be indexed with simple maps; semantic vectors may help, but should be justified by retrieval tests before making sentence-transformers/Chroma a mandatory startup dependency.
3. **Unused/overlapping frontend code:** `sigmlCompiler.ts` is imported but unused by `HomeScreen`; the generated CWASA HTML includes its own sequence compilation/fetch functions; `avatar_player.html` is a separate older template.
4. **MediaPipe duplicated at inference level:** web camera overlay detects hands locally, then server decodes/re-detects the same recorded clip. Keep the overlay only if its user guidance benefit justifies the CPU/GPU and remote WASM/model load.
5. **Overlapping dependency manifests:** root requirements mixes backend and video stacks; backend and video each also have their own manifests. Two JS lockfiles make frontend installs less deterministic.
6. **Legacy breadth:** `chatbotai/`, `to_delete/`, static docs, experiment data, local model bundle and current product app coexist. This is repository breadth; only the static old prototype and archive are clearly off the active app route. Decide ownership/retention before deleting anything.
7. **Weak API contract consistency:** many FastAPI endpoints return untyped dictionaries; TypeScript says `/search` includes `success`, but backend does not return it. Frontend sends `limit`, while backend reads `top_k`. These are maintainability and behavior risks.
8. **Operational mismatches:** frontend default service ports are reversed; environment sample says Redis disabled, settings default to enabled; descriptions of 8000/8001, model family, S3 bucket and translation behavior differ among READMEs.

## 8. Current behavior that should be preserved

The lightweight goal should preserve these user-visible invariants:

- One accessible text/speech input path for English, Hindi, and Marathi.
- NLP remains a first-class pipeline: language normalization, semantic frame, ISL-specific grammar, GLOSS and dictionary grounding.
- Exact sign assets and vetted aliases are preferred over generative/fuzzy guesses.
- A transparent “not found/uncertain” result is preferable to a plausible but unsupported animation or fabricated video translation.
- CWASA remains the signing renderer unless a measured replacement provides equivalent supported SiGML behavior. It is a fragile external bridge; the local Android/iOS app does not bundle a second 3D avatar framework.
- The 23-class camera model, if retained, must be described as closed-set phrase recognition and report uncertainty rather than imply unrestricted ISL translation.
- Native speech bindings and camera permission flows should stay platform-native where current UX depends on them.

## 9. Lightweight alternatives by component

| Component | Current choice | Lighter/simpler option | Benefits | Trade-offs and recommendation |
|---|---|---|---|---|
| UI/runtime | Expo + React Native + web | Keep Expo if Android/iOS/web parity is a real requirement; otherwise a web-first PWA or native Android-first client can avoid a universal runtime. | A narrower target can reduce build tooling and shipped code. | A split platform loses one-codebase reuse and can multiply maintenance. **Retain Expo initially; profile production bundle and remove unused packages first.** |
| English parsing | spaCy `en_core_web_sm` plus local rules | Keep the small model and slim rules; consider a compact UD/ONNX parser only if measured parse cost or deployment size is unacceptable. | Existing model provides tokenization, morphology, dependencies and NER in one library. | Replacing it risks lower syntax/NER coverage; a simpler regex parser does not replace meaningful NLP. **Retain and make load/route behavior observable.** |
| Hosted semantic reasoning | Groq JSON extraction and translation | Keep hosted LLM as conditional fallback; strengthen structured output validation, timeouts, retry budgets and user-visible degradation. Optional domain-tuned local rules for high-frequency phrases. | Avoids hosting a large local LLM; common English remains local. | Network/cost/privacy and provider dependence remain. Running a local generative model is generally much heavier. **Retain conditionally, not as the primary route for all inputs.** |
| Indic translation | Offline phrase table, Groq combined call, public Google fallback | Expand curated common phrase patterns only when supported by evaluation; otherwise use one explicit supported translation provider with documented privacy/error behavior. | Less hidden fallback behavior and easier reliability tracking. | Offline coverage remains limited; a contracted API can add cost and dependency. **Keep the combined translation+semantic extraction design, but make fallback policy explicit.** |
| Semantic retrieval | SentenceTransformers + Chroma | Default to exact/alias indexes, spaCy lemma, normalized token/character n-gram retrieval (e.g. BM25/TF-IDF or RapidFuzz); retain an optional small embedding model only if it measurably improves held-out semantic retrieval. | Less ML runtime/dependency/startup load; deterministic and easy to explain. | Lexical matching misses semantic paraphrases. **Benchmark before removing vectors; do not silently substitute fuzzy string similarity for semantic similarity.** |
| Cache | Multiple process caches + optional Redis | Start with one bounded in-process LRU for translation/LLM results; add Redis only when multi-worker/replica measurements show shared-cache value. | Fewer services and failure paths. | Cache misses repeat across processes; no persistence. **Remove Redis from the minimum deployment, preserve a clean scale-up seam.** |
| Reverse video model | OpenCV + MediaPipe + fixed classifier | Keep server-side inference for local privacy and small model; stream/seek to sampled frames and bound upload/body/frame dimensions. For a strict 23-class offline phone product, evaluate on-device landmark extraction separately. | Prevents full-frame buffering; keeps trained preprocessing consistent. | On-device parity requires model/task packaging and platform-specific validation; native app size/CPU increase. **Retain current server model but fix decode/memory before considering model changes.** |
| Live web landmarks | Remote MediaPipe overlay plus separate backend inference | Remove it if not essential; or reduce camera preview resolution/detection cadence and use only for guidance. Reuse landmarks for prediction only after feature parity is established. | Avoids duplicate compute/download and mismatched CDN versions. | User loses live hand-placement feedback; sharing feature vectors introduces parity/security/versioning obligations. **Treat as UX choice, not an inference requirement.** |
| Speech conversion | Browser/native recognizers + backend SpeechRecognition/pydub/FFmpeg fallback | Prefer native/browser speech APIs where adequate; keep backend transcription as optional fallback package/service. | Fewer backend native/system dependencies and less audio upload. | Browser support/locales differ; native engines vary; no single API works everywhere. **Keep fallback only if compatibility tests demonstrate value.** |
| Avatar | UEA CWASA + inline HTML/WebView/iframe + remote SiGML | Keep current engine and optimize asset fetching/cache; make CDN versions, health/error status and asset availability explicit. | Avoids a risky rewrite of animation semantics and preserves existing assets. | External CDN/network is a reliability and cold-start dependency. A new 3D engine would require a substantial asset/player rewrite. **Retain; do not casually replace.** |
| Dictionary source | Three JSON runtime copies plus partitioned raw data | Establish one authoritative source and generate client/backend artifacts deterministically with a consistency check. | Eliminates drift and makes asset provenance reproducible. | A generation step adds a build operation; this is worthwhile for correctness. **Consolidate source-of-truth, not necessarily runtime packaging.** |
| API topology | Two FastAPI processes plus Expo app | Keep two small services if video inference remains, because OpenCV/MediaPipe can stay isolated from text NLP. Package both with a simple local compose/run command. | Resource isolation, clear dependencies, independent scaling. | Two deployables/ports remain. Merging imports into one process simplifies routing but makes NLP install/startup heavier. **Retain a separate video process; no message broker or service mesh needed.** |

### 9.1 NLP optimization without sacrificing its essential role

1. **Measure route frequency first:** log local vs hosted vs fallback extraction and per-stage latency. If most requests take Route A, focus on reducing startup and semantic-retrieval overhead rather than replacing NLP.
2. **Make local routing deliberate:** define an explicit supported grammar/construction inventory; local rules should only claim high confidence inside that inventory. Route uncovered forms to the semantic LLM.
3. **Use one semantic representation:** treat `SemanticFrame` as the contract from English rules, Indic translation, and LLM fallback. Validate it strictly and keep raw generated GLOSS optional rather than allowing raw tokens and fields to disagree silently.
4. **Avoid repeated model calls:** the combined Indic translation+frame call is a useful optimization. Unsupported-sign repair should run only if a real sign is missing and should have a strict token/call budget.
5. **Reduce default retrieval cost:** build exact/alias maps once. Evaluate lexical retrieval versus the embedding model on held-out synonym/paraphrase queries. Keep vector search only if its recall gain justifies its runtime and operational cost.
6. **Improve tests around meaning, not only token arrays:** add reviewed cases for negation, tense, WH/yes-no questions, conditionals, multi-clause sentences, names, ambiguity, and missing signs. Compare semantic slots and sign coverage as well as exact GLOSS.
7. **Calibrate outputs:** local extraction confidence values and LLM-provided confidence are not presently shown as empirically calibrated probabilities. Do not use them as a user-facing accuracy guarantee without evaluation.

## 10. Proposed lightweight architecture

### 10.1 Recommended stack

**Client**

- Keep Expo + React Native + TypeScript for the currently intended Android, iOS, and web targets.
- Keep native speech recognition, Expo Camera, AsyncStorage, and WebView only for the corresponding features.
- Keep CWASA isolated behind a small bridge component. Use one explicit SiGML fetch/cache path instead of two competing sequence compilers.
- Remove the direct MediaPipe package only after confirming that no generated/native build path requires it; either pin and load a single browser runtime or eliminate the overlay.
- Choose npm or pnpm and commit/use only its lockfile.

**Text/voice API**

- FastAPI + Pydantic request/response schemas.
- spaCy `en_core_web_sm` + a compact, tested ISL rule module.
- A single `SemanticFrame` type and deterministic GLOSS assembly.
- Groq only for complex/uncovered English and combined Indic translation/extraction; tightly bounded retries and clear fallback/error behavior.
- Dictionary exact/alias/morphology retrieval always available. Start with lexical suggestions; make sentence-transformer retrieval an optional module pending evaluation.
- One bounded process-local result cache in a single-instance deployment. Add Redis only for demonstrated multi-instance sharing needs.
- Optional transcription extras isolated from core dependencies.

**Video API (optional feature)**

- Keep a separate FastAPI process with only FastAPI, multipart, OpenCV, MediaPipe, NumPy, scikit-learn and joblib.
- Keep the 23-class classifier and feature contract until a new dataset/model has evidence of better signer-independent performance.
- Enforce upload and duration/resolution/frame limits. Decode only the frame samples needed; do not materialize the whole clip.
- If web landmarks are needed for visible guidance, run at a lower preview cadence/resolution. Do not treat preview detection as model input.

### 10.2 Proposed NLP pipeline

```mermaid
flowchart LR
  Input[Text or transcript]
  Normalize[Normalize Unicode, contractions, punctuation, sentences]
  Language[Explicit language + script/marker detection]
  Known[Curated phrase table]
  Translate[One translation + semantic frame request for Indic]
  Parse[spaCy small English pipeline]
  Rules[Supported local semantic rules]
  LLM[Conditional structured LLM fallback]
  Frame[Validated SemanticFrame]
  Gloss[ISL ordering and GLOSS assembly]
  Ground[Exact, alias, lemma, lexical retrieval]
  Repair[Optional bounded sign repair]
  Output[Typed API response, including unsupported tokens]

  Input --> Normalize --> Language
  Language -->|known phrase| Known --> Frame
  Language -->|Indic unsupported phrase| Translate --> Frame
  Language -->|English| Parse --> Rules
  Rules -->|covered| Frame
  Rules -->|uncovered/ambiguous| LLM --> Frame
  Frame --> Gloss --> Ground
  Ground -->|unresolved sign| Repair --> Ground
  Ground --> Output
```

**Recommended decision rule:** deterministic processing is the normal route, not a fallback. Use the hosted model when the language or syntax actually requires it. Preserve unsupported concepts explicitly rather than inventing signs.

### 10.3 Proposed project structure

```text
SignVision/
├── Application/
│   ├── src/
│   │   ├── components/       # Search, avatar bridge, camera UI, shared controls
│   │   ├── screens/          # Home and camera workflows
│   │   ├── services/         # Typed clients, local dictionary, avatar asset cache
│   │   ├── data/             # Generated dictionary artifact (not manually edited)
│   │   └── types/            # Contracts generated/shared from API schemas
│   └── package.json + one lockfile
├── backend/
│   ├── app/
│   │   ├── api/              # Typed routes
│   │   ├── nlp/              # Language, semantic frame, ISL rules, GLOSS
│   │   ├── dictionary/       # Exact/alias/optional retrieval
│   │   └── services/         # Optional cache and transcription adapters
│   ├── data/                 # Generated dictionary and local asset subset
│   └── requirements.txt     # NLP/API minimum; optional extras split out
├── video-service/            # Optional, isolated video inference dependency set
├── data-source/              # One canonical dictionary/HamNoSys source
├── docs/                     # Current architecture and evaluated decisions only
└── compose.yaml or one dev launcher
```

This is a target, not a requested implementation. The actual rebuild can stay closer to today's layout; the key changes are dependency boundaries, a reproducible dictionary source, typed contracts, and bounded video decoding.

### 10.4 Proposed end-to-end data flow

1. Client sends one typed request with text and language; client configuration explicitly assigns core to `:8000` and video to `:8001`.
2. API normalizes input, checks a small result cache, and detects language.
3. English is parsed locally; supported syntax becomes a validated frame. Uncovered syntax invokes the hosted model once. Indic input uses one translation+frame call, with any fallback policy explicit.
4. The ISL grammar module creates an ordered GLOSS representation and preserves sentence boundaries.
5. Dictionary grounding returns exact sign assets, aliases, and clear missing-sign records; optional semantic retrieval may improve suggestions but never silently overrides strong exact matches.
6. The client fetches the required sign assets with a bounded cache and plays a stable queue through the existing CWASA bridge.
7. Optional camera flow uploads a bounded clip. Server writes it in chunks to a temporary file, validates it, seeks/decodes at most the selected sample frames, extracts features, classifies, applies calibrated rejection rules, and cleans up.
8. Typed responses expose both user result and diagnostics appropriate for UI; errors remain distinct from “recognized uncertainly.”

### 10.5 Performance, accuracy, and scaling strategy

- **Cold start:** load spaCy once per process; do not initialize embedding/vector machinery unless the selected retrieval backend needs it. Load MediaPipe once in the separate video process.
- **Warm text path:** exact/alias map and local parse first; bounded cache for repeated translations. Measure P50/P95 by route, not a single average.
- **Video memory:** stream upload to bounded disk storage; set maximum encoded bytes, dimensions, duration, and decoded frame count. Sample frames directly and release each image after feature extraction.
- **Accuracy:** collect diverse signers, camera positions, lighting, backgrounds, signing rates, and left/right-handedness. Maintain signer-disjoint train/validation/test data. Report class-wise precision/recall, confusion matrix, coverage vs abstention, and calibration, not just training accuracy.
- **Generalization:** retain abstention/“unclear” behavior. The current model metadata itself warns that cross-validation reflects recording consistency and unseen-signer generalization is unknown.
- **Scale-out:** scale the CPU-heavy video process separately from NLP. Add Redis only when horizontal replicas need shared cache state. Do not add a queue until request throughput or long-running async workloads justify it.
- **Observability:** stage timing for normalize/parse/LLM/retrieval, video decode/landmark/classifier, response size, rejection reason and cache status. Avoid recording raw audio/video/text by default; redact logs and keep retention policy explicit.
- **Remote assets:** version/pin CWASA scripts, MediaPipe JS/WASM/model URLs, and S3 asset IDs; report CDN/load failure separately from translation failure.

## 11. Practical current-vs-proposed comparison

| Area | Current | Proposed minimum |
|---|---|---|
| Core NLP | spaCy small + deterministic extraction + Groq fallback; multilingual heuristics and caches. | Keep the NLP behavior, centralize semantic frame/rules, make fallback boundaries testable, and expose route/latency metrics. |
| Semantic retrieval | SentenceTransformers + Chroma initialized by default, Dice fallback. | Exact/alias/lemma first; lexical retrieval baseline; optional embeddings only if evaluation proves a meaningful semantic recall benefit. |
| Cache/deployment | Redis enabled in settings by default, sample env disabled; several memory caches and local locks. | One bounded local cache for single instance; shared Redis only when multiple replicas justify it. |
| Audio | Native/browser speech plus backend Google SpeechRecognition and pydub/FFmpeg fallback. | Keep platform recognition; isolate optional server transcription dependencies and retain only if compatibility evidence supports it. |
| Video | Whole upload buffered; all frames decoded/retained; 16 processed; optional browser landmark detection separately. | Bound the upload and decode window; process only sampled frames; optional low-cost preview separate from inference. |
| Video accuracy | 23 closed-set classes; metadata cites 344 clips; no included generalization report. | Same model until expanded/evaluated signer-diverse data; calibrated abstention and class-wise evaluation before claims. |
| Avatar | CWASA remote CDN + WebView/iframe; local subset and public S3 assets; multiple sequence paths. | Retain CWASA; unify asset prefetch/sequence handling, pin/version external assets, maintain a single bridge. |
| Dictionary | Three runtime JSON copies with root copy drift; raw partitions and assets are not reproducibly built in repo. | One canonical data source plus deterministic generated client/backend data and consistency validation. |
| Frontend dependency/install | Expo/React Native for all targets, canary versions, two lockfiles and 41 MB MediaPipe dependency tree. | Keep cross-platform app, pick one lockfile, remove only proven-unused dependencies and profile release bundles. |
| Service topology | Two FastAPI services, separate requirements, root umbrella Python requirements. | Keep API/video runtime isolation; install minimum requirements independently; simple dev orchestration. |
| Reliability | Docs/config route mismatches, many dict responses and remote-service fallback layers. | Explicit endpoint config, shared typed contracts, structured failure states, bounded retries, and accurate operational docs. |

**Expected improvement direction, not quantified:** the most defensible early reductions are Python installation/startup cost from making vector search and transcription optional, frontend install/bundle cost from resolving the unused MediaPipe package and duplicate lockfiles, video peak memory from streaming/selective decoding, and tail latency from controlled LLM retries. No percentage or millisecond claims are justified without before/after benchmarks.

## 12. Verified discrepancies and risks in current checkout

These are useful to resolve before any rebuild because they can distort requirements:

1. **Service routing defaults:** `Application/src/services/apiService.ts` uses core `:8001` for native development and video `:8000`; the backend code and service docs define core `:8000`, video `:8001`. Explicit `EXPO_PUBLIC_*` values can mask this.
2. **Model/provider docs stale:** active backend imports Groq and loads `en_core_web_sm`. Video imports `SignVisionInferenceEngine`, MediaPipe and scikit-learn. Old `docs/PROJECT_INFO.md` and `backend/backend_info.md` describe transformer spaCy/NVIDIA; old project docs describe Gemini video.
3. **Video model identity conflict:** metadata says `Baseline_LogReg`; bundle README says RBF-SVM. Verify the estimator from the artifact and update model documentation before changing the classifier pipeline.
4. **Dictionary source drift:** root data has 1,149 entries; frontend/backend copies have 1,150, and only frontend/backend copies compare equal. `data/data_info.md` says mirrors must be identical, but current repository does not meet that invariant.
5. **Asset naming and hosting drift:** actual JSON URLs use the `signvision-data-741452524968-bucket` host; some READMEs mention a different `signvision-085587597556` bucket. Cloud reachability was not tested.
6. **Retrieval request mismatch:** frontend `/search` sends query parameter `limit`; backend reads `top_k` and defaults to 5. Frontend `SearchResponse` expects `success`, which backend does not return.
7. **Local and external asset behavior differs:** sentence API may rewrite matching local file URLs; local word-mode dictionary uses its stored S3 URL. Count alone does not establish that all 1,150 records have playable local files or live S3 assets.
8. **Semantic search health/status:** backend `/health` reports degraded when Chroma is absent/empty, despite an implemented Dice fallback. The health contract conflates optional semantic retrieval with core NLP readiness.
9. **Transcription optionality:** root requirements include Google GenAI though no current video-service import uses it; audio conversion requires an external FFmpeg executable. These should be categorized as optional and validated per supported deployment.
10. **Data/video generalization:** the video metadata records 344 clips, 23 classes, and a limitation that cross-validation does not establish unseen-signer performance. No metric artifact was found to substantiate public accuracy claims.

## 13. Testing and evaluation evidence in repository

The repository includes:

- Core backend tests for API endpoints, cache behavior, Groq key failover, hybrid NLP, multilingual handling, golden GLOSS cases, semantic preservation, transcription, and SiGML compilation (`backend/tests/`).
- A small top-level `backend/test_main.py`.
- Video API tests for health, class list, labels, invalid/empty uploads, blank-frame uncertainty, and optionally a confident sample clip (`video-service/test_video_service.py`).
- Video regression tests for feature parity and mirrored-camera behavior (`video-service/test_regression_parity.py`).
- A bundle smoke test that checks classifier load, feature dimensions, synthetic prediction, uncertainty behavior, and rolling-buffer behavior (`signvision_isl_inference_bundle/smoke_test.py`).

Some video regression tests refer to local training clips under `/home/pruthvi/Documents/test/data/raw`; those clips are not in the repository snapshot, so these checks are environment-dependent. The tests validate useful contracts, but they do not establish population-level signer generalization or a current p95 latency/RSS budget.

## 14. Decisions to settle before implementation

1. Is web a first-class release target, or is mobile the primary product? Keep Expo unless a target is intentionally removed.
2. Is reverse video support expected to recognize only the existing 23 labels, or is the product goal unrestricted continuous ISL translation? Those are very different data/model programs.
3. Is backend speech-to-text fallback required on all target browsers/devices? This determines whether SpeechRecognition, pydub and system FFmpeg remain.
4. Does measured semantic retrieval improve dictionary grounding enough to justify an embedding model and Chroma? Run a representative query evaluation before deciding.
5. Which dictionary file is authoritative, and what is the supported source/provenance for SiGML and HamNoSys records?
6. Should Indic fallback translation use a public endpoint, a provider-backed API, curated offline phrases, or fail clearly? Decide based on privacy, availability, language quality, and cost.
7. What are acceptable bounds for frontend bundle/install size, API cold start, text P95, video P95, per-request memory and uncertainty rate? Define before claiming “lightweight.”
8. Which external assets may be loaded from CDNs, and what fallback/offline behavior is required for CWASA and MediaPipe preview?

## 15. Source map

Key implementation files for future discussions:

- Frontend entry and composition: [Application/App.tsx](Application/App.tsx), [Application/src/screens/HomeScreen.tsx](Application/src/screens/HomeScreen.tsx), [Application/src/screens/CameraTranslateScreen.tsx](Application/src/screens/CameraTranslateScreen.tsx)
- Frontend services/components/contracts: [Application/src/services/apiService.ts](Application/src/services/apiService.ts), [Application/src/services/s3Service.ts](Application/src/services/s3Service.ts), [Application/src/services/handTrackingService.ts](Application/src/services/handTrackingService.ts), [Application/src/services/sigmlCompiler.ts](Application/src/services/sigmlCompiler.ts), [Application/src/components/AvatarWebView.tsx](Application/src/components/AvatarWebView.tsx), [Application/src/types/index.ts](Application/src/types/index.ts)
- Core API and NLP: [backend/app/main.py](backend/app/main.py), [backend/app/core/nlp_engine.py](backend/app/core/nlp_engine.py), [backend/app/core/config.py](backend/app/core/config.py), [backend/app/services/multilingual_service.py](backend/app/services/multilingual_service.py), [backend/app/services/word_lookup.py](backend/app/services/word_lookup.py), [backend/app/services/semantic_search.py](backend/app/services/semantic_search.py), [backend/app/services/translation_cache.py](backend/app/services/translation_cache.py)
- Video and model inference: [video-service/main.py](video-service/main.py), [signvision_isl_inference_bundle/inference.py](signvision_isl_inference_bundle/inference.py), [signvision_isl_inference_bundle/src/landmark_features.py](signvision_isl_inference_bundle/src/landmark_features.py), [signvision_isl_inference_bundle/models/model_metadata.json](signvision_isl_inference_bundle/models/model_metadata.json)
- Data/config/tests: [data/sign_language_data.json](data/sign_language_data.json), [Application/src/data/sign_language_data.json](Application/src/data/sign_language_data.json), [backend/data/sign_language_data.json](backend/data/sign_language_data.json), [Application/package.json](Application/package.json), [requirements.txt](requirements.txt), [backend/requirements.txt](backend/requirements.txt), [video-service/requirements.txt](video-service/requirements.txt), [backend/tests/](backend/tests/), [video-service/test_video_service.py](video-service/test_video_service.py), [video-service/test_regression_parity.py](video-service/test_regression_parity.py)

---

**Bottom line:** preserve the NLP and avatar pipeline; make expensive retrieval and transcription optional until measured; correct the service/data contracts; bound video upload and decoding; and invest in signer-diverse evaluation before treating the reverse model as general ISL translation. This is the simplest path to a genuinely lighter, smoother, more reliable project without discarding its essential capability.
