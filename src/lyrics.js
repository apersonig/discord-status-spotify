// Synced lyrics come from LRCLIB (free, no API key). When LRCLIB has no synced
// lyrics (for example only plain lyrics), lrcmux is used as a fallback.
// Docs: https://lrclib.net/docs and https://lrcmux.dev/docs
const BASE_URL = 'https://lrclib.net/api';
const LYRCMUX_URL = 'https://api.lrcmux.dev/get';
const USER_AGENT = 'DiscordLyricsStatus/1.0 (https://github.com/Shiin2ii/discord-status-spotify)';
const MAX_CACHE_ENTRIES = 500;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_DURATION_DIFF_S = 20;

/** In-memory cache: trackId → lyricsArray | null */
const cache = new Map();

function cacheSet(key, value) {
  // Drop the oldest entry when the cache gets too big.
  if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, value);
}

// ── LRC parser ────────────────────────────────────────────────────────────────

// Prompt lines that LRCLIB files sometimes contain on timed lines: section
// labels like [Chorus] or (Instrumental), repeat marks like (x2), and empty or
// symbol-only lines like "♪" or "...". They are not lyrics, so they are skipped.
const PROMPT_WORDS = new Set([
  'intro', 'outro', 'verse', 'pre', 'post', 'chorus', 'hook', 'bridge',
  'refrain', 'interlude', 'instrumental', 'break', 'breakdown', 'drop',
  'solo', 'guitar', 'drum', 'piano', 'bass', 'music', 'musical', 'skit',
  'spoken', 'talking', 'applause', 'fade', 'end', 'part', 'repeat', 'x',
]);
const BARE_PROMPT =
  /^(?:instrumental|music|interlude|musical interlude|intro|outro|chorus|pre[- ]?chorus|post[- ]?chorus|verse|bridge|hook|refrain|break|breakdown|guitar solo|drum solo|piano solo|solo|skit|applause)(?:\s*\d+)?$/i;
const REPEAT_PROMPT =
  /^(?:(?:x|×)\s*\d+|\d+\s*(?:x|×)|x|repeat(?:\s+\d+(?:\s*times?)?)?)$/i;

function stripTrailingPunctuation(text) {
  return text.replace(/[:.\-–—]+$/, '').trim();
}

/** True when every word is a section keyword or a number, e.g. "Verse 1". */
function isPromptLabel(text) {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length === 0 || !words.some((w) => /\p{L}/u.test(w))) return false;
  return words.every(
    (w) => /^\d+$/.test(w) || /^(?:x|×)\d+$/.test(w) || /^\d+(?:x|×)$/.test(w) || PROMPT_WORDS.has(w)
  );
}

/** True for empty lines and non-lyric prompt lines (markers, labels, symbols). */
function isPromptLine(text) {
  const trimmed = text.trim();
  if (!trimmed) return true;
  // No letters or numbers at all: "♪", "♫", "...", "—".
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return true;

  // Wrapped prompt: "[Chorus]", "(Instrumental)", "[Verse 1: Artist]", "(x2)".
  const wrapped = trimmed.match(/^[\[(]([^\[\]()]+)[\])]$/);
  if (wrapped) {
    const inner = wrapped[1].trim();
    if (!/[\p{L}\p{N}]/u.test(inner)) return true;
    if (isPromptLabel(inner) || REPEAT_PROMPT.test(stripTrailingPunctuation(inner))) return true;
    const head = inner.split(/[:\-–—]/)[0].trim();
    if (head !== inner && isPromptLabel(head)) return true;
  }

  // Bare prompt: "Instrumental", "Chorus:", "x2".
  return BARE_PROMPT.test(trimmed) || REPEAT_PROMPT.test(trimmed);
}

/** Convert a fractional-seconds string ("3", "34", "345") to milliseconds. */
function fractionToMs(frac) {
  if (!frac) return 0;
  return parseInt(frac.padEnd(3, '0').slice(0, 3), 10);
}

/**
 * Parse an LRC string into an array of { timeMs, text } objects.
 * Supports [mm:ss], [mm:ss.xx], [mm:ss.xxx], multiple timestamps per line,
 * and any number of minute digits.
 */
function parseLRC(lrc) {
  const lines = [];
  const timeTag = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  // Enhanced LRC word timestamps (<mm:ss.xx>) are not lyrics text.
  const wordTag = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;

  for (const rawLine of lrc.split(/\r?\n/)) {
    const tags = [...rawLine.matchAll(timeTag)];
    if (tags.length === 0) continue;

    const text = rawLine.replace(timeTag, '').replace(wordTag, '').trim();
    // Skip empty and prompt lines so they never clear the current lyric.
    if (isPromptLine(text)) continue;

    for (const [, mm, ss, frac] of tags) {
      const ms =
        parseInt(mm, 10) * 60_000 +
        parseInt(ss, 10) * 1_000 +
        fractionToMs(frac);
      lines.push({ timeMs: ms, text });
    }
  }

  return lines.sort((a, b) => a.timeMs - b.timeMs);
}

