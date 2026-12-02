import { memoryClaimStore } from '../claims.js';
import { OVERLAP_SHOWN } from '../overlap.js';
import { StrictLinear } from '../strict-linear.js';
import { strictToolDefinitions, strictToolHandlers } from '../tools.js';
import { type FakeState, fakeGql, fakeState } from './strict-fake-linear.helper.js';

const close = [
  { identifier: 'ENG-7', title: 'Deleted chats survive in the logs', state: 'Triage' },
  { identifier: 'ENG-12', title: 'Log drain keeps chats', state: 'Backlog' },
];

function setup(overrides: Partial<FakeState> = {}) {
  const state = fakeState({ closeTickets: structuredClone(close), ...overrides });
  const strict = new StrictLinear({
    gql: fakeGql(state),
    claims: memoryClaimStore(),
    now: () => new Date('2026-09-24T12:00:00Z'),
  });
  return { state, strict };
}

describe('find_overlaps', () => {
  it("returns Linear's closest open tickets on the team, in the search's order", async () => {
    const { state, strict } = setup();
    const result = await strict.findOverlaps(
      'eng',
      'Logs keep chats\n\nThe drain never expires them.',
    );
    expect(result.check_id).toMatch(/^ovl_/);
    expect({ ...result, check_id: undefined }).toEqual({
      team: 'ENG',
      check_id: undefined,
      overlaps: [
        {
          identifier: 'ENG-7',
          title: 'Deleted chats survive in the logs',
          state: 'Triage',
          url: 'https://linear.app/x/issue/ENG-7',
        },
        {
          identifier: 'ENG-12',
          title: 'Log drain keeps chats',
          state: 'Backlog',
          url: 'https://linear.app/x/issue/ENG-12',
        },
      ],
      method: 'search',
    });
    const searches = state.calls.filter((c) => c.operation === 'StrictOverlap');
    expect(searches.map((c) => c.variables)).toEqual([
      { query: 'Logs keep chats', team: 'ENG', max: OVERLAP_SHOWN },
      {
        query: 'Logs keep chats\n\nThe drain never expires them.',
        team: 'ENG',
        max: OVERLAP_SHOWN,
      },
    ]);
  });

  it('cuts the query to the 1,000 characters semanticSearch accepts', async () => {
    const { state, strict } = setup();
    await strict.findOverlaps('ENG', `Logs keep chats\n${'x'.repeat(2000)}`);
    const queries = state.calls
      .filter((c) => c.operation === 'StrictOverlap')
      .map((c) => String(c.variables['query']).length);
    expect(queries).toEqual(['Logs keep chats'.length, 1000]);
  });

  it('says when keyword search stood in for a failing semanticSearch', async () => {
    const { strict } = setup({ closeTickets: 'fail', keywordTickets: structuredClone(close) });
    const result = await strict.findOverlaps('ENG', 'Logs keep chats');
    expect(result.overlaps.map((o) => o.identifier)).toEqual(['ENG-7', 'ENG-12']);
    expect(result.fallback).toMatch(/semanticSearch failed \(Rate limit exceeded\).*keyword/);
  });

  it('throws when every search fails', async () => {
    const { strict } = setup({ closeTickets: 'fail', keywordTickets: 'fail' });
    await expect(strict.findOverlaps('ENG', 'Logs keep chats')).rejects.toThrow(
      /Rate limit exceeded/,
    );
  });

  it('refuses an unknown team and empty text', async () => {
    const { strict } = setup();
    await expect(strict.findOverlaps('NOPE', 'x')).rejects.toThrow(/No team with key "NOPE"/);
    await expect(strict.findOverlaps('ENG', '   ')).rejects.toThrow(/text is empty/);
  });

  it('is a read tool the server offers', async () => {
    const tool = strictToolDefinitions.find((t) => t.name === 'find_overlaps');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
    const { strict } = setup();
    const out = (await strictToolHandlers(strict)['find_overlaps']?.({
      team: 'ENG',
      text: 'Logs keep chats',
    })) as { method: string; overlaps: unknown[] };
    expect(out.method).toBe('search');
    expect(out.overlaps).toHaveLength(2);
  });
});
