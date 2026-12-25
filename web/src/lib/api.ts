import { Capacitor } from '@capacitor/core';

export interface SignLookup {
  word: string;
  original_query: string;
  found: boolean;
  s3_url: string | null;
  match_type: string;
  similar_words: string[];
}

export interface ProcessResponse {
  success: boolean;
  text: string;
  original_text?: string;
  detected_language?: string;
  translated_text?: string;
  results: Array<{
    gloss: { gloss: string[] };
    signs: SignLookup[];
  }>;
  error?: string;
}

export interface LookupResponse extends SignLookup {
  signs?: SignLookup[];
}

const configuredApiUrl = import.meta.env.VITE_API_URL?.trim();
export const API_BASE_URL = (configuredApiUrl || '/api').replace(/\/+$/, '');

function requestUrl(path: string): string {
  if (Capacitor.isNativePlatform() && !/^https?:\/\//i.test(API_BASE_URL)) {
    throw new Error('Android needs a deployed API URL. Set the VITE_API_URL GitHub Actions variable and rebuild the APK.');
  }
  return `${API_BASE_URL}${path}`;
}

export function resolveSignUrl(url: string): string {
  if (url.startsWith('/')) return url;
  if (/^https?:\/\//i.test(url)) {
    const filename = new URL(url).pathname.split('/').pop();
    return filename ? `/signs/${encodeURIComponent(decodeURIComponent(filename))}` : url;
  }
  return url;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), init?.method === 'POST' && init.body instanceof FormData ? 45_000 : 12_000);
  try {
    const response = await fetch(requestUrl(path), {
      ...init,
      signal: controller.signal,
      headers: {
        ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const detail = body && typeof body === 'object' && 'detail' in body
        ? String((body as { detail: unknown }).detail)
        : `Request failed (${response.status})`;
      throw new Error(detail);
    }
    return await response.json() as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('The server took too long to respond. Please retry.');
    }
    if (error instanceof TypeError) {
      throw new Error('Could not reach SignVision. Check your connection and server URL.');
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

export function processSentence(text: string, language: string): Promise<ProcessResponse> {
  return request<ProcessResponse>('/process', {
    method: 'POST',
    body: JSON.stringify({ text, language }),
  });
}

export function transcribeAudio(audio: Blob, language = 'auto'): Promise<{ success: boolean; text: string }> {
  const extensions: Record<string, string> = {
    'audio/webm': 'webm',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
    'audio/mpeg': 'mp3',
  };
  const mimeType = audio.type.split(';', 1)[0].toLowerCase();
  const form = new FormData();
  form.append('file', audio, `recording.${extensions[mimeType] || 'webm'}`);
  if (language) form.append('language', language);
  return request('/transcribe', { method: 'POST', body: form });
}

export async function lookupWordApi(word: string): Promise<LookupResponse> {
  const result = await request<LookupResponse>(`/lookup/${encodeURIComponent(word.trim())}`);
  return {
    ...result,
    s3_url: result.found && result.s3_url ? resolveSignUrl(result.s3_url) : result.s3_url,
    signs: result.signs?.map(item => (
      item.found && item.s3_url ? { ...item, s3_url: resolveSignUrl(item.s3_url) } : item
    )),
  };
}

export function searchWords(query: string, limit = 5): Promise<{
  success: boolean;
  query: string;
  results: Array<{ word: string; similarity: number }>;
}> {
  const params = new URLSearchParams({ query: query.trim(), limit: String(limit) });
  return request(`/search?${params}`);
}

export function healthCheck(): Promise<{ status: string }> {
  return request('/health');
}
