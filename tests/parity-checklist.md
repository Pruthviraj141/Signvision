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
- `tests/golden.jsonl` captures the current local-fallback GLOSS for 36 cases. Cases requiring Groq are recorded as unavailable rather than sending test sentences to an external service. Every expected gloss is marked `needs human review`.
- The baseline outputs are not ISL-certified. Do not change backend grammar rules based only on these outputs.

## Acceptance gates

- [x] Web build and TypeScript checks pass.
- [x] Browser layout screenshots are reviewed at 360×800, 412×915, and 1280×800.
- [x] CWASA bridge is checked against the active player API and browser playback passes; Android remains unverified.
- [ ] Android debug APK builds, installs, and passes the requested interaction checks.
- [ ] All eligible golden outputs are compared; every difference is explained and human-reviewed.
- [ ] Only after all gates pass: remove `Application/` and obsolete Expo/RN files.
