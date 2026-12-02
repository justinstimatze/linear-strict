/**
 * The duplicate check before filing: which open tickets on the team already
 * cover the same ground, found by Linear's own semanticSearch (vector search
 * with reranking), filtered to the team's open tickets. It is asked twice at
 * once, with the title alone and with the title and the description, and the
 * two rankings are merged by reciprocal rank fusion: a long query buries the
 * title's meaning, and the title alone misses what only the description says.
 * searchIssues on the title stands in only when semanticSearch fails.
 *
 * On 49 pairs of tickets agents had linked as related, replayed against the
 * tickets open when each was filed (about a thousand) with the earlier
 * ticket's identifier blanked out of the new one's text, the merged top 15
 * held the earlier ticket for 33, as many as a reasoning model reading every
 * open title named, in about a second instead of 50. The title and
 * description alone held it for 17, the title alone for 31. A model judging
 * the top 20 named it for 27 at best, and added two to four seconds. So no
 * model reads the candidates: the filer, an agent that already reads the
 * request, sees all fifteen and decides. Neither search returns a score, so
 * there is no threshold to tune.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Gql } from './graphql.js';
import { defaultStateDir } from './sign-off-store.js';

/** How many of the closest open tickets a filer has to account for. */
export const OVERLAP_SHOWN = 15;
/** Longest new_because, so the reason reads as one plain sentence. */
export const NEW_BECAUSE_MAX = 300;
/** Linear refuses a semanticSearch query over 1,024 characters. */
const QUERY_CHARS = 1000;
/** Reciprocal rank fusion's damping constant, the usual 60. */
const RRF_K = 60;

const CLOSED = ['completed', 'canceled', 'duplicate'];

export const OVERLAP_QUERY = `query StrictOverlap($query: String!, $team: String!, $max: Int!) {
  semanticSearch(query: $query, types: [issue], maxResults: $max, filters: {
    issues: { team: { key: { eqIgnoreCase: $team } }, state: { type: { nin: ${JSON.stringify(CLOSED)} } } }
  }) { results { issue { identifier title url state { name } } } }
}`;

export const OVERLAP_KEYWORD_QUERY = `query StrictOverlapKeyword($term: String!, $team: String!, $first: Int!) {
  searchIssues(term: $term, first: $first, filter: {
    team: { key: { eqIgnoreCase: $team } }, state: { type: { nin: ${JSON.stringify(CLOSED)} } }
  }) { nodes { identifier title url state { name } } }
}`;

export interface Candidate {
  identifier: string;
  title: string;
  state: string | null;
  url: string;
}

interface FoundIssue {
  identifier: string;
  title: string;
  url: string;
  state: { name: string } | null;
}

const candidate = (issue: FoundIssue): Candidate => ({
  identifier: issue.identifier,
  title: issue.title,
  state: issue.state?.name ?? null,
  url: issue.url,
});

/** Merges rankings, most relevant first: each list adds 1 / (k + rank) to a ticket's score. */
function fuse(rankings: FoundIssue[][]): FoundIssue[] {
  const scored = new Map<string, { issue: FoundIssue; score: number }>();
  for (const ranking of rankings)
    ranking.forEach((issue, index) => {
      const entry = scored.get(issue.identifier) ?? { issue, score: 0 };
      entry.score += 1 / (RRF_K + index + 1);
      scored.set(issue.identifier, entry);
    });
  // A stable sort keeps the first ranking's order on ties.
  return [...scored.values()].sort((a, b) => b.score - a.score).map((e) => e.issue);
}

/**
 * The open tickets on the team closest to the new one, most relevant first,
 * at most OVERLAP_SHOWN. One semanticSearch failing leaves the other's
 * ranking; both failing falls back to searchIssues, and `fallback` says so;
 * all of them failing throws.
 */
