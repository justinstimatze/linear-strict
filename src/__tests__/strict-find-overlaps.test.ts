import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { memoryClaimStore } from '../claims.js';
import type { OverlapReader } from '../overlap-model.js';
import {
  type OverlapCache,
  fileOverlapCache,
  memoryOverlapCache,
  overlapCacheKey,
} from '../overlap-cache.js';
import { StrictLinear } from '../strict-linear.js';
import { strictToolDefinitions, strictToolHandlers } from '../tools.js';
import { type FakeState, fakeGql, fakeState } from './strict-fake-linear.helper.js';

const team = [
  {
    identifier: 'ENG-7',
    title: 'Deleted chats survive in the logs',
    state: 'Triage',
    stateType: 'triage',
    updatedAt: '2026-09-20T00:00:00Z',
  },
  {
    identifier: 'ENG-12',
    title: 'Log drain keeps chats',
    state: 'Backlog',
    stateType: 'backlog',
    updatedAt: '2026-09-21T00:00:00Z',
  },
];

function setup(options: {
  reader?: OverlapReader;
  cache?: OverlapCache;
  overrides?: Partial<FakeState>;
  clock?: { at: number };
}) {
  const state = fakeState({
    teamTickets: structuredClone(team),
    closeTickets: [
      { identifier: 'ENG-7', title: 'Deleted chats survive in the logs', state: 'Triage' },
    ],
    ...options.overrides,
  });
  const clock = options.clock ?? { at: new Date('2026-09-24T12:00:00Z').getTime() };
  const strict = new StrictLinear({
    gql: fakeGql(state),
    claims: memoryClaimStore(),
    now: () => new Date(clock.at),
    overlapReader: options.reader,
    overlapCache: options.cache ?? memoryOverlapCache(),
  });
  return { state, strict, clock };
}

function countingReader(): { reader: OverlapReader; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    reader: (_list, ticket) => {
      calls.push(ticket);
      return Promise.resolve([
        { identifier: 'ENG-12', reason: 'both change how long the log drain keeps chats' },
      ]);
    },
  };
}

describe('find_overlaps', () => {
  it('names the close open tickets with why, through the model create_issue uses', async () => {
    const { reader, calls } = countingReader();
    const { strict } = setup({ reader });
    const result = await strict.findOverlaps(
      'eng',
      'Logs keep chats\n\nThe drain never expires them.',
    );
    expect(result).toEqual({
      team: 'ENG',
      overlaps: [
        {
          identifier: 'ENG-12',
          title: 'Log drain keeps chats',
          state: 'Backlog',
          url: expect.any(String) as string,
          why: 'both change how long the log drain keeps chats',
        },
      ],
      method: 'model',
    });
    expect(calls).toEqual([
      'THE NEW TICKET\nTitle: Logs keep chats\n\nThe drain never expires them.',
    ]);
  });

  it('lets create_issue reuse the answer for the same text instead of a second model call', async () => {
    const { reader, calls } = countingReader();
    const { strict } = setup({ reader });
    await strict.findOverlaps('ENG', 'Logs keep chats');
    // Filed with different case and spacing: the same text once folded.
    await expect(
      strict.createIssue({ team: 'ENG', title: '  logs KEEP   chats ', project_id: 'p-alpha' }),
    ).rejects.toMatchObject({
      name: 'OverlapRefusal',
      candidates: [{ identifier: 'ENG-12', why: 'both change how long the log drain keeps chats' }],
    });
    expect(calls).toHaveLength(1);
    // And a second find_overlaps on the same text is answered from the cache too.
    const again = await strict.findOverlaps('ENG', 'Logs keep chats');
    expect(again.method).toBe('cache');
    expect(calls).toHaveLength(1);
  });

  it('reads again when the filed text differs, or the hour has passed', async () => {
    const { reader, calls } = countingReader();
    const { strict, clock } = setup({ reader });
    await strict.findOverlaps('ENG', 'Logs keep chats');
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Logs keep chats forever', project_id: 'p-alpha' }),
    ).rejects.toMatchObject({ name: 'OverlapRefusal' });
    expect(calls).toHaveLength(2);
    clock.at += 61 * 60 * 1000;
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Logs keep chats', project_id: 'p-alpha' }),
    ).rejects.toMatchObject({ name: 'OverlapRefusal' });
    expect(calls).toHaveLength(3);
  });

  it("says when Linear's searches stood in for a failing model, and keeps nothing for create_issue", async () => {
    let calls = 0;
    const { strict } = setup({
      reader: () => {
        calls += 1;
        return Promise.reject(new Error('529 overloaded'));
      },
    });
    const result = await strict.findOverlaps('ENG', 'Logs keep chats');
    expect(result.method).toBe('search');
    expect(result.fallback).toMatch(/529 overloaded.*searches/);
    expect(result.overlaps.map((o) => o.identifier)).toContain('ENG-7');
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Logs keep chats', project_id: 'p-alpha' }),
    ).rejects.toMatchObject({ name: 'OverlapRefusal' });
    expect(calls).toBe(2);
  });

  it('says the searches answered when no model is configured', async () => {
    const { strict } = setup({});
    const result = await strict.findOverlaps('ENG', 'Logs keep chats');
    expect(result.method).toBe('search');
    expect(result.fallback).toMatch(/no model/);
  });

  it('refuses an unknown team and empty text', async () => {
    const { strict } = setup({});
    await expect(strict.findOverlaps('NOPE', 'x')).rejects.toThrow(/No team with key "NOPE"/);
    await expect(strict.findOverlaps('ENG', '   ')).rejects.toThrow(/text is empty/);
  });

  it('is a read tool the server offers', async () => {
    const tool = strictToolDefinitions.find((t) => t.name === 'find_overlaps');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
    const { reader } = countingReader();
    const { strict } = setup({ reader });
    const out = (await strictToolHandlers(strict)['find_overlaps']?.({
      team: 'ENG',
      text: 'Logs keep chats',
    })) as { method: string };
    expect(out.method).toBe('model');
  });
});

describe('the overlap cache file', () => {
  it('shares an answer across processes for an hour, keyed by team and folded text', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ls-overlap-'));
    try {
      const file = path.join(dir, 'overlaps.json');
      const key = overlapCacheKey('eng', 'Logs  keep\nchats');
      expect(key).toBe(overlapCacheKey('ENG', 'logs keep chats'));
      expect(key).not.toBe(overlapCacheKey('OPS', 'logs keep chats'));
      const candidates = [{ identifier: 'ENG-12', title: 't', state: null, url: 'u', why: 'w' }];
      fileOverlapCache(file).put(key, candidates, 1000);
      expect(fileOverlapCache(file).get(key, 1000 + 59 * 60 * 1000)).toEqual(candidates);
      expect(fileOverlapCache(file).get(key, 1000 + 60 * 60 * 1000)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats an unreadable file as empty', () => {
    expect(fileOverlapCache('/nonexistent/dir/overlaps.json').get('k', 0)).toBeNull();
  });
});
