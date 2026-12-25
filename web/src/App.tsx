import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { lookupWordApi, processSentence, resolveSignUrl, transcribeAudio, type ProcessResponse } from './lib/api';
import { autocomplete } from './lib/dictionary';
import { readPreference, writePreference } from './lib/storage';
import './App.css';

const VideoToEnglishPage = lazy(() => import('./features/video/VideoToEnglish'));

type Language = 'auto' | 'en' | 'hi' | 'mr';
type Mode = 'sentence' | 'word';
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
const MAX_HISTORY = 30;
const VIDEO_PATH = '/video-to-english';
const MAX_RECORDING_MS = 30_000;

interface BrowserSpeechRecognition extends EventTarget {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

const SPEECH_LOCALE_MAP: Record<Exclude<Language, 'auto'>, string> = {
  en: 'en-IN',
  hi: 'hi-IN',
  mr: 'mr-IN',
};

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
  const [route, setRoute] = useState(window.location.pathname.replace(/\/+$/, '') || '/');
  const navigate = useCallback((path: string, replace = false) => {
    if (replace) window.history.replaceState({}, '', path);
    else if (window.location.pathname !== path) window.history.pushState({}, '', path);
    setRoute(path);
  }, []);

  useEffect(() => {
    const onPopState = () => setRoute(window.location.pathname.replace(/\/+$/, '') || '/');
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement) || anchor.target || anchor.hasAttribute('download')) return;
      const destination = new URL(anchor.href, window.location.href);
      if (destination.origin !== window.location.origin || !['/', VIDEO_PATH].includes(destination.pathname)) return;
      event.preventDefault();
      navigate(destination.pathname);
    };
    window.addEventListener('popstate', onPopState);
    document.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('popstate', onPopState);
      document.removeEventListener('click', onClick);
    };
  }, [navigate]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || route === '/') return;
    const listener = CapacitorApp.addListener('backButton', () => navigate('/', true));
    return () => {
      void listener.then(handle => handle.remove());
    };
  }, [navigate, route]);

  if (route === VIDEO_PATH) {
    return <Suspense fallback={<main className="app video-route-loading">Loading sign-to-text…</main>}><VideoToEnglishPage /></Suspense>;
  }
  return <TextToIslApp />;
}