export async function overlapCandidates(
  gql: Gql,
  team: string,
  title: string,
  description: string | undefined,
): Promise<{ candidates: Candidate[]; fallback?: string }> {
  const semantic = (query: string) =>
    gql<{ semanticSearch: { results: { issue: FoundIssue | null }[] } }>(OVERLAP_QUERY, {
      query: query.slice(0, QUERY_CHARS),
      team,
      max: OVERLAP_SHOWN,
    }).then((data) => data.semanticSearch.results.flatMap(({ issue }) => (issue ? [issue] : [])));
  const queries = [title];
  if (description?.trim()) queries.push(`${title}\n\n${description}`);
  const settled = await Promise.allSettled(queries.map(semantic));
  const rankings = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
  if (rankings.length > 0)
    return { candidates: fuse(rankings).slice(0, OVERLAP_SHOWN).map(candidate) };
  const failed = settled.find((s) => s.status === 'rejected');
  const reason = failed?.status === 'rejected' ? errorText(failed.reason) : 'no answer';
  try {
    const data = await gql<{ searchIssues: { nodes: FoundIssue[] } }>(OVERLAP_KEYWORD_QUERY, {
      term: title,
      team,
      first: OVERLAP_SHOWN,
    });
    return {
      candidates: data.searchIssues.nodes.slice(0, OVERLAP_SHOWN).map(candidate),
      fallback: `Linear's semanticSearch failed (${reason}), so keyword search on the title found these`,
    };
  } catch {
    throw failed?.status === 'rejected' ? failed.reason : new Error('the searches failed');
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function listed(candidates: Candidate[]) {
  return candidates
    .map((c) => `- ${c.identifier} [${c.state ?? 'no state'}] ${c.title}`)
    .join('\n');
}

/**
 * The refusal create_issue throws, carrying the close tickets as data so a
 * program filing tickets (with its own judge) can decide without parsing
 * the message. `missing` is what distinct_from left out.
 */
export class OverlapRefusal extends Error {
  readonly candidates: Candidate[];
  readonly missing: Candidate[];
  constructor(message: string, candidates: Candidate[], missing: Candidate[]) {
    super(message);
    this.name = 'OverlapRefusal';
    this.candidates = candidates;
    this.missing = missing;
  }
}

/**
 * Refuses a new ticket that hasn't accounted for every close open ticket:
 * each has to be named in distinct_from, with one new_because covering why
 * the work is none of theirs. Returns nothing when the filing may go ahead.
 */
export function overlapRefusal(
  candidates: Candidate[],
  newBecause: string | undefined,
  distinctFrom: string[],
): OverlapRefusal | null {
  if (candidates.length === 0) return null;
  const named = new Set(distinctFrom.map((id) => id.trim().toUpperCase()));
  const missing = candidates.filter((c) => !named.has(c.identifier.toUpperCase()));
  const options = `For each, decide which it is (a match on a shared name alone is separate work; say so in new_because):
- The new work is part of it: file under it, with parent set to it.
- The new work widens it: file nothing. Widen that ticket instead (set_state adding to its Done when, or a comment), so one ticket carries the whole change.
- It is separate from every one of them: retry with new_because (one sentence, at most ${String(NEW_BECAUSE_MAX)} characters, on why this can't be part of any of them) and distinct_from listing each identifier above. The reason is posted on the new ticket.`;
  if (newBecause === undefined) {
    return new OverlapRefusal(
      `Nothing was filed: these open tickets on the team are the closest to this one, and a new ticket has to show it isn't one of them.\n${listed(candidates)}\n\n${options}`,
      candidates,
      missing,
    );
  }
  if (missing.length > 0) {
    return new OverlapRefusal(
      `Nothing was filed: new_because has to account for every close open ticket, and distinct_from leaves out:\n${listed(missing)}\n\nThe closest tickets can change between calls. ${options}`,
      candidates,
      missing,
    );
  }
  return null;
}

/** How long a find_overlaps result stands in for create_issue's own search. */
export const OVERLAP_CHECK_TTL_MS = 60 * 60 * 1000;

/**
 * One find_overlaps result, kept so create_issue can judge distinct_from
 * against the tickets the filer was actually shown rather than a second
 * search that may rank differently, or include a ticket filed in between.
 */
export interface OverlapCheck {
  team: string;
  /** overlapTextHash of the title and description that were searched. */
  hash: string;
  candidates: Candidate[];
  /** Epoch milliseconds. */
  at: number;
}

export interface OverlapCheckStore {
  put(id: string, check: OverlapCheck): void;
  get(id: string): OverlapCheck | null;
}

/** The text a check covers: the title and description, whitespace at either end ignored. */
export function overlapTextHash(title: string, description: string | undefined): string {
  return createHash('sha256')
    .update(`${title.trim()}\n${(description ?? '').trim()}`)
    .digest('hex')
    .substring(0, 16);
}

export const newCheckId = () => `ovl_${randomBytes(9).toString('hex')}`;

export function memoryOverlapCheckStore(): OverlapCheckStore {
  const checks = new Map<string, OverlapCheck>();
  return {
    put: (id, check) => void checks.set(id, check),
    get: (id) => checks.get(id) ?? null,
  };
}

/**
 * Checks on the machine running the server, so a token refresh or a restart
 * within the hour keeps them. Expired ones are dropped on each write.
 */
export function fileOverlapCheckStore(
  file = path.join(defaultStateDir(), 'overlap-checks.json'),
  now: () => number = Date.now,
): OverlapCheckStore {
  const load = (): Record<string, OverlapCheck> => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Record<string, OverlapCheck>;
    } catch {
      return {};
    }
  };
  return {
    put: (id, check) => {
      const kept = Object.fromEntries(
        Object.entries(load()).filter(([, c]) => now() - c.at < OVERLAP_CHECK_TTL_MS),
      );
      kept[id] = check;
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${String(process.pid)}.tmp`;
      writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
      renameSync(tmp, file);
    },
    get: (id) => load()[id] ?? null,
  };
}

/**
 * The candidates an overlap_check stands for, or why it can't be used. The
 * check holds only for the same team and the same text, within the hour.
 */
export function checkedCandidates(
  store: OverlapCheckStore,
  id: string,
  team: string,
  hash: string,
  now: number,
): Candidate[] {
  const check = store.get(id.trim());
  if (!check || now - check.at >= OVERLAP_CHECK_TTL_MS)
    throw new Error(
      `Nothing was filed: overlap_check ${id} is unknown or over an hour old. Call find_overlaps again and file with its check_id.`,
    );
  if (check.team.toUpperCase() !== team.toUpperCase() || check.hash !== hash)
    throw new Error(
      `Nothing was filed: overlap_check ${id} was for different text than this ticket's title and description. Call find_overlaps with the text you are filing and use its check_id.`,
    );
  return check.candidates;
}

export function newBecauseArg(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const reason = value.trim().replace(/\s+/g, ' ');
  if (reason.length > NEW_BECAUSE_MAX)
    throw new Error(
      `Nothing was filed: new_because is ${String(reason.length)} characters; keep it to one sentence of at most ${String(NEW_BECAUSE_MAX)}.`,
    );
  return reason;
}
