import type { ChatMessage } from './types';

export const PRELOAD_TAIL = 48;
export const PRELOAD_CONVERSATIONS = 3;
export const HISTORY_CACHE_AGE_MS = 5 * 60_000;
const MAX_CACHED_CONVERSATIONS = 6;
const MAX_CACHED_MESSAGES = 200;
const MAX_CACHED_CHARS = 400_000;

export type CachedHistory = {
  messages: ChatMessage[];
  hasOlder: boolean;
  savedAt: number;
};

export function rememberHistory(cache: Map<string, CachedHistory>, sessionId: string, messages: ChatMessage[], hasOlder: boolean) {
  const recent: ChatMessage[] = [];
  let chars = 0;
  for (let index = messages.length - 1; index >= 0 && recent.length < MAX_CACHED_MESSAGES; index--) {
    chars += JSON.stringify(messages[index]).length;
    if (chars > MAX_CACHED_CHARS) break;
    recent.push(messages[index]);
  }
  cache.delete(sessionId);
  if (!recent.length) return;
  cache.set(sessionId, {
    messages: recent.reverse(),
    hasOlder: hasOlder || recent.length < messages.length,
    savedAt: Date.now(),
  });
  if (cache.size > MAX_CACHED_CONVERSATIONS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function cachedHistory(cache: Map<string, CachedHistory>, sessionId: string) {
  const entry = cache.get(sessionId);
  if (entry && Date.now() - entry.savedAt < HISTORY_CACHE_AGE_MS) return entry;
  cache.delete(sessionId);
  return undefined;
}

export function canPreloadHistory() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return document.visibilityState === 'visible' && navigator.onLine && !connection?.saveData;
}
