import signLanguageData from '../data/sign_language_data.json';

type DictionaryEntry = {
  anchors?: string[];
  category?: string;
  s3_url?: string;
};

const dictionary = signLanguageData as Record<string, DictionaryEntry>;

export function getWordCount(): number {
  return Object.keys(dictionary).length;
}

export function autocomplete(value: string, limit = 8): string[] {
  const query = value.trim().toUpperCase().replace(/\s+/g, ' ');
  if (!query) return [];
  const candidates: Array<{ word: string; rank: number }> = [];
  for (const [word, entry] of Object.entries(dictionary)) {
    if (!entry.s3_url) continue;
    if (word === query) candidates.push({ word, rank: 0 });
    else if (word.startsWith(query)) candidates.push({ word, rank: 1 });
    else if (word.includes(query)) candidates.push({ word, rank: 2 });
    else if (entry.anchors?.some(anchor => anchor.toUpperCase().startsWith(query))) {
      candidates.push({ word, rank: 3 });
    }
  }
  return candidates
    .sort((left, right) => left.rank - right.rank || left.word.localeCompare(right.word))
    .slice(0, limit)
    .map(candidate => candidate.word);
}
