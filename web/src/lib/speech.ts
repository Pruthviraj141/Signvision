import { Capacitor } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export interface SpeechSession {
  stop: () => Promise<void>;
}

type BrowserSpeechResult = {
  isFinal: boolean;
  [index: number]: { transcript: string };
};

type BrowserSpeechEvent = {
  resultIndex: number;
  results: ArrayLike<BrowserSpeechResult>;
};

type BrowserSpeechRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

type BrowserSpeechConstructor = new () => BrowserSpeechRecognition;

declare global {
  interface Window {
    SpeechRecognition?: BrowserSpeechConstructor;
    webkitSpeechRecognition?: BrowserSpeechConstructor;
  }
}

export async function startSpeechRecognition(
  locale: string,
  onTranscript: (text: string) => void,
  onError: (message: string) => void,
  onEnd: () => void,
): Promise<SpeechSession> {
  if (Capacitor.isNativePlatform()) {
    const { SpeechRecognition } = await import('@capgo/capacitor-speech-recognition');
    const { available } = await SpeechRecognition.available();
    if (!available) throw new Error('Speech recognition is not available on this device.');

    await SpeechRecognition.requestPermissions();
    const listeners: PluginListenerHandle[] = [];
    listeners.push(await SpeechRecognition.addListener('partialResults', event => {
      const transcript = event.matches?.[0]?.trim();
      if (transcript) onTranscript(transcript);
    }));
    listeners.push(await SpeechRecognition.addListener('error', event => {
      onError(event.message || 'Speech recognition stopped unexpectedly.');
    }));
    listeners.push(await SpeechRecognition.addListener('listeningState', event => {
      if (event.status === 'stopped') onEnd();
    }));
    try {
      await SpeechRecognition.start({
        language: locale,
        maxResults: 1,
        partialResults: true,
        popup: false,
      });
    } catch (error) {
      await Promise.all(listeners.map(listener => listener.remove()));
      throw error;
    }
    return {
      stop: async () => {
        try {
          await SpeechRecognition.stop();
        } finally {
          await Promise.all(listeners.map(listener => listener.remove()));
        }
      },
    };
  }

  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Recognition) {
    throw new Error('Speech input is not supported in this browser. Type your message instead.');
  }
  const recognition = new Recognition();
  recognition.lang = locale;
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.onresult = event => {
    const parts: string[] = [];
    for (let index = 0; index < event.results.length; index += 1) {
      const result = event.results[index];
      if (result?.[0]?.transcript) parts.push(result[0].transcript);
    }
    onTranscript(parts.join(' ').trim());
  };
  recognition.onerror = event => {
    const messages: Record<string, string> = {
      'not-allowed': 'Microphone permission was denied. Allow microphone access or type your message.',
      'service-not-allowed': 'This browser speech service is unavailable. Type your message instead.',
      'language-not-supported': `Speech recognition does not support ${locale} in this browser.`,
      network: 'Browser speech recognition needs a network connection.',
    };
    onError(messages[event.error ?? ''] ?? 'Speech recognition stopped unexpectedly.');
  };
  recognition.onend = onEnd;
  recognition.start();
  return { stop: async () => recognition.stop() };
}
