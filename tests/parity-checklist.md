# Vite + Capacitor parity checklist

## Baseline observations

- The current Expo app supports sentence translation in English, Hindi, and Marathi; word lookup; dictionary suggestions; browser speech recognition; and native Android speech recognition.
- Browser speech recognition currently submits the final transcript automatically. The replacement intentionally keeps the editable transcript in the composer until the user sends it.
- The sentence pipeline flattens signs from every API sentence result into one playback queue. Browser QA confirmed a two-sentence English input produced and completed one five-sign queue.
- The Vite avatar is a local iframe using the VHG 2026 CDN engine. The client fetches each local SiGML file and sends its XML text to `CWASA.playSiGMLText(text, 0)`, avoiding cross-origin SiGML requests. Browser QA completed all five signs from a two-sentence translation.
- The original `AvatarWebView.tsx` uses `CWASA.playSiGMLText(text, 0)`, `CWASA.stopSiGML(0)`, and `avPanels[0].suspendPlay()` / `resumePlay()`. Avatar selection changes the hidden `.menuAv` select.
- The active Expo UI persists search history and avatar selection with AsyncStorage. The Vite replacement uses Capacitor Preferences for history, avatar, and theme. The source also contains an older `avatar_player.html` that uses VHG 2020 and does not match the active inline player.
- The app has an avatar chooser and speed state, but the active CWASA bridge does not handle the `speed` message. The replacement will omit speed controls unless a supported CWASA API is verified.
- The previous deployment pass intentionally removed camera controls and server transcription. Camera recognition remains a version-2 feature.
- `Application/src/components/Header.tsx` currently labels the product “Vani Mudra”, while Expo metadata names it “SignVision”. The replacement uses the requested SignVision name.

## User feature parity

| Feature | Baseline | Vite + Capacitor |
|---|---|---|
| English/Hindi/Marathi language selection and sentence translation | Present | English browser translation smoke-tested; Hindi/Marathi browser flows pending |
| All translated sentences played in order | Present in source; device behavior unverified | Browser test completed all five signs from two sentences; Android pending |
| Word lookup and suggestions | Present | Local autocomplete suggestions observed; lookup playback pending |
| Editable text and speech transcript before sending | Speech currently auto-submits | Editable composer implemented; speech transcript flow pending |
| Browser speech and native Android speech with clear errors | Present in source | Browser recognition started and stopped; transcript capture and Android permissions pending |
| CWASA iframe, avatar selection, and visible ready/playing/finished/error status | Present in source; depends on CDN | Browser verified ready, signing, and sequence-complete; avatar switching and Android pending |
| Pause, resume, replay, previous, and next playback controls | Present in source | Rendered; individual interactions pending |
| History capped at 30 entries and persistent settings | History/avatar use AsyncStorage; settings parity to implement | History dialog and stored entries rendered; 30-item cap and settings persistence pending |
| Missing signs shown rather than silently removed | Existing UI does not clearly preserve all missing tokens | Pending |
| Responsive phone and desktop layouts, accessible controls, themes | Partial existing styling | Screens inspected at 360×800, 412×915, and 1280×800; interaction/accessibility audit pending |
| Android back handling, keyboard behavior, and microphone permission | Expo implementation | Pending |

## Baseline test and golden results