/** True when a LRCLIB record has non-empty synced (LRC) lyrics. */
function hasSyncedLyrics(record) {
  return typeof record?.syncedLyrics === 'string' && record.syncedLyrics.length > 0;
}

// ── Text filter ───────────────────────────────────────────────────────────────

// The n-word with a soft "a" or a hard "r", including plurals and slang forms.
const N_WORD = /\bn+i+g{2,}[ae]h?r?[sz]?\b/gi;

/** Replace each letter of the n-word (soft "a" and hard "r" forms) with "*". */
export function censorText(text) {
  return text.replace(N_WORD, (match) => '*'.repeat(match.length));
}

// ── Public API ────────────────────────────────────────────────────────────────

// ── Lookup helpers ────────────────────────────────────────────────────────────

/** Lowercase, strip accents and punctuation — for loose name comparison. */
function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Remove common Spotify suffixes such as "- Remastered 2011" or "(feat. X)". */
function cleanTrackName(trackName) {
  return String(trackName || '')
    .replace(
      /\s*[\(\[][^)\]]*\b(?:feat|ft|with|remaster(?:ed)?|radio edit|single version|album version|live|acoustic|mono|stereo|deluxe|explicit|from)\b[^)\]]*[\)\]]/gi,
      ''
    )
    .replace(
      /\s+[-–—]\s+(?:remaster(?:ed)?(?:\s+\d{4})?|radio edit|single version|album version|live|acoustic|mono|stereo)\b.*$/i,
      ''
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** First artist in a list like "Artist A, Artist B" or "Artist A feat. Artist B". */
function primaryArtist(artistName) {
  const first = String(artistName || '').split(/\s*(?:,|&|;|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*/i)[0];
  return (first || '').trim();
}

function fetchLRCLIB(endpoint, params) {
  return fetch(`${BASE_URL}/${endpoint}?${new URLSearchParams(params)}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

/** True when a synced result is clearly the wrong kind of recording. */
function isWrongVersion(candidateTitle, trackName) {
  if (/instrumental|karaoke|off[- ]?vocal|acapella/i.test(trackName)) return false;
  return /\b(?:instrumental|karaoke|off[- ]?vocal|tribute|made famous by)\b/i.test(candidateTitle || '');
}

/** Pick the best synced result by track length, or null when none is close. */
function pickBestSynced(results, trackName, durationMs) {
  if (!Array.isArray(results)) return null;

  const candidates = results.filter(
    (r) => hasSyncedLyrics(r) && !isWrongVersion(r.trackName, trackName)
  );
  if (candidates.length === 0) return null;

  if (durationMs > 0) {
    const targetSec = durationMs / 1000;
    candidates.sort(
      (a, b) => Math.abs((a.duration ?? 0) - targetSec) - Math.abs((b.duration ?? 0) - targetSec)
    );
    // Reject matches whose length differs too much (wrong version of the song).
    if (Math.abs((candidates[0].duration ?? 0) - targetSec) > MAX_DURATION_DIFF_S) return null;
  }

  return candidates[0];
}

/** Loose title/artist check for free-text results, which can match other fields. */
function titleMatches(targetTitle, candidateTitle, artistName, candidateArtist) {
  const a = normalize(cleanTrackName(targetTitle));
  const b = normalize(cleanTrackName(candidateTitle));
  if (!a || !b) return false;
  if (a === b || b.includes(a) || a.includes(b)) return true;

  const targetWords = a.split(' ').filter((w) => w.length > 1);
  const candidateWords = b.split(' ');
  if (targetWords.length > 0) {
    const hits = targetWords.filter((w) => candidateWords.includes(w)).length;
    if (hits / targetWords.length >= 0.6) return true;
  }

  // Fall back to an artist match for titles that differ (translation, edit name).
  const targetArtist = normalize(primaryArtist(artistName));
  const candidatePrimary = normalize(primaryArtist(candidateArtist));
  return (
    !!targetArtist &&
    !!candidatePrimary &&
    (candidatePrimary.includes(targetArtist) || targetArtist.includes(candidatePrimary))
  );
}

/**
 * Search LRCLIB for a synced match when the exact /get lookup fails.
 * Tries the full names first, then cleaned title and main artist variants.
 * Returns the best result with syncedLyrics, or null.
 */
async function searchLyrics(trackName, artistName, durationMs) {
  const queries = [];
  const addQuery = (params) => {
    const key = JSON.stringify(params);
    if (!queries.some((q) => q.key === key)) queries.push({ key, params });
  };

  const clean = cleanTrackName(trackName) || trackName;
  const primary = primaryArtist(artistName) || artistName;
  const hasClean = normalize(clean) !== normalize(trackName);
  const hasPrimary = normalize(primary) !== normalize(artistName);

  addQuery({ track_name: trackName, artist_name: artistName });
  if (hasClean) addQuery({ track_name: clean, artist_name: artistName });
  if (hasPrimary) addQuery({ track_name: trackName, artist_name: primary });
  if (hasClean && hasPrimary) addQuery({ track_name: clean, artist_name: primary });
  addQuery({ q: `${clean} ${primary}` });

  for (const { params } of queries) {
    const res = await fetchLRCLIB('search', params);
    // Throw on HTTP errors (429, 5xx, …) so the caller does not cache this
    // as a final "not found" — it should retry later.
    if (!res.ok) throw new Error(`LRCLIB search HTTP ${res.status}`);

    let results = await res.json();
    if ('q' in params && Array.isArray(results)) {
      results = results.filter((r) =>
        titleMatches(trackName, r?.trackName, artistName, r?.artistName)
      );
    }

    const best = pickBestSynced(results, trackName, durationMs);
    if (best) return best;
  }

  return null;
}

async function fetchFromLRCLIB(trackName, artistName, albumName, durationMs) {
  const params = { track_name: trackName, artist_name: artistName };
  if (albumName) params.album_name = albumName;
  if (durationMs > 0) params.duration = Math.round(durationMs / 1000).toString();

  const res = await fetchLRCLIB('get', params);

  if (res.status === 404) {
    // Exact lookup failed (album or duration can differ slightly) — try search.
    return searchLyrics(trackName, artistName, durationMs);
  }
  if (!res.ok) {
    throw new Error(`LRCLIB HTTP ${res.status}`);
  }

  const data = await res.json();
  // The exact match can be a plain-lyrics-only record while another LRCLIB
  // entry for the same song has synced lyrics — search for one.
  if (!hasSyncedLyrics(data)) {
    return searchLyrics(trackName, artistName, durationMs);
  }
  return data;
}

/** Fallback source: lrcmux (line-synced LRC, no API key). */
async function fetchFromLrcmux(trackName, artistName, albumName, durationMs) {
  const params = new URLSearchParams({
    artist: artistName,
    title: trackName,
    format: 'lrc',
    level: 'line',
    strict: 'true',
  });
  if (albumName) params.set('album', albumName);
  if (durationMs > 0) params.set('duration', String(Math.round(durationMs / 1000)));

  const res = await fetch(`${LYRCMUX_URL}?${params}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  // No line-synced lyrics for this track.
  if (res.status === 400 || res.status === 404 || res.status === 422) return null;
  if (!res.ok) throw new Error(`lrcmux HTTP ${res.status}`);

  const lrc = await res.text();
  return lrc && lrc.includes('[') ? lrc : null;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Fetch and parse synced lyrics. LRCLIB is the primary source; lrcmux is the
 * fallback when LRCLIB has no synced lyrics or is unavailable.
 * Returns an array of { timeMs, text } or null if not found.
 *
 * @param {string} trackId    Spotify/synthetic track ID (for caching only)
 * @param {string} trackName
 * @param {string} artistName
 * @param {string} albumName
 * @param {number} durationMs
 * @returns {Promise<Array<{timeMs: number, text: string}>|null>}
 */
export async function getLyrics(trackId, trackName, artistName, albumName = '', durationMs = 0) {
  if (cache.has(trackId)) {
    return cache.get(trackId);
  }

  let lrclibError = null;
  let record = null;
  try {
    record = await fetchFromLRCLIB(trackName, artistName, albumName, durationMs);
  } catch (err) {
    lrclibError = err;
    console.error('[Lyrics] LRCLIB error:', err.message);
  }

  let lines = hasSyncedLyrics(record) ? parseLRC(record.syncedLyrics) : [];
  let source = 'LRCLIB';
  let fallbackError = null;

  if (lines.length === 0) {
    let fallbackLrc = null;
    try {
      fallbackLrc = await fetchFromLrcmux(trackName, artistName, albumName, durationMs);
    } catch (err) {
      fallbackError = err;
      console.error('[Lyrics] lrcmux error:', err.message);
    }

    if (fallbackLrc) lines = parseLRC(fallbackLrc);
    source = 'lrcmux';
  }

  if (lines.length === 0) {
    // Transient failures are not cached — the app will retry shortly.
    if (lrclibError || fallbackError) return null;

    console.log(`[Lyrics] No synced lyrics found for "${trackName}" by ${artistName}`);
    cacheSet(trackId, null);
    return null;
  }

  console.log(`[Lyrics] Loaded ${lines.length} synced lines for "${trackName}" (${source})`);
  cacheSet(trackId, lines);
  return lines;
}
