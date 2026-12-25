import { Preferences } from '@capacitor/preferences';

export async function readPreference<T>(key: string, fallback: T): Promise<T> {
  try {
    const { value } = await Preferences.get({ key });
    return value === null ? fallback : JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export async function writePreference<T>(key: string, value: T): Promise<void> {
  await Preferences.set({ key, value: JSON.stringify(value) });
}