- Backend tests in the repository `.venv` (Python 3.14.11, spaCy 3.8.16, `en_core_web_sm` loaded): 122 passed, 3 failed, and 13 skipped. The failures are the existing semicolon/newline sentence split expectation and two semantic-preservation tests whose sign-asset assertions require the missing `HELP` mapping. All 13 skipped tests are in `backend/tests/test_transcribe.py`; server-side transcription is intentionally disabled for deployment v1.
- The 36-case golden runner completed against the local API with 7-second spacing to stay within the 10-request/60-second limit: 33 responses succeeded, 3 failed, 11 matched the saved baseline, 22 differed, and 3 had no baseline. The saved baseline was captured on the lightweight fallback; this run had `en_core_web_sm` loaded, so differences are model-route changes, not a GLOSS-accuracy certification. All expected glosses remain marked `needs human review`.
- Changed outputs (saved baseline → current model-backed output):

  | Case | Input | Baseline → current | Observed change; human review required |
  |---|---|---|---|
  | 02 | I do not like coffee. | `I LIKE NOT NOT` → `I COFFEE LIKE NOT` | Restored object; removed duplicate negation. |
  | 03 | She bought a new book yesterday. | `YESTERDAY SHE NEW BOUGHT` → `YESTERDAY SHE BOOK NEW BUY` | Restored BOOK; normalized BOUGHT to BUY. |
  | 05 | Are you coming home? | `YOU HOME COMING Q` → `YOU HOME COME Q` | Normalized verb form. |
  | 06 | Where is the nearest hospital? | `NEAREST HOSPITAL WHERE` → `HOSPITAL NEAR WHERE` | Changed adjective form and token order. |
  | 07 | Why did Rahul call me? | `YESTERDAY RAHUL ME CALL WHY` → `RAHUL I CALL WHY` | Removed unsupported time marker; changed ME to I. |
  | 08 | Please help my brother. | `I BROTHER` → `I BROTHER HELP` | Restored HELP. |
  | 09 | The children are playing outside. | `CHILDREN OUTSIDE PLAYING` → `CHILD OUTSIDE PLAY` | Normalized noun and verb forms. |
  | 10 | I was not feeling well. | `YESTERDAY I FEELING NOT NOT` → `I FEEL NOT` | Removed duplicate negation/time marker; normalized FEELING and dropped WELL. |
  | 11 | If it rains, we will stay home. | `FUTURE IT RAINS` → `IT RAIN WE HOME STAY` | Added the consequence clause, normalized RAINS, and removed FUTURE marker. |
  | 12 | Can you read this letter? | `YOU LETTER READ Q` → `YOU THIS LETTER READ Q` | Restored THIS. |
  | 13 | My name is Asha. | `I NAME MY` → `I NAME ASHA` | Replaced MY with the proper name. |
  | 14 | Asha lives in Pune. | `ASHA IN LIVES` → `ASHA IN PUNE LIVE` | Restored PUNE; normalized LIVES to LIVE. |
  | 15 | I am eating. You are reading. | `I EATING` / `YOU READING` → `I EAT` / `YOU READ` | Preserved both results; normalized both verbs. |
  | 16 | He came home, but I was sleeping. | `YESTERDAY HE HOME CAME` → `BUT HE I HOME COME SLEEP` | Added the second clause; dropped YESTERDAY, changed token order, and normalized verb forms. |
  | 17 | Do not open the door. | `NOT DOOR OPEN NOT Q` → `DOOR OPEN NOT` | Removed duplicate negation and question marker. |
  | 18 | Have you eaten food? | `YOU FOOD EATEN Q` → `YOU FOOD EAT Q` | Normalized EATEN to EAT. |
  | 20 | Good morning, how are you? | `YOU MORNING GOOD HOW` → `MORNING YOU GOOD HOW` | Changed token order. |
  | 24 | क्या आपने खाना खाया? | `YOU FOOD EATEN Q` → `YOU FOOD EAT Q` | Normalized EATEN to EAT. |
  | 29 | तुम्ही जेवण केले का? | `YOU FOOD EATEN Q` → `YOU FOOD EAT Q` | Normalized EATEN to EAT. |
  | 31 | I have three books. | `I BOOKS THREE` → `I THREE BOOK` | Normalized BOOKS to BOOK and changed order. |
  | 33 | Asha bought twelve apples yesterday. | `YESTERDAY ASHA TWELVE BOUGHT` → `YESTERDAY ASHA TWELVE APPLE BUY` | Restored APPLE; normalized BOUGHT to BUY. |
  | 34 | If it rains tomorrow, we will stay home. | `TOMORROW IT RAINS` → `IT RAIN WE HOME STAY` | Added the consequence clause but lost TOMORROW; review carefully. |
- Cases 26 and 35 (the repeated Hindi name) and 36 (Marathi negation/number) returned unsuccessful responses with empty glosses; their saved baselines were unavailable without Groq. The runner now prints any response error for follow-up diagnosis.
- The baseline outputs are not ISL-certified. Do not change backend grammar rules based only on these outputs.

## Acceptance gates

- [x] Web build and TypeScript checks pass.
- [x] Browser layout screenshots are reviewed at 360×800, 412×915, and 1280×800.
- [x] CWASA bridge is checked against the active player API and browser playback passes; Android remains unverified.
- [ ] GitHub Actions built the debug APK (6,328,497 bytes); device installation and the requested interaction checks remain unverified.
- [ ] Golden outputs and differences are documented; ISL expert review is still required, and three language cases failed.
- [ ] Only after all gates pass: remove `Application/` and obsolete Expo/RN files.

## Verification blockers

- Local API health, one English `/api/process` request, and `/signs/apple.sigml` returned successfully through the Vite proxy; the browser completed a five-sign queue with no SiGML CORS fetch.
- The production web build measured 418.88 kB JavaScript (97.07 kB gzip) and 11.80 kB CSS. The app bundle contains 1,207 local SiGML files (515,826 bytes); eight dictionary entries have no matching file: `TWELVE`, `ANOTHER`, `DO NOT LIKE`, `UNDERSTAND (NOT)`, `HOW LONG?` (asset name `howlong`), `LIVE`, `MARRIAGE`, and `RIGHT-> THE` (expected `right->_the.sigml`).
- GitHub Actions run [51742428780](https://github.com/Pruthviraj141/Signvision/actions/runs/51742428780) built and uploaded the debug APK; its measured file size is 6,328,497 bytes. The build had no deployed `VITE_API_URL`, so configure that repository variable and rebuild after deployment before expecting API requests to work in Android.
- Docker image/Compose tests, container memory, startup/latency benchmarks, and Redis-down behavior were not run because no Docker daemon is available. Compose configuration also encounters a malformed pre-existing root `.env`; that file was left untouched.
- The browser speech service started and stopped, but no microphone transcript was captured in this run. Android installation, microphone permission, rotation, back-button, and offline behavior remain unverified.
