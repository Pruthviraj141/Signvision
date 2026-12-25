import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lookupWordApi, processSentence, resolveSignUrl, type ProcessResponse } from './lib/api';
import { autocomplete, getWordCount } from './lib/dictionary';
import { readPreference, writePreference } from './lib/storage';
import { startSpeechRecognition, type SpeechSession } from './lib/speech';
import VideoToEnglish from './features/video/VideoToEnglish';
import './App.css';

type Language = 'en' | 'hi' | 'mr';
type Mode = 'sentence' | 'word';
type FeatureMode = 'text' | 'video';
type Theme = 'dark' | 'light';
type Avatar = 'luna' | 'marc' | 'anna' | 'francoise' | 'siggi';
type SignItem = { word: string; url: string; tokenIndex: number };
type HistoryEntry = {
  id: string;
  text: string;
  language: Language;
  mode: Mode;
  timestamp: number;
  signCount: number;
  found: boolean;
};

const HISTORY_KEY = 'signvision.history';
const AVATAR_KEY = 'signvision.avatar';
const THEME_KEY = 'signvision.theme';
const AVATARS: Avatar[] = ['luna', 'marc', 'anna', 'francoise', 'siggi'];
const LANGUAGE_LOCALES: Record<Language, string> = {
  en: 'en-IN',
  hi: 'hi-IN',
  mr: 'mr-IN',
};
const MAX_HISTORY = 30;

function isAvatar(value: unknown): value is Avatar {
  return typeof value === 'string' && AVATARS.includes(value as Avatar);
}