function TextToIslApp() {
  const [text, setText] = useState('');
  const [language, setLanguage] = useState<Language>('auto');
  const [theme, setTheme] = useState<Theme>('light');
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [keyboardInset, setKeyboardInset] = useState(0);
  const [avatar, setAvatar] = useState<Avatar>('luna');
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [gloss, setGloss] = useState<string[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [substitutions, setSubstitutions] = useState<Array<{ query: string; sign: string }>>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [queue, setQueue] = useState<SignItem[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [status, setStatus] = useState('Loading avatar…');
  const [error, setError] = useState('');
  const [translation, setTranslation] = useState('');
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [detectedLanguage, setDetectedLanguage] = useState('');
  const [showLanguageOptions, setShowLanguageOptions] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [avatarReady, setAvatarReady] = useState(false);
  const [avatarStalled, setAvatarStalled] = useState(false);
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
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const meterAnimationRef = useRef<number | undefined>(undefined);
  const recordingTimeoutRef = useRef<number | undefined>(undefined);
  const recordingChunksRef = useRef<Blob[]>([]);
  const lastRecordingRef = useRef<Blob | null>(null);
  const lastTranscriptRef = useRef('');
  const retryActionRef = useRef<(() => void) | null>(null);
  const requestIdRef = useRef(0);
  const modalOpenRef = useRef(false);
  const meterRef = useRef<HTMLSpanElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const keyboardBaselineRef = useRef(window.innerHeight);

  const currentSign = queue[queueIndex]?.word ?? '';

  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#161C18' : '#F9FAF7');
  }, [theme]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [text]);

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
        readPreference<string>(THEME_KEY, 'light'),
      ]);
      if (!active) return;
      setHistory(Array.isArray(savedHistory) ? savedHistory.slice(0, MAX_HISTORY) : []);
      if (isAvatar(savedAvatar)) setAvatar(savedAvatar);
      if (savedTheme === 'light' || savedTheme === 'dark') setTheme(savedTheme);
    })();
    return () => {
      active = false;
      window.clearTimeout(recordingTimeoutRef.current);
      if (meterAnimationRef.current !== undefined) cancelAnimationFrame(meterAnimationRef.current);
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        recorder.onstop = null;
        recorder.stop();
      }
      if (recognitionRef.current) {
        recognitionRef.current.onend = null;
        recognitionRef.current.abort();
        recognitionRef.current = null;
      }
      recordingStreamRef.current?.getTracks().forEach(track => track.stop());
      void audioContextRef.current?.close();
    };
  }, []);

  useEffect(() => {
    modalOpenRef.current = showHistory || showSettings;
  }, [showHistory, showSettings]);

  useEffect(() => {
    const updateViewport = () => {
      const viewport = window.visualViewport;
      if (!viewport || document.activeElement?.id !== 'message-input') {
        setKeyboardOpen(false);
        setKeyboardInset(0);
        return;
      }
      const keyboardHeight = Math.max(0, keyboardBaselineRef.current - viewport.height - viewport.offsetTop);
      const visible = keyboardHeight > 100;
      const layoutResized = window.innerHeight < keyboardBaselineRef.current - 100;
      setKeyboardOpen(visible);
      setKeyboardInset(visible && !layoutResized ? keyboardHeight : 0);
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLTextAreaElement && event.target.id === 'message-input') {
        keyboardBaselineRef.current = window.innerHeight;
        window.setTimeout(updateViewport, 120);
      }
    };
    const onBlur = () => window.setTimeout(updateViewport, 120);
    const viewport = window.visualViewport;
    document.addEventListener('focusin', onFocus);
    document.addEventListener('focusout', onBlur);
    window.addEventListener('resize', updateViewport);
    viewport?.addEventListener('resize', updateViewport);
    viewport?.addEventListener('scroll', updateViewport);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('focusout', onBlur);
      window.removeEventListener('resize', updateViewport);
      viewport?.removeEventListener('resize', updateViewport);
      viewport?.removeEventListener('scroll', updateViewport);
    };
  }, []);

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
      setStatus(`Signing: ${item.word}`);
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
    const tokens: string[] = [];
    const signs: SignItem[] = [];
    const unresolved: string[] = [];
    const matchedSubstitutions: Array<{ query: string; sign: string }> = [];
    for (const result of response.results) {
      const sentenceOffset = tokens.length;
      const sentenceTokens = result.gloss.gloss;
      tokens.push(...sentenceTokens);
      let cursor = 0;
      let letterBuffer = '';
      for (const sign of result.signs) {
        const queryUpper = (sign.original_query || sign.word).trim().toUpperCase();
        if (sign.match_type === 'partial' && queryUpper.length === 1 && cursor < sentenceTokens.length) {
          letterBuffer += queryUpper;
          const targetIdx = sentenceOffset + cursor;
          if (sign.found && sign.s3_url) {
            signs.push({ word: sign.word, url: resolveSignUrl(sign.s3_url), tokenIndex: targetIdx });
          } else {
            unresolved.push(queryUpper);
          }
          const cleanToken = sentenceTokens[cursor].replace(/[^A-Z0-9]/gi, '').toUpperCase();
          if (letterBuffer.length >= cleanToken.length) {
            letterBuffer = '';
            cursor += 1;
          }
          continue;
        }
        letterBuffer = '';
        let matchedIdx = -1;
        for (let i = cursor; i < sentenceTokens.length; i += 1) {
          const tokUpper = sentenceTokens[i].trim().toUpperCase();
          if (tokUpper === queryUpper || tokUpper.split(/\s+/).includes(queryUpper)) {
            matchedIdx = i;
            cursor = tokUpper === queryUpper ? i + 1 : i;
            break;
          }
        }
        const tokenIndex = sentenceOffset + (matchedIdx >= 0 ? matchedIdx : Math.min(cursor, Math.max(0, sentenceTokens.length - 1)));
        if (sign.found && sign.s3_url) {
          signs.push({
            word: sign.word,
            url: resolveSignUrl(sign.s3_url),
            tokenIndex,
          });
          if (sign.match_type === 'semantic' && sign.word.toUpperCase() !== queryUpper) {
            matchedSubstitutions.push({ query: queryUpper, sign: sign.word });
          }
        } else {
          unresolved.push(sign.original_query || sign.word);
        }
      }
    }
    setGloss(tokens);
    setMissing(unresolved);
    setSubstitutions(matchedSubstitutions);
    setDetectedLanguage(response.detected_language || selectedLanguage);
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

  const submit = useCallback(async (value = text, selectedLanguage = language, requestedMode?: Mode) => {
    const input = value.trim();
    if (!input) {
      setError('Enter a word or sentence first.');
      return;
    }
    if (input.length > 500) {
      setError('Please keep the input to 500 characters or fewer.');
      return;
    }
    const selectedMode = requestedMode ?? (
      input.split(/\s+/).length === 1 &&
      /^[a-zA-Z][a-zA-Z'-]*$/.test(input) &&
      (selectedLanguage === 'auto' || selectedLanguage === 'en')
        ? 'word'
        : 'sentence'
    );
    const requestId = ++requestIdRef.current;
    queueGenerationRef.current += 1;
    playRequestRef.current += 1;
    setBusy(true);
    setError('');
    setTranslation('');
    setMissing([]);
    setSubstitutions([]);
    setSuggestions([]);
    setGloss([]);
    setDetectedLanguage('');
    queueRef.current = [];
    queueIndexRef.current = -1;
    pendingQueueRef.current = null;
    setQueue([]);
    setQueueIndex(-1);
    setStatus('Processing…');
    retryActionRef.current = () => { void submit(input, selectedLanguage, selectedMode); };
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
        if (response.match_type === 'fingerspell' && response.signs?.length) {
          const spelledSigns: SignItem[] = response.signs
            .filter(item => item.found && item.s3_url)
            .map((item, idx) => ({
              word: item.word,
              url: resolveSignUrl(item.s3_url!),
              tokenIndex: idx,
            }));
          if (!spelledSigns.length) {
            throw new Error(`“${input}” is not available in the local sign dictionary.`);
          }
          setGloss(spelledSigns.map(item => item.word));
          setSubstitutions([{ query: input.toUpperCase(), sign: spelledSigns.map(item => item.word).join(' · ') }]);
          setDetectedLanguage(selectedLanguage === 'auto' ? 'en' : selectedLanguage);
          await saveHistoryEntry({ text: input, language: selectedLanguage, mode: selectedMode, signCount: spelledSigns.length, found: true });
          await startQueue(spelledSigns);
          return;
        }
        const entry: SignItem = {
          word: response.word,
          url: response.s3_url,
          tokenIndex: 0,
        };
        setGloss([response.word]);
        if (response.match_type === 'semantic' && response.word.toUpperCase() !== input.toUpperCase()) {
          setSubstitutions([{ query: input.toUpperCase(), sign: response.word }]);
        }
        setDetectedLanguage(selectedLanguage === 'auto' ? 'en' : selectedLanguage);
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
  }, [handleProcessResponse, language, postAvatarMessage, saveHistoryEntry, startQueue, text]);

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
      setAvatarStalled(false);
      setStatus('Avatar ready');
      const pending = pendingQueueRef.current;
      if (pending) {
        pendingQueueRef.current = null;
        void startQueue(pending);
      }
    } else if (message.type === 'playing') {
      const activeWord = String(message.word ?? currentSign).trim();
      setStatus(activeWord ? `Signing: ${activeWord}` : 'Signing…');
    } else if (message.type === 'finished') {
      setCompletionCount(value => value + 1);
      const next = queueIndexRef.current + 1;
      if (next < queueRef.current.length) playAt(next);
      else setStatus('Sequence complete');
    } else if (message.type === 'error') {
      setError(String(message.message ?? 'Avatar playback failed.'));
      if (!avatarReadyRef.current) setAvatarStalled(true);
      setStatus('Playback error');
    } else if (message.type === 'avatarChanged') {
      setStatus(`Avatar ready: ${String(message.avatar ?? avatar)}`);
    }
  }, [avatar, currentSign, playAt, startQueue]);

  useEffect(() => {
    window.addEventListener('message', handlePlayerMessage);
    return () => window.removeEventListener('message', handlePlayerMessage);
  }, [handlePlayerMessage]);

  useEffect(() => {
    if (avatarReady) {
      setAvatarStalled(false);
      return;
    }
    const timer = window.setTimeout(() => {
      if (!avatarReadyRef.current) setAvatarStalled(true);
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [avatarReady, avatarLoadKey]);

  const transcribeRecording = async (audio: Blob, selectedLanguage = language) => {
    setTranscribing(true);
    setError('');
    setStatus('Transcribing your recording…');
    try {
      const response = await transcribeAudio(audio, selectedLanguage);
      const transcript = response.text.trim();
      if (!transcript) throw new Error('No speech was detected. Try speaking closer to the microphone.');
      lastTranscriptRef.current = transcript;
      setText(transcript);
      setTranscribing(false);
      setStatus('Translating the transcript…');
      await submit(transcript, selectedLanguage);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Speech transcription could not complete.';
      setError(message);
      setStatus('Speech input needs attention');
      setTranscribing(false);
      retryActionRef.current = () => {
        if (lastRecordingRef.current) void transcribeRecording(lastRecordingRef.current, selectedLanguage);
        else void toggleRecording();
      };
    }
  };

  const startMediaRecorder = async (selectedLanguage = language) => {
    setError('');
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('Microphone recording is not supported in this browser. You can still type your message.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      recordingStreamRef.current = stream;
      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']
        .find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recorderRef.current = recorder;
      recordingChunksRef.current = [];
      recorder.ondataavailable = event => {
        if (event.data.size) recordingChunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        window.clearTimeout(recordingTimeoutRef.current);
        recordingChunksRef.current = [];
        stream.getTracks().forEach(track => track.stop());
        recordingStreamRef.current = null;
        setRecording(false);
        setError('The microphone recording failed. Try again, or type your message.');
        setStatus('Recording failed');
      };
      recorder.onstop = () => {
        window.clearTimeout(recordingTimeoutRef.current);
        if (meterAnimationRef.current !== undefined) cancelAnimationFrame(meterAnimationRef.current);
        meterAnimationRef.current = undefined;
        stream.getTracks().forEach(track => track.stop());
        recordingStreamRef.current = null;
        void audioContextRef.current?.close();
        audioContextRef.current = null;
        setRecording(false);
        if (meterRef.current) meterRef.current.style.setProperty('--meter-level', '0%');
        const audio = new Blob(recordingChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        recordingChunksRef.current = [];
        recorderRef.current = null;
        if (!audio.size) {
          setError('No audio was recorded. Try speaking and recording again.');
          setStatus('No audio captured');
          return;
        }
        lastRecordingRef.current = audio;
        void transcribeRecording(audio, selectedLanguage);
      };
      recorder.start(250);
      setRecording(true);
      setStatus('Listening… Speak now.');
      retryActionRef.current = () => void toggleRecording();
      recordingTimeoutRef.current = window.setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, MAX_RECORDING_MS);

      if (typeof AudioContext !== 'undefined') {
        const audioContext = new AudioContext();
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 256;
        audioContext.createMediaStreamSource(stream).connect(analyser);
        audioContextRef.current = audioContext;
        const samples = new Uint8Array(analyser.fftSize);
        let previousUpdate = 0;
        const updateMeter = (timestamp: number) => {
          if (recorder.state !== 'recording') return;
          analyser.getByteTimeDomainData(samples);
          let sum = 0;
          for (const sample of samples) {
            const normalized = (sample - 128) / 128;
            sum += normalized * normalized;
          }
          if (timestamp - previousUpdate >= 80) {
            const level = Math.min(100, Math.round(Math.sqrt(sum / samples.length) * 260));
            meterRef.current?.style.setProperty('--meter-level', `${level}%`);
            previousUpdate = timestamp;
          }
          meterAnimationRef.current = requestAnimationFrame(updateMeter);
        };
        meterAnimationRef.current = requestAnimationFrame(updateMeter);
      }
    } catch (caught) {
      const exception = caught instanceof DOMException ? caught : null;
      const message = exception?.name === 'NotAllowedError' || exception?.name === 'SecurityError'
        ? 'Microphone permission was denied. Allow microphone access or type your message.'
        : exception?.name === 'NotFoundError'
          ? 'No microphone was found. Connect one or type your message.'
          : caught instanceof Error
            ? caught.message
            : 'Microphone recording could not start.';
      setRecording(false);
      setError(message);
      setStatus('Microphone unavailable');
    }
  };

  const toggleRecording = async () => {
    if (recording) {
      if (recognitionRef.current) {
        recognitionRef.current.stop();
        return;
      }
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
      return;
    }
    if (transcribing || busy) return;

    const selectedLanguage = language;
    const SpeechCtor = getSpeechRecognitionCtor();
    // Use fast live Web Speech (en-IN / hi-IN / mr-IN) when a specific language is chosen and supported;
    // use Groq whisper-large-v3 for 'auto' language detection or unsupported browsers, with automatic fallback.
    if (SpeechCtor && selectedLanguage !== 'auto') {
      setError('');
      try {
        const recognition = new SpeechCtor();
        recognitionRef.current = recognition;
        recognition.lang = SPEECH_LOCALE_MAP[selectedLanguage];
        recognition.interimResults = true;
        recognition.continuous = false;
        recognition.maxAlternatives = 1;
        let finalTranscript = '';
        let latestTranscript = '';
        let fellBack = false;

        recognition.onresult = event => {
          let combined = '';
          let finals = '';
          for (let i = 0; i < event.results.length; i += 1) {
            const res = event.results[i];
            const piece = res[0]?.transcript ?? '';
            combined += piece;
            if (res.isFinal) finals += piece;
          }
          latestTranscript = combined.trim();
          if (finals.trim()) finalTranscript = finals.trim();
          if (latestTranscript) setText(latestTranscript);
        };

        recognition.onerror = event => {
          const code = event.error || '';
          if (code === 'network' || code === 'service-not-allowed' || code === 'language-not-supported') {
            fellBack = true;
            recognitionRef.current = null;
            setRecording(false);
            void startMediaRecorder(selectedLanguage);
            return;
          }
          if (code === 'not-allowed') {
            setError('Microphone permission was denied. Allow microphone access or type your message.');
            setStatus('Microphone unavailable');
          } else if (code === 'no-speech') {
            setError('No speech was detected. Try speaking closer to the microphone.');
            setStatus('Speech input needs attention');
          }
        };

        recognition.onend = () => {
          recognitionRef.current = null;
          setRecording(false);
          if (fellBack) return;
          const spoken = (finalTranscript || latestTranscript).trim();
          if (spoken) {
            lastTranscriptRef.current = spoken;
            setText(spoken);
            void submit(spoken, selectedLanguage);
          }
        };

        recognition.start();
        setRecording(true);
        setStatus(`Listening (${selectedLanguage.toUpperCase()})… Speak now.`);
        return;
      } catch {
        recognitionRef.current = null;
      }
    }

    await startMediaRecorder(selectedLanguage);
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
    setAvatarStalled(false);
    setAvatarLoadKey(value => value + 1);
    setError('');
    setStatus('Reloading avatar…');
  };

  const openHistoryItem = (entry: HistoryEntry) => {
    setText(entry.text);
    setLanguage(entry.language);
    setShowHistory(false);
    void submit(entry.text, entry.language, entry.mode);
  };

  const removeHistoryItem = async (id: string) => {
    const next = history.filter(entry => entry.id !== id);
    setHistory(next);
    await writePreference(HISTORY_KEY, next);
  };

  const currentTokenIndex = queue[queueIndex]?.tokenIndex;
  const detectedLanguageName = (value: string) => {
    const languageCode = value.toLowerCase().split('-')[0];
    return ({ en: 'English', hi: 'Hindi', mr: 'Marathi' } as Record<string, string>)[languageCode] || 'Auto-detected';
  };
  const hasResult = gloss.length > 0;

  return (
    <main className={`app theme-${theme} ${keyboardOpen ? 'keyboard-open' : ''}`}>
      <header className="topbar">
        <a className="brand" href="/" aria-label="SignVision home">
          <span className="brand-mark" aria-hidden="true">
            <picture>
              <source srcSet="/logo.webp" type="image/webp" />
              <img src="/logo.gif" alt="" width={36} height={36} />
            </picture>
          </span>
          <span><strong>SignVision</strong></span>
        </a>
        <nav className="feature-switch" aria-label="Translation mode">
          <a className="selected" aria-current="page" href="/">Text to Sign</a>
          <a href="/video-to-english">Sign to Text</a>
        </nav>
        <div className="header-actions">
          <button className="icon-button" type="button" onClick={() => setShowHistory(true)} aria-label="Open translation history">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8a9 9 0 1 1-1 5M3 3v5h5M12 7v5l3 2" /></svg>
          </button>
          <button className="icon-button" type="button" onClick={() => setShowSettings(true)} aria-label="Open settings">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" /><path d="m19.4 15 .1.1a1.8 1.8 0 0 1-2.5 2.5l-.1-.1a1.8 1.8 0 0 0-3 .9v.2a1.8 1.8 0 0 1-3.6 0v-.2a1.8 1.8 0 0 0-3-.9l-.1.1a1.8 1.8 0 1 1-2.5-2.5l.1-.1a1.8 1.8 0 0 0-.9-3H3.7a1.8 1.8 0 0 1 0-3.6h.2a1.8 1.8 0 0 0 .9-3l-.1-.1a1.8 1.8 0 1 1 2.5-2.5l.1.1a1.8 1.8 0 0 0 3-.9v-.2a1.8 1.8 0 0 1 3.6 0v.2a1.8 1.8 0 0 0 3 .9l.1-.1a1.8 1.8 0 0 1 2.5 2.5l-.1.1a1.8 1.8 0 0 0 .9 3h.2a1.8 1.8 0 0 1 0 3.6h-.2a1.8 1.8 0 0 0-.9 3Z" /></svg>
          </button>
        </div>
      </header>

      <section className={`workspace ${hasResult ? 'has-result' : ''}`}>
        <div className="stage-column">
          <div className="composer-heading">
            <h1>Words into signs.</h1>
            <p>Type or speak in English, Hindi or Marathi.</p>
          </div>
          <form
            className="composer-card"
            style={keyboardInset ? { bottom: `calc(${keyboardInset}px + 8px)` } : undefined}
            onSubmit={event => { event.preventDefault(); void submit(); }}
          >
            <label className="sr-only" htmlFor="message-input">Text to translate</label>
            <textarea
              ref={textareaRef}
              id="message-input"
              value={text}
              onChange={event => {
                setText(event.target.value);
                lastTranscriptRef.current = '';
                lastRecordingRef.current = null;
              }}
              onKeyDown={event => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void submit();
                }
              }}
              maxLength={500}
              placeholder="Write something…"
              rows={1}
              aria-describedby="input-help"
            />
            <select
              className="language-select"
              aria-label="Input language"
              value={language}
              onChange={event => setLanguage(event.target.value as Language)}
              disabled={busy || transcribing || recording}
            >
              <option value="auto">Auto</option>
              <option value="en">English</option>
              <option value="hi">Hindi</option>
              <option value="mr">Marathi</option>
            </select>
            <button
              className={`mic-button ${recording ? 'listening' : ''}`}
              type="button"
              onClick={() => void toggleRecording()}
              disabled={busy || transcribing}
              aria-label={recording ? 'Stop recording' : 'Record speech'}
              aria-pressed={recording}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Z" /><path d="M19 11a7 7 0 0 1-14 0M12 18v3m-4 0h8" /></svg>
            </button>
            <span ref={meterRef} className={`mic-meter ${recording ? 'is-live' : ''}`} aria-hidden="true" />
            {text.length >= 400 && (
              <span className="composer-counter" aria-live="polite">{text.length}/500</span>
            )}
            <button className="primary-button send-button" type="submit" disabled={busy || transcribing || recording || !text.trim()}>
              {transcribing ? <><span className="spinner" /> Listening…</> : busy ? <><span className="spinner" /> Working…</> : <>Translate <span aria-hidden="true">→</span></>}
            </button>
            <span className="sr-only" id="input-help">A single English word uses dictionary lookup. Enter a sentence for translation.</span>
          </form>
          <p className="privacy-note">Mic audio (max 30s) is sent to SignVision and Groq. It is not stored.</p>
          <div className="input-feedback" aria-live="polite">
            {detectedLanguage && hasResult && (
              <div className="language-detection">
                <button
                  className="detected-language"
                  type="button"
                  aria-expanded={showLanguageOptions}
                  onClick={() => setShowLanguageOptions(value => !value)}
                >
                  Detected: {detectedLanguageName(detectedLanguage)} <span aria-hidden="true">⌄</span>
                </button>
                {showLanguageOptions && (
                  <div className="language-options" role="group" aria-label="Change input language">
                    {(['auto', 'en', 'hi', 'mr'] as const).map(option => (
                      <button
                        key={option}
                        type="button"
                        onClick={() => {
                          setLanguage(option);
                          setShowLanguageOptions(false);
                          void submit(lastTranscriptRef.current || text, option);
                        }}
                      >
                        {option === 'auto' ? 'Auto detect' : detectedLanguageName(option)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          {error && (
            <div className="error-box" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => retryActionRef.current?.()} disabled={busy || transcribing}>Retry</button>
            </div>
          )}
          {suggestions.length > 0 && (
            <div className="missing-suggestions">
              <p>Try a supported sign:</p>
              <div>{suggestions.map(word => <button key={word} type="button" onClick={() => { setText(word); void submit(word, language, 'word'); }}>{word}</button>)}</div>
            </div>
          )}
          <section className="avatar-card" aria-label="Sign language avatar">
            <div className="stage-glow" aria-hidden="true" />
            <iframe
              key={avatarLoadKey}
              ref={iframeRef}
              className="avatar-frame"
              src="/avatar.html"
              title="SignVision signing avatar"
              allow="autoplay"
            />
            {!avatarReady && avatarStalled && <button type="button" className="avatar-retry" onClick={retryAvatar}>Retry avatar connection</button>}
            <div className="stage-footer">
              <span className={`status-pill stage-status ${error ? 'status-error' : ''}`} role="status" aria-live="polite">
                <i aria-hidden="true" />{status}
              </span>
              <button className="change-avatar" type="button" onClick={() => setShowSettings(true)}>Change avatar <span aria-hidden="true">↗</span></button>
            </div>
          </section>
          {gloss.length > 0 && (
            <section className="gloss-section" aria-label="Gloss sequence">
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
              {missing.length > 0 && <p className="missing-note">No local sign file for: {missing.join(', ')}</p>}
              {substitutions.length > 0 && (
                <p className="translation-note">
                  Similar sign used: {substitutions.map(item => `${item.query} → ${item.sign}`).join(', ')}
                </p>
              )}
            </section>
          )}
          {queue.length > 0 && (
            <nav className="playback-controls" aria-label="Sign playback controls">
              <button type="button" className="control-button" onClick={() => playAt(Math.max(queueIndexRef.current - 1, 0))} disabled={queueIndex <= 0} aria-label="Previous sign">‹</button>
              <button type="button" className="control-button play-toggle" onClick={() => {
                if (paused) {
                  postAvatarMessage({ type: 'resume' });
                  setPaused(false);
                  setStatus(`Signing: ${currentSign}`);
                } else if (status.startsWith('Signing')) {
                  postAvatarMessage({ type: 'pause' });
                  setPaused(true);
                  setStatus('Paused');
                } else {
                  void playAt(Math.max(queueIndex, 0));
                }
              }} disabled={queueIndex < 0} aria-label={paused ? 'Resume playback' : status.startsWith('Signing') ? 'Pause playback' : 'Play signs'}>{paused || !status.startsWith('Signing') ? '▶' : 'Ⅱ'}</button>
              <button type="button" className="control-button" onClick={() => playAt(Math.max(queueIndexRef.current, 0))} aria-label="Replay sequence">↻</button>
              <button type="button" className="control-button" onClick={() => playAt(Math.min(queueIndexRef.current + 1, queue.length - 1))} disabled={queueIndex >= queue.length - 1} aria-label="Next sign">›</button>
              <span className="playback-count">{Math.max(queueIndex + 1, 0)} / {queue.length}</span>
            </nav>
          )}
          {translation && <p className="translation-note spoken-translation">{translation}</p>}
        </div>
      </section>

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
                      <small>{entry.language.toUpperCase()} · {entry.signCount} signs · {new Date(entry.timestamp).toLocaleString()}</small>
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
                <label className="field-label" htmlFor="settings-language">Input language</label>
                <select id="settings-language" value={language} onChange={event => setLanguage(event.target.value as Language)}>
                  <option value="auto">Auto detect</option><option value="en">English</option>
                  <option value="hi">Hindi</option><option value="mr">Marathi</option>
                </select>
                <p className="settings-about">Microphone recordings up to 30 seconds are sent to SignVision and Groq for transcription. Audio is not stored.</p>
              </div>
            )}
          </section>
        </div>
      )}
      <output className="sr-only" aria-live="polite">{completionCount ? `Played ${completionCount} sign${completionCount === 1 ? '' : 's'}` : ''}</output>
    </main>
  );
}
