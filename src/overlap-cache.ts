/**
 * find_overlaps' answers, kept for an hour so create_issue's own overlap
 * check can reuse one instead of a second model call (about 30 s) when the
 * ticket it files reads the same as the text find_overlaps was given. Keyed
 * by team and a hash of the text with case and whitespace folded. Only model
 * answers are kept: the searches are fast, and a failed model call should be
 * tried again at filing time.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Candidate } from './overlap.js';
import { defaultStateDir } from './sign-off-store.js';

/** How long an answer is reused. */
export const OVERLAP_CACHE_MS = 60 * 60 * 1000;

export interface OverlapCache {
  get(key: string, now: number): Candidate[] | null;
  put(key: string, candidates: Candidate[], now: number): void;
}

/** The text with case and runs of whitespace folded, so a re-wrapped copy hashes the same. */
export function normalizeOverlapText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function overlapCacheKey(team: string, text: string): string {
  return createHash('sha256')
    .update(`${team.trim().toUpperCase()}\n${normalizeOverlapText(text)}`)
    .digest('hex');
}

interface Entry {
  at: number;
  candidates: Candidate[];
}

const fresh = (entry: Entry | undefined, now: number): entry is Entry =>
  entry !== undefined && now - entry.at >= 0 && now - entry.at < OVERLAP_CACHE_MS;

export function memoryOverlapCache(): OverlapCache {
  const entries = new Map<string, Entry>();
  return {
    get: (key, now) => {
      const entry = entries.get(key);
      return fresh(entry, now) ? entry.candidates : null;
    },
    put: (key, candidates, now) => {
      for (const [k, e] of entries) if (!fresh(e, now)) entries.delete(k);
      entries.set(key, { at: now, candidates });
    },
  };
}

export function defaultOverlapCachePath(): string {
  return path.join(defaultStateDir(), 'overlaps.json');
}

/**
 * The cache in one JSON file in the state dir, so separate server processes
 * (one per MCP client) share it. A file that won't read is treated as empty:
 * a lost entry costs one model call, never a refused filing.
 */
export function fileOverlapCache(file = defaultOverlapCachePath()): OverlapCache {
  const load = (): Record<string, Entry> => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Record<string, Entry>;
    } catch {
      return {};
    }
  };
  return {
    get: (key, now) => {
      const entry = load()[key];
      return fresh(entry, now) ? entry.candidates : null;
    },
    put: (key, candidates, now) => {
      const entries = Object.fromEntries(Object.entries(load()).filter(([, e]) => fresh(e, now)));
      entries[key] = { at: now, candidates };
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${String(process.pid)}.tmp`;
        writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
        renameSync(tmp, file);
      } catch (error) {
        process.stderr.write(
          `linear-strict: could not keep find_overlaps' answer: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    },
  };
}

/**
 * `LINEAR_STRICT_FIND_OVERLAPS_DEADLINE_MS`: how long find_overlaps waits for
 * the model before Linear's searches answer instead. Unset: no deadline.
 */
export function findOverlapsDeadlineFromEnv(
  env: Record<string, string | undefined>,
): number | undefined {
  const raw = env['LINEAR_STRICT_FIND_OVERLAPS_DEADLINE_MS']?.trim();
  if (!raw) return undefined;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms <= 0)
    throw new Error(
      'LINEAR_STRICT_FIND_OVERLAPS_DEADLINE_MS must be a whole number of milliseconds',
    );
  return ms;
}
