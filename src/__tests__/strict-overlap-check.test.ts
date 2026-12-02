import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { memoryClaimStore } from '../claims.js';
import { fileOverlapCheckStore, OVERLAP_CHECK_TTL_MS } from '../overlap.js';
import { StrictLinear } from '../strict-linear.js';
import { fakeGql, fakeState } from './strict-fake-linear.helper.js';

const close = [
  { identifier: 'ENG-7', title: 'Deleted chats survive in the logs', state: 'Triage' },
  { identifier: 'ENG-9', title: 'Log retention has no expiry', state: 'Todo' },
];
const later = { identifier: 'ENG-11', title: 'Chat backups never expire', state: 'Triage' };

function setup() {
  const state = fakeState({ closeTickets: structuredClone(close) });
  let clock = new Date('2026-09-24T12:00:00Z').getTime();
  const strict = new StrictLinear({
    gql: fakeGql(state),
    claims: memoryClaimStore(),
    now: () => new Date(clock),
  });
  return { state, strict, advance: (ms: number) => (clock += ms) };
}

const filing = {
  team: 'ENG',
  title: 'Backups keep chats',
  project_id: 'p-alpha',
  new_because: 'This is the backup tier, which neither covers.',
  distinct_from: ['ENG-7', 'ENG-9'],
};

describe('create_issue with overlap_check', () => {
  it('files against the tickets find_overlaps showed, though a ticket was filed in between', async () => {
    const { state, strict } = setup();
    const { check_id } = await strict.findOverlaps('ENG', 'Backups keep chats');
    expect(check_id).toMatch(/^ovl_[0-9a-f]{18}$/);
    state.closeTickets = [later, ...close]; // someone files a close ticket before the tap
    // Without the check, create_issue's own search sees ENG-11 and refuses.
    await expect(strict.createIssue(filing)).rejects.toThrow(
      /distinct_from leaves out:\n- ENG-11 /,
    );
    const result = await strict.createIssue({ ...filing, overlap_check: check_id });
    expect(result).toMatchObject({ identifier: 'ENG-101' });
    expect(state.created).toHaveLength(1);
  });

  it('still refuses a distinct_from that leaves out a ticket the check showed', async () => {
    const { state, strict } = setup();
    const { check_id } = await strict.findOverlaps('ENG', 'Backups keep chats');
    const attempt = strict.createIssue({
      ...filing,
      distinct_from: ['ENG-7'],
      overlap_check: check_id,
    });
    await expect(attempt).rejects.toThrow(/distinct_from leaves out:\n- ENG-9 /);
    expect(state.created).toEqual([]);
  });

  it('refuses a check made for other text, another team, an unknown id or one over an hour old', async () => {
    const { state, strict, advance } = setup();
    const { check_id } = await strict.findOverlaps(
      'ENG',
      'Backups keep chats\n\nThe tier is cold.',
    );
    await expect(strict.createIssue({ ...filing, overlap_check: check_id })).rejects.toThrow(
      /overlap_check .* was for different text/,
    );
    await expect(strict.createIssue({ ...filing, overlap_check: 'ovl_nope' })).rejects.toThrow(
      /unknown or over an hour old/,
    );
    const fresh = await strict.findOverlaps('ENG', 'Backups keep chats');
    advance(OVERLAP_CHECK_TTL_MS);
    await expect(strict.createIssue({ ...filing, overlap_check: fresh.check_id })).rejects.toThrow(
      /unknown or over an hour old/,
    );
    expect(state.created).toEqual([]);
  });

  it('builds the description from title and sections exactly as create_issue does', async () => {
    const { state, strict } = setup();
    const sections = [
      {
        section: 'Observed',
        mode: 'replace' as const,
        body: '- 2026-09-24 · Slack thread · the backups keep chats',
      },
      {
        section: 'Done when',
        mode: 'replace' as const,
        body: '- [ ] backups expire chats after 30 days',
      },
    ];
    const { check_id } = await strict.findOverlaps('ENG', {
      title: 'Backups keep chats',
      sections,
    });
    const searched = state.calls
      .filter((c) => c.operation === 'StrictOverlap')
      .map((c) => c.variables['query']);
    expect(searched[1]).toContain('## Observed');
    state.closeTickets = [later, ...close];
    const result = await strict.createIssue({ ...filing, sections, overlap_check: check_id });
    expect(result).toMatchObject({ identifier: 'ENG-101' });
  });

  it('keeps checks in a file, so a restart or token refresh within the hour keeps them', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ovl-'));
    try {
      const file = path.join(dir, 'checks.json');
      const check = { team: 'ENG', hash: 'h', candidates: [], at: 1 };
      fileOverlapCheckStore(file, () => 2).put('ovl_a', check);
      expect(fileOverlapCheckStore(file).get('ovl_a')).toEqual(check);
      fileOverlapCheckStore(file, () => 1 + OVERLAP_CHECK_TTL_MS).put('ovl_b', check);
      expect(fileOverlapCheckStore(file).get('ovl_a')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