function readMessage(data: unknown): Record<string, unknown> | null {
  if (typeof data === 'string') {
    try {
      const parsed: unknown = JSON.parse(data);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return data && typeof data === 'object' ? data as Record<string, unknown> : null;
}

export default function App() {
  const [text, setText] = useState('');
  const [language, setLanguage] = useState<Language>('en');
  const [mode, setMode] = useState<Mode>('sentence');
  const [featureMode, setFeatureMode] = useState<FeatureMode>('text');
  const [theme, setTheme] = useState<Theme>('dark');
  const [avatar, setAvatar] = useState<Avatar>('luna');
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [gloss, setGloss] = useState<string[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [queue, setQueue] = useState<SignItem[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [status, setStatus] = useState('Loading avatar…');
  const [error, setError] = useState('');
  const [translation, setTranslation] = useState('');
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [avatarReady, setAvatarReady] = useState(false);
  const [avatarLoadKey, setAvatarLoadKey] = useState(0);
  const [paused, setPaused] = useState(false);
  const [completionCount, setCompletionCount] = useState(0);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const queueRef = useRef<SignItem[]>([]);
  const queueIndexRef = useRef(-1);
  const queueGenerationRef = useRef(0);
  const playRequestRef = useRef(0);
  const signTextRequestsRef = useRef(new Map<string, Promise<string>>());
  const avatarReadyRef = useRef(false);
  const pendingQueueRef = useRef<SignItem[] | null>(null);
  const sessionRef = useRef<SpeechSession | null>(null);
  const requestIdRef = useRef(0);
  const modalOpenRef = useRef(false);

  const currentSign = queue[queueIndex]?.word ?? '';
  const suggestionsForInput = useMemo(() => autocomplete(text), [text]);

  const postAvatarMessage = useCallback((message: Record<string, unknown>) => {
    iframeRef.current?.contentWindow?.postMessage(JSON.stringify(message), window.location.origin);
  }, []);

  const loadSignText = useCallback((url: string) => {
    const requests = signTextRequestsRef.current;
    const existing = requests.get(url);
    if (existing) return existing;

    let request: Promise<string>;
    request = fetch(url)
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then(xmlText => {
        if (!xmlText.trim()) throw new Error('The sign file is empty.');
        return xmlText;
      })
      .catch(error => {
        if (requests.get(url) === request) requests.delete(url);
        throw error;
      });
    requests.set(url, request);
    return request;
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const [savedHistory, savedAvatar, savedTheme] = await Promise.all([
        readPreference<HistoryEntry[]>(HISTORY_KEY, []),
        readPreference<string>(AVATAR_KEY, 'luna'),
        readPreference<string>(THEME_KEY, 'dark'),
      ]);
      if (!active) return;
      setHistory(Array.isArray(savedHistory) ? savedHistory.slice(0, MAX_HISTORY) : []);
      if (isAvatar(savedAvatar)) setAvatar(savedAvatar);
      if (savedTheme === 'light' || savedTheme === 'dark') setTheme(savedTheme);
    })();
    return () => {
      active = false;
      void sessionRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    modalOpenRef.current = showHistory || showSettings;
  }, [showHistory, showSettings]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const listener = CapacitorApp.addListener('backButton', () => {
      if (modalOpenRef.current) {
        setShowHistory(false);
        setShowSettings(false);
      } else {
        void CapacitorApp.exitApp();
      }
    });
    return () => {
      void listener.then(handle => handle.remove());
    };
  }, []);

  useEffect(() => {
    if (avatarReady && avatar !== 'luna') postAvatarMessage({ type: 'changeAvatar', avatar });
  }, [avatar, avatarReady, postAvatarMessage]);

  const saveHistoryEntry = useCallback(async (entry: Omit<HistoryEntry, 'id' | 'timestamp'>) => {
    const next = [
      { ...entry, id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, timestamp: Date.now() },
      ...history,
    ].slice(0, MAX_HISTORY);
    setHistory(next);
    await writePreference(HISTORY_KEY, next);
  }, [history]);

  const playAt = useCallback(async (index: number) => {
    const item = queueRef.current[index];
    if (!item) return;
    const playRequest = ++playRequestRef.current;
    queueIndexRef.current = index;
    setQueueIndex(index);
    setPaused(false);
    setStatus(`Loading ${item.word}…`);
    setError('');
    try {
      const xmlText = await loadSignText(item.url);
      if (playRequest !== playRequestRef.current || queueRef.current[index] !== item) return;
      postAvatarMessage({ type: 'play', xmlText, word: item.word });
    } catch {
      if (playRequest !== playRequestRef.current || queueRef.current[index] !== item) return;
      setError(`Could not load the sign for “${item.word}”. Check the connection and retry.`);
      setStatus('Sign file unavailable');
    }
  }, [loadSignText, postAvatarMessage]);

  const startQueue = useCallback(async (items: SignItem[]) => {
    const queueGeneration = ++queueGenerationRef.current;
    playRequestRef.current += 1;
    signTextRequestsRef.current.clear();
    queueRef.current = items;
    queueIndexRef.current = -1;
    setQueue(items);
    setQueueIndex(-1);
    if (!items.length) {
      setStatus('No playable signs');
      return;
    }
    if (!avatarReadyRef.current) {
      pendingQueueRef.current = items;
      setStatus('Waiting for avatar…');
      return;
    }

    setStatus('Loading sign files…');
    let cursor = 0;
    let firstStarted = false;
    const worker = async () => {
      while (cursor < items.length && queueGeneration === queueGenerationRef.current) {
        const index = cursor++;
        try {
          await loadSignText(items[index].url);
          if (queueGeneration !== queueGenerationRef.current || queueRef.current !== items) return;
          if (index === 0 && !firstStarted) {
            firstStarted = true;
            void playAt(0);
          }
        } catch {
          if (queueGeneration !== queueGenerationRef.current || queueRef.current !== items) return;
          if (index === 0) {
            setError(`Could not load the sign for “${items[index].word}”. Check the connection and retry.`);
            setStatus('Sign file unavailable');
          }
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  }, [loadSignText, playAt]);

  const handleProcessResponse = useCallback(async (
    input: string,
    response: ProcessResponse,
    selectedMode: Mode,
    selectedLanguage: Language,
  ) => {
    if (!response.success || response.results.length === 0) {
      throw new Error(response.error || 'No translation was returned.');
    }
    const tokens = response.results.flatMap(result => result.gloss.gloss);
    const signs: SignItem[] = [];
    const unresolved: string[] = [];
    let tokenIndex = 0;
    for (const result of response.results) {
      for (const sign of result.signs) {
        if (sign.found && sign.s3_url) {
          signs.push({
            word: sign.word,
            url: resolveSignUrl(sign.s3_url),
            tokenIndex,
          });
        } else {
          unresolved.push(sign.original_query || sign.word);
        }
        tokenIndex += 1;
      }
    }
    setGloss(tokens);
    setMissing(unresolved);
    setSuggestions([...new Set(response.results.flatMap(result => result.signs.flatMap(sign => sign.similar_words ?? [])))].slice(0, 6));
    setTranslation(
      response.translated_text && response.translated_text.trim().toLowerCase() !== input.trim().toLowerCase()
        ? response.translated_text
        : '',
    );
    if (!signs.length) throw new Error('No matching local sign files were found for this input.');
    await saveHistoryEntry({
      text: input,
      language: selectedLanguage,
      mode: selectedMode,
      signCount: signs.length,
      found: unresolved.length === 0,
    });
    await startQueue(signs);
  }, [saveHistoryEntry, startQueue]);

  const submit = useCallback(async (value = text, selectedMode = mode, selectedLanguage = language) => {
    const input = value.trim();
    if (!input) {
      setError('Enter a word or sentence first.');
      return;
    }
    if (input.length > 500) {
      setError('Please keep the input to 500 characters or fewer.');
      return;
    }
    const requestId = ++requestIdRef.current;
    queueGenerationRef.current += 1;
    playRequestRef.current += 1;
    setBusy(true);
    setError('');
    setTranslation('');
    setMissing([]);
    setSuggestions([]);
    setGloss([]);
    setStatus('Processing…');
    postAvatarMessage({ type: 'stop' });
    try {
      if (selectedMode === 'word') {
        const response = await lookupWordApi(input);
        if (requestId !== requestIdRef.current) return;
        if (!response.found || !response.s3_url) {
          const localMatches = autocomplete(input);
          setSuggestions(response.similar_words?.length ? response.similar_words : localMatches);
          throw new Error(`“${input}” is not available in the local sign dictionary.`);
        }
        const entry: SignItem = {
          word: response.word,
          url: response.s3_url,
          tokenIndex: 0,
        };
        setGloss([response.word]);
        await saveHistoryEntry({ text: input, language: selectedLanguage, mode: selectedMode, signCount: 1, found: true });
        await startQueue([entry]);
      } else {
        const response = await processSentence(input, selectedLanguage);
        if (requestId !== requestIdRef.current) return;
        await handleProcessResponse(input, response, selectedMode, selectedLanguage);
      }
    } catch (caught) {
      if (requestId !== requestIdRef.current) return;
      const message = caught instanceof Error ? caught.message : 'The request could not be completed.';
      setError(message);
      setStatus('Needs attention');
      await saveHistoryEntry({ text: input, language: selectedLanguage, mode: selectedMode, signCount: 0, found: false });
    } finally {
      if (requestId === requestIdRef.current) setBusy(false);
    }
  }, [handleProcessResponse, language, mode, postAvatarMessage, saveHistoryEntry, startQueue, text]);

  const stopPlayback = useCallback(() => {
    queueGenerationRef.current += 1;
    playRequestRef.current += 1;
    postAvatarMessage({ type: 'stop' });
    setPaused(false);
    setStatus('Stopped');
    queueIndexRef.current = -1;
    setQueueIndex(-1);
  }, [postAvatarMessage]);

  const handlePlayerMessage = useCallback((event: MessageEvent) => {
    if (event.source !== iframeRef.current?.contentWindow) return;
    const message = readMessage(event.data);
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'ready') {
      avatarReadyRef.current = true;
      setAvatarReady(true);
      setStatus('Avatar ready');
      const pending = pendingQueueRef.current;
      if (pending) {
        pendingQueueRef.current = null;
        void startQueue(pending);
      }
    } else if (message.type === 'playing') {
      setStatus(`Signing: ${String(message.word ?? currentSign)}`);
    } else if (message.type === 'finished') {
      setCompletionCount(value => value + 1);
      const next = queueIndexRef.current + 1;
      if (next < queueRef.current.length) playAt(next);
      else setStatus('Sequence complete');
    } else if (message.type === 'error') {
      setError(String(message.message ?? 'Avatar playback failed.'));
      setStatus('Playback error');
    } else if (message.type === 'stopped') {
      setStatus('Stopped');
    } else if (message.type === 'avatarChanged') {
      setStatus(`Avatar ready: ${String(message.avatar ?? avatar)}`);
    }
  }, [avatar, currentSign, playAt, startQueue]);

  useEffect(() => {
    window.addEventListener('message', handlePlayerMessage);
    return () => window.removeEventListener('message', handlePlayerMessage);
  }, [handlePlayerMessage]);

  const toggleSpeech = async () => {
    if (listening) {
      await sessionRef.current?.stop();
      sessionRef.current = null;
      setListening(false);
      setStatus('Transcript ready to edit');
      return;
    }
    setError('');
    try {
      const session = await startSpeechRecognition(
        LANGUAGE_LOCALES[language],
        transcript => setText(transcript),
        message => {
          setError(message);
          setListening(false);
          setStatus('Speech input unavailable');
        },
        () => setListening(false),
      );
      sessionRef.current = session;
      setListening(true);
      setStatus('Listening… Edit the transcript before sending.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Speech recognition could not start.');
      setStatus('Speech input unavailable');
    }
  };

  const changeAvatar = async (value: string) => {
    if (!isAvatar(value)) return;
    stopPlayback();
    setAvatar(value);
    await writePreference(AVATAR_KEY, value);
    postAvatarMessage({ type: 'changeAvatar', avatar: value });
  };

  const changeTheme = async (value: Theme) => {
    setTheme(value);
    await writePreference(THEME_KEY, value);
  };

  const retryAvatar = () => {
    avatarReadyRef.current = false;
    setAvatarReady(false);
    setAvatarLoadKey(value => value + 1);
    setError('');
    setStatus('Reloading avatar…');
  };

  const openHistoryItem = (entry: HistoryEntry) => {
    setText(entry.text);
    setLanguage(entry.language);
    setMode(entry.mode);
    setShowHistory(false);
    void submit(entry.text, entry.mode, entry.language);
  };

  const removeHistoryItem = async (id: string) => {
    const next = history.filter(entry => entry.id !== id);
    setHistory(next);
    await writePreference(HISTORY_KEY, next);
  };

  const currentTokenIndex = queue[queueIndex]?.tokenIndex;
  const currentYear = new Date().getFullYear();

  return (
    <main className={`app theme-${theme}`}>
      <header className="topbar">
        <a className="brand" href="/" aria-label="SignVision home">
          <span className="brand-mark" aria-hidden="true">SV</span>
          <span><strong>SignVision</strong><small>English · Hindi · Marathi → ISL</small></span>
        </a>
        <div className="header-actions">
          <span className="dictionary-count">{getWordCount().toLocaleString()} signs</span>
          <button className="icon-button" type="button" onClick={() => setShowHistory(true)} aria-label="Open translation history">History</button>
          <button className="icon-button" type="button" onClick={() => setShowSettings(true)} aria-label="Open settings">Settings</button>
        </div>
      </header>

      <section className="workspace">
        <div className="stage-column">
          <div className="stage-heading">
            <div><p className="eyebrow">YOUR ISL AVATAR</p><h1>See every sign.</h1></div>
            <span className={`status-pill ${error ? 'status-error' : ''}`} role="status" aria-live="polite">
              <i aria-hidden="true" />{status}
            </span>
          </div>
          <section className="avatar-card" aria-label="Sign language avatar">
            <iframe
              key={avatarLoadKey}
              ref={iframeRef}
              className="avatar-frame"
              src="/avatar.html"
              title="SignVision signing avatar"
              allow="autoplay"
            />
            {!avatarReady && <button type="button" className="avatar-retry" onClick={retryAvatar}>Retry avatar connection</button>}
            <div className="stage-caption">
              <span>{currentSign || 'Ready for your message'}</span>
              <span>{queue.length ? `${Math.max(queueIndex + 1, 0)} / ${queue.length}` : 'CWASA avatar'}</span>
            </div>
          </section>
          <nav className="playback-controls" aria-label="Sign playback controls">
            <button type="button" className="secondary-button" onClick={() => playAt(Math.max(queueIndexRef.current - 1, 0))} disabled={!queue.length || queueIndex <= 0} aria-label="Previous sign">‹ <span>Previous</span></button>
            <button type="button" className="primary-button play-button" onClick={() => queue.length ? playAt(queueIndex < 0 ? 0 : queueIndex) : undefined} disabled={!queue.length} aria-label="Play or replay sign">▶ <span>{queueIndex >= 0 && status.startsWith('Signing') ? 'Replay sign' : 'Play signs'}</span></button>
            <button type="button" className="secondary-button" onClick={() => {
              const nextPaused = !paused;
              postAvatarMessage({ type: nextPaused ? 'pause' : 'resume' });
              setPaused(nextPaused);
              setStatus(nextPaused ? 'Paused' : `Signing: ${currentSign}`);
            }} disabled={!queue.length || queueIndex < 0} aria-label={paused ? 'Resume playback' : 'Pause playback'}>{paused ? 'Resume' : 'Pause'}</button>
            <button type="button" className="secondary-button" onClick={() => playAt(Math.min(queueIndexRef.current + 1, queue.length - 1))} disabled={!queue.length || queueIndex >= queue.length - 1} aria-label="Next sign"><span>Next</span> ›</button>
            <button type="button" className="secondary-button stop-button" onClick={stopPlayback} aria-label="Stop playback">Stop</button>
          </nav>
          {gloss.length > 0 && (
            <section className="gloss-section" aria-label="Gloss sequence">
              <div className="section-label"><span>ISL GLOSS</span><span>{gloss.length} tokens</span></div>
              <div className="gloss-strip">
                {gloss.map((token, index) => {
                  const absent = missing.some(word => word.toUpperCase() === token.toUpperCase());
                  const queueItemIndex = queue.findIndex(item => item.tokenIndex === index);
                  return (
                    <button
                      type="button"
                      key={`${token}-${index}`}
                      className={`gloss-chip ${index === currentTokenIndex ? 'is-current' : ''} ${absent ? 'is-missing' : ''}`}
                      onClick={() => queueItemIndex >= 0 && playAt(queueItemIndex)}
                      disabled={queueItemIndex < 0}
                      aria-label={`${token}${absent ? ', sign unavailable' : ', replay sign'}`}
                    >
                      {token}{absent && <small>missing</small>}
                    </button>
                  );
                })}
              </div>
              {translation && <p className="translation-note">English meaning: {translation}</p>}
              {missing.length > 0 && <p className="missing-note">No local sign file for: {missing.join(', ')}</p>}
            </section>
          )}
        </div>

        <aside className="composer-column">
          <nav className="feature-tabs" role="tablist" aria-label="Translation feature">
            <button type="button" role="tab" aria-selected={featureMode === 'text'} className={featureMode === 'text' ? 'selected' : ''} onClick={() => setFeatureMode('text')}>Text to ISL</button>
            <button type="button" role="tab" aria-selected={featureMode === 'video'} className={featureMode === 'video' ? 'selected' : ''} onClick={() => setFeatureMode('video')}>Video to English</button>
          </nav>
          {featureMode === 'video' ? (
            <section className="composer-card video-card">
              <div className="composer-heading">
                <div><p className="eyebrow">ON-DEVICE RECOGNITION</p><h2>Translate signs to English.</h2></div>
              </div>
              <VideoToEnglish />
            </section>
          ) : (
            <>
          <section className="composer-card">
            <div className="composer-heading">
              <div><p className="eyebrow">TRANSLATE TO ISL</p><h2>What would you like to say?</h2></div>
            </div>
            <div className="mode-tabs" role="tablist" aria-label="Translation mode">
              <button type="button" role="tab" aria-selected={mode === 'sentence'} className={mode === 'sentence' ? 'selected' : ''} onClick={() => setMode('sentence')}>Sentence</button>
              <button type="button" role="tab" aria-selected={mode === 'word'} className={mode === 'word' ? 'selected' : ''} onClick={() => setMode('word')}>Word lookup</button>
            </div>
            <label className="field-label" htmlFor="language-select">Input language</label>
            <select id="language-select" value={language} onChange={event => setLanguage(event.target.value as Language)}>
              <option value="en">English</option><option value="hi">Hindi</option><option value="mr">Marathi</option>
            </select>
            <label className="field-label" htmlFor="message-input">{mode === 'word' ? 'Word or phrase' : 'Your message'}</label>
            <textarea
              id="message-input"
              value={text}
              onChange={event => setText(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) void submit();
              }}
              maxLength={500}
              placeholder={mode === 'word' ? 'Try: family, help, tomorrow…' : 'Type a sentence in English, Hindi, or Marathi…'}
              rows={5}
              aria-describedby="input-help"
            />
            <div className="input-meta"><span id="input-help">Ctrl + Enter to translate</span><span>{text.length}/500</span></div>
            {mode === 'word' && text.trim() && suggestionsForInput.length > 0 && (
              <div className="suggestion-row" aria-label="Word suggestions">
                {suggestionsForInput.slice(0, 5).map(word => <button key={word} type="button" onClick={() => setText(word)}>{word}</button>)}
              </div>
            )}
            <div className="composer-actions">
              <button className={`secondary-button mic-button ${listening ? 'listening' : ''}`} type="button" onClick={() => void toggleSpeech()} aria-label={listening ? 'Stop speech input' : 'Start speech input'}>
                <span aria-hidden="true">{listening ? '■' : '●'}</span>{listening ? 'Stop listening' : 'Speak'}
              </button>
              <button className="primary-button send-button" type="button" onClick={() => void submit()} disabled={busy || !text.trim()}>
                {busy ? <><span className="spinner" /> Working…</> : <>Translate <span aria-hidden="true">→</span></>}
              </button>
            </div>
            <p className="privacy-note">Speech recognition runs in your browser or on-device. Review the transcript before sending.</p>
            {error && <div className="error-box" role="alert">{error}</div>}
            {suggestions.length > 0 && (
              <div className="missing-suggestions">
                <p>Try a supported sign instead:</p>
                <div>{suggestions.map(word => <button key={word} type="button" onClick={() => { setText(word); setMode('word'); void submit(word, 'word'); }}>{word}</button>)}</div>
              </div>
            )}
          </section>
          <div className="info-card">
            <span className="info-icon" aria-hidden="true">i</span>
            <p>SignVision converts text into ISL gloss and plays available signs. Some words may not have a local animation yet.</p>
          </div>
            </>
          )}
        </aside>
      </section>

      <footer className="footer"><span>SignVision · {currentYear}</span><span>Made for clearer communication</span></footer>

      {(showHistory || showSettings) && (
        <div className="overlay" role="presentation" onMouseDown={event => {
          if (event.target === event.currentTarget) { setShowHistory(false); setShowSettings(false); }
        }}>
          <section className="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
            <div className="sheet-heading">
              <div><p className="eyebrow">{showHistory ? 'YOUR RECENT TRANSLATIONS' : 'PREFERENCES'}</p><h2 id="sheet-title">{showHistory ? 'History' : 'Settings'}</h2></div>
              <button className="icon-button" type="button" onClick={() => { setShowHistory(false); setShowSettings(false); }} aria-label="Close dialog">Close</button>
            </div>
            {showHistory ? (
              <div className="history-list">
                {history.length === 0 ? <p className="empty-state">Your recent translations will appear here.</p> : history.map(entry => (
                  <article className="history-entry" key={entry.id}>
                    <button type="button" className="history-select" onClick={() => openHistoryItem(entry)}>
                      <strong>{entry.text}</strong>
                      <small>{entry.mode === 'word' ? 'Word lookup' : 'Sentence'} · {entry.language.toUpperCase()} · {entry.signCount} signs · {new Date(entry.timestamp).toLocaleString()}</small>
                    </button>
                    <button type="button" className="remove-button" onClick={() => void removeHistoryItem(entry.id)} aria-label={`Remove ${entry.text} from history`}>×</button>
                  </article>
                ))}
              </div>
            ) : (
              <div className="settings-content">
                <label className="field-label" htmlFor="avatar-select">Avatar</label>
                <select id="avatar-select" value={avatar} onChange={event => void changeAvatar(event.target.value)}>
                  {AVATARS.map(option => <option value={option} key={option}>{option[0].toUpperCase() + option.slice(1)}</option>)}
                </select>
                <label className="field-label" htmlFor="theme-select">Appearance</label>
                <select id="theme-select" value={theme} onChange={event => void changeTheme(event.target.value as Theme)}>
                  <option value="dark">Dark</option><option value="light">Light</option>
                </select>
                <p className="settings-about">The avatar animation engine loads from the CWASA service. Internet access is required for avatar startup and playback.</p>
              </div>
            )}
          </section>
        </div>
      )}
      <output className="sr-only" aria-live="polite">{completionCount ? `Played ${completionCount} sign${completionCount === 1 ? '' : 's'}` : ''}</output>
    </main>
  );
}
