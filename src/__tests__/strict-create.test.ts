import { memoryClaimStore } from '../claims.js';
import { StrictLinear } from '../strict-linear.js';
import { type FakeState, fakeGql, fakeState } from './strict-fake-linear.helper.js';

function setup(overrides: Partial<FakeState> = {}, now = () => new Date('2026-09-24T12:00:00Z')) {
  const state = fakeState(overrides);
  const strict = new StrictLinear({
    gql: fakeGql(state),
    claims: memoryClaimStore(),
    now,
  });
  return { state, strict };
}

const close = [
  { identifier: 'ENG-7', title: 'Deleted chats survive in the logs', state: 'Triage' },
  { identifier: 'ENG-9', title: 'Log retention has no expiry', state: 'Todo' },
];

describe('create_issue', () => {
  it("refuses a ticket with no parent or project, listing the team's open projects", async () => {
    const { state, strict } = setup({
      projects: [
        { id: 'p-later', name: 'Later', status: 'backlog' },
        { id: 'p-alpha', name: 'Alpha launch' },
      ],
    });
    const attempt = strict.createIssue({ team: 'ENG', title: 'Logs keep chats' });
    await expect(attempt).rejects.toThrow(/needs a home.*parent.*project_id/);
    // Work under way first, so the likeliest home is at the top.
    await expect(attempt).rejects.toThrow(/- Alpha launch \(p-alpha\)\n- Later \(p-later\)/);
    expect(state.created).toEqual([]);
  });

  it('reports a missing home and the close open tickets in one refusal, so one retry fixes both', async () => {
    const { state, strict } = setup({
      projects: [{ id: 'p-alpha', name: 'Alpha launch' }],
      closeTickets: close,
    });
    const attempt = strict.createIssue({ team: 'ENG', title: 'Logs keep chats' });
    await expect(attempt).rejects.toThrow(/Nothing was filed\. 2 things to fix/);
    await expect(attempt).rejects.toThrow(
      /1\. a new ticket needs a home[\s\S]*2\. these open tickets[\s\S]*ENG-7/,
    );
    await expect(attempt).rejects.toMatchObject({ name: 'OverlapRefusal' });
    expect(state.created).toEqual([]);
  });

  it('reports an overlong new_because and noticed_by together, before any call', async () => {
    const { state, strict } = setup({});
    const attempt = strict.createIssue({
      team: 'ENG',
      title: 'Logs keep chats',
      new_because: 'x'.repeat(301),
      noticed_by: 'y'.repeat(400),
    });
    await expect(attempt).rejects.toThrow(
      /2 things to fix[\s\S]*new_because is 301[\s\S]*noticed_by is 400/,
    );
    expect(state.calls).toEqual([]);
  });

  it("refuses, saying why, when the team's projects cannot be read", async () => {
    const { state, strict } = setup({ projectsFail: true });
    await expect(strict.createIssue({ team: 'ENG', title: 'Logs keep chats' })).rejects.toThrow(
      /reading the team's projects failed \(projects unavailable\).*project_id/,
    );
    expect(state.created).toEqual([]);
  });

  it('files without a home on a team with no open projects, and says so', async () => {
    const { state, strict } = setup({ projects: [] });
    const result = await strict.createIssue({ team: 'ENG', title: 'Logs keep chats' });
    expect(state.created).toEqual([{ teamId: 't-1', title: 'Logs keep chats' }]);
    expect(result.home_note).toMatch(/no open projects/);
  });

  it("files into the team's Triage state with no parent or project", async () => {
    const { state, strict } = setup({ projects: [{ id: 'p-alpha', name: 'Alpha launch' }] });
    state.states.unshift({ id: 's-triage', name: 'Triage', type: 'triage' });
    const result = await strict.createIssue({
      team: 'ENG',
      title: 'Logs keep chats',
      triage: true,
    });
    expect(state.created).toEqual([
      { teamId: 't-1', title: 'Logs keep chats', stateId: 's-triage' },
    ]);
    expect(result.home_note).toMatch(/Triage without a project/);
  });

  it('still refuses a homeless ticket filed without triage, into the default state', async () => {
    const { state, strict } = setup({ projects: [{ id: 'p-alpha', name: 'Alpha launch' }] });
    state.states.unshift({ id: 's-triage', name: 'Triage', type: 'triage' });
    await expect(strict.createIssue({ team: 'ENG', title: 'Logs keep chats' })).rejects.toThrow(
      /needs a home/,
    );
    expect(state.created).toEqual([]);
  });

  it('keeps the close-ticket check for a Triage filing', async () => {
    const { state, strict } = setup({
      projects: [{ id: 'p-alpha', name: 'Alpha launch' }],
      closeTickets: close,
    });
    state.states.unshift({ id: 's-triage', name: 'Triage', type: 'triage' });
    const attempt = strict.createIssue({ team: 'ENG', title: 'Logs keep chats', triage: true });
    await expect(attempt).rejects.toMatchObject({ name: 'OverlapRefusal' });
    await expect(attempt).rejects.not.toThrow(/needs a home/);
    expect(state.created).toEqual([]);
  });

  it('refuses triage on a team with triage off, naming its states', async () => {
    const { state, strict } = setup({ projects: [{ id: 'p-alpha', name: 'Alpha launch' }] });
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Logs keep chats', triage: true }),
    ).rejects.toThrow(/ENG has no Triage state.*Todo, In Progress/);
    expect(state.created).toEqual([]);
  });

  it('subscribes the named watchers once the ticket exists', async () => {
    const { state, strict } = setup({ projects: [] });
    const result = await strict.createIssue({
      team: 'ENG',
      title: 'Logs keep chats',
      subscribers: ['Ada'],
    });
    expect(state.otherSubscriptions).toEqual([{ issueId: 'new-101', userId: 'u-ada' }]);
    expect(result).toMatchObject({ subscribers: ['Ada'] });
  });

  it('refuses an unknown watcher before filing anything', async () => {
    const { state, strict } = setup({ projects: [] });
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Logs keep chats', subscribers: ['Nobody'] }),
    ).rejects.toThrow(/No active user "Nobody"/);
    expect(state.created).toEqual([]);
  });

  it("puts a sub-ticket in its parent's project", async () => {
    const { state, strict } = setup();
    state.issue.project = { id: 'p-alpha', name: 'Alpha launch' };
    const result = await strict.createIssue({
      team: 'ENG',
      title: 'Backups keep chats',
      parent: 'ENG-1',
    });
    expect(state.created).toEqual([
      { teamId: 't-1', title: 'Backups keep chats', projectId: 'p-alpha', parentId: 'issue-1' },
    ]);
    expect(result.project).toBe('Alpha launch');
  });

  it('refuses a sub-ticket whose parent has no project, pointing at the parent', async () => {
    const { state, strict } = setup();
    const attempt = strict.createIssue({
      team: 'ENG',
      title: 'Backups keep chats',
      parent: 'ENG-1',
    });
    await expect(attempt).rejects.toThrow(
      /ENG-1 has no project.*Give ENG-1 a project with set_fields/,
    );
    await expect(attempt).rejects.toThrow(/- Alpha launch \(p-alpha\)/);
    expect(state.created).toEqual([]);
  });

  it("suggests the project most of the parent's sub-tickets are in", async () => {
    const { strict } = setup({
      neighbours: {
        parent: null,
        children: [
          { project: { id: 'p-alpha' } },
          { project: { id: 'p-alpha' } },
          { project: null },
        ],
      },
    });
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Backups keep chats', parent: 'ENG-1' }),
    ).rejects.toThrow(
      /ENG-1 probably belongs in Alpha launch \(p-alpha\), since 2 of its 3 open sub-tickets are in it/,
    );
  });

  it('says so when the suggestion rests only on closed sub-tickets', async () => {
    const { strict } = setup({
      neighbours: {
        parent: null,
        children: [
          { project: { id: 'p-alpha' }, state: { type: 'completed' } },
          { project: null, state: { type: 'canceled' } },
        ],
      },
    });
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Backups keep chats', parent: 'ENG-1' }),
    ).rejects.toThrow(/1 of its 2 sub-tickets are in it, though none of those is still open/);
  });

  it("lists the projects closest to the ticket's text first, as a hint, then the rest", async () => {
    const { strict } = setup({
      projects: [
        { id: 'p-alpha', name: 'Alpha launch' },
        { id: 'p-beta', name: 'Beta launch' },
        { id: 'p-later', name: 'Later', status: 'backlog' },
      ],
      closestProjects: ['p-later', 'p-gone'],
    });
    const attempt = strict.createIssue({ team: 'ENG', title: 'Logs keep chats' });
    await expect(attempt).rejects.toThrow(
      /Closest to this ticket's text, by Linear's semantic search \(a hint, not a match\):\n- Later \(p-later\)\nThe team's other open projects:\n- Alpha launch \(p-alpha\)\n- Beta launch \(p-beta\)\nIf none fits/,
    );
  });

  it("suggests the parent's own parent's project first, and no project on a tie", async () => {
    const above = setup({
      neighbours: { parent: { identifier: 'ENG-0', project: { id: 'p-alpha' } }, children: [] },
    });
    await expect(
      above.strict.createIssue({ team: 'ENG', title: 'Backups keep chats', parent: 'ENG-1' }),
    ).rejects.toThrow(/probably belongs in Alpha launch.*its own parent ENG-0 is in it/);
    const tied = setup({
      projects: [
        { id: 'p-alpha', name: 'Alpha launch' },
        { id: 'p-beta', name: 'Beta launch' },
      ],
      neighbours: {
        parent: null,
        children: [{ project: { id: 'p-alpha' } }, { project: { id: 'p-beta' } }],
      },
    });
    await expect(
      tied.strict.createIssue({ team: 'ENG', title: 'Backups keep chats', parent: 'ENG-1' }),
    ).rejects.not.toThrow(/probably belongs/);
  });

  it("does not inherit a closed project, or another team's", async () => {
    const closed = setup();
    closed.state.issue.project = { id: 'p-old', name: 'Old', status: { type: 'completed' } };
    await expect(
      closed.strict.createIssue({ team: 'ENG', title: 'Backups keep chats', parent: 'ENG-1' }),
    ).rejects.toThrow(/ENG-1 is in Old, which is completed/);
    const other = setup();
    other.state.issue.project = { id: 'p-alpha', name: 'Alpha launch' };
    other.state.issue.team = { id: 't-2', key: 'OPS', name: 'Operations' };
    await expect(
      other.strict.createIssue({ team: 'ENG', title: 'Backups keep chats', parent: 'ENG-1' }),
    ).rejects.toThrow(/ENG-1 is on another team.*Pass project_id for this ticket/);
    expect([...closed.state.created, ...other.state.created]).toEqual([]);
  });

  it('refuses until the filer places the work against each close open ticket', async () => {
    const { state, strict } = setup({ closeTickets: close });
    const attempt = strict.createIssue({
      team: 'ENG',
      title: 'Logs keep chats',
      project_id: 'p-alpha',
    });
    await expect(attempt).rejects.toThrow(/Nothing was filed: these open tickets/);
    await expect(attempt).rejects.toThrow(/ENG-7 \[Triage\] Deleted chats[\s\S]*ENG-9 \[Todo\]/);
    await expect(attempt).rejects.toThrow(/parent set to it[\s\S]*file nothing[\s\S]*new_because/);
    await expect(attempt).rejects.toMatchObject({
      name: 'OverlapRefusal',
      candidates: [{ identifier: 'ENG-7' }, { identifier: 'ENG-9' }],
    });
    expect(state.created).toEqual([]);
  });

  it('refuses a new_because that leaves a close ticket out, naming only that one', async () => {
    const { state, strict } = setup({ closeTickets: close });
    const attempt = strict.createIssue({
      team: 'ENG',
      title: 'Logs keep chats',
      project_id: 'p-alpha',
      new_because: 'This is the backup tier, which neither covers.',
      distinct_from: ['eng-7'],
    });
    await expect(attempt).rejects.toThrow(/distinct_from leaves out:\n- ENG-9 /);
    await expect(attempt).rejects.not.toThrow(/- ENG-7 /);
    expect(state.created).toEqual([]);
  });

  it('files apart from every close ticket and posts why on the new one', async () => {
    const { state, strict } = setup({ closeTickets: close });
    const result = await strict.createIssue({
      team: 'ENG',
      title: 'Backups keep chats',
      project_id: 'p-alpha',
      new_because: '  This is the backup tier,\nwhich neither covers.  ',
      distinct_from: ['ENG-7', 'ENG-9'],
    });
    expect(state.created).toEqual([
      { teamId: 't-1', title: 'Backups keep chats', projectId: 'p-alpha' },
    ]);
    expect(state.otherComments).toEqual([
      {
        issueId: 'new-101',
        body: '🤖 agent-a · 2026-09-24 · filed new\n\nNot part of ENG-7, ENG-9: This is the backup tier, which neither covers.',
      },
    ]);
    expect(result).toMatchObject({
      identifier: 'ENG-101',
      filed_new: { comment_url: 'https://linear.app/x/comment/o-1' },
    });
  });

  it('files a sub-ticket without the search', async () => {
    const { state, strict } = setup({ closeTickets: close });
    await strict.createIssue({
      team: 'ENG',
      title: 'Backups keep chats',
      parent: 'ENG-1',
      project_id: 'p-alpha',
    });
    expect(state.created).toEqual([
      { teamId: 't-1', title: 'Backups keep chats', projectId: 'p-alpha', parentId: 'issue-1' },
    ]);
    expect(state.calls.map((c) => c.operation)).not.toContain('StrictOverlap');
  });

  it('asks semanticSearch with the title alone and with the description, and merges the rankings', async () => {
    const { state, strict } = setup({
      closeTicketsByQuery: {
        'Drain logs': [
          { identifier: 'ENG-9', title: 'Log retention has no expiry', state: 'Todo' },
          { identifier: 'ENG-7', title: 'Deleted chats survive in the logs', state: 'Triage' },
        ],
        'Drain logs\n\nThe drain keeps every chat.': [
          { identifier: 'ENG-7', title: 'Deleted chats survive in the logs', state: 'Triage' },
          { identifier: 'ENG-12', title: 'Log drain keeps chats', state: 'Backlog' },
        ],
      },
    });
    const found = await strict.findOverlaps('ENG', 'Drain logs\nThe drain keeps every chat.');
    // ENG-7 is in both rankings, so it leads; then the title's first, then the full text's.
    expect(found.overlaps.map((o) => o.identifier)).toEqual(['ENG-7', 'ENG-9', 'ENG-12']);
    const searches = state.calls.filter((c) => c.operation === 'StrictOverlap');
    expect(searches.map((c) => c.variables['team'])).toEqual(['ENG', 'ENG']);
    expect(state.calls.map((c) => c.operation)).not.toContain('StrictOverlapKeyword');
  });

  it('asks once, with the title, when there is no description', async () => {
    const { state, strict } = setup({ closeTickets: close });
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Logs keep chats', project_id: 'p-alpha' }),
    ).rejects.toMatchObject({ name: 'OverlapRefusal' });
    const searches = state.calls.filter((c) => c.operation === 'StrictOverlap');
    expect(searches.map((c) => c.variables['query'])).toEqual(['Logs keep chats']);
  });

  it('keeps one ranking when the other semanticSearch fails', async () => {
    const { state, strict } = setup({
      closeTicketsByQuery: { 'Drain logs': 'fail' },
      closeTickets: close,
    });
    const found = await strict.findOverlaps('ENG', 'Drain logs\nThe drain keeps every chat.');
    expect(found.overlaps.map((o) => o.identifier)).toEqual(['ENG-7', 'ENG-9']);
    expect(state.calls.map((c) => c.operation)).not.toContain('StrictOverlapKeyword');
  });

  it('falls back to keyword search when semanticSearch fails', async () => {
    const { state, strict } = setup({ closeTickets: 'fail', keywordTickets: close });
    await expect(
      strict.createIssue({ team: 'ENG', title: 'Logs keep chats', project_id: 'p-alpha' }),
    ).rejects.toMatchObject({ candidates: [{ identifier: 'ENG-7' }, { identifier: 'ENG-9' }] });
    expect(state.created).toEqual([]);
  });

  it('files without the check when both searches fail, and says so', async () => {
    const { state, strict } = setup({ closeTickets: 'fail', keywordTickets: 'fail' });
    const result = await strict.createIssue({
      team: 'ENG',
      title: 'Logs keep chats',
      project_id: 'p-alpha',
    });
    expect(state.created).toHaveLength(1);
    expect(result.overlap_unchecked).toMatch(/Rate limit exceeded/);
  });

  it('refuses an overlong new_because before any call', async () => {
    const { state, strict } = setup({ closeTickets: close });
    await expect(
      strict.createIssue({
        team: 'ENG',
        title: 'Logs keep chats',
        project_id: 'p-alpha',
        new_because: 'x'.repeat(301),
      }),
    ).rejects.toThrow(/301 characters/);
    expect(state.calls).toEqual([]);
  });

  it("returns the filer's waiting, unclaimed tickets, oldest first", async () => {
    const unclaimed = Array.from({ length: 12 }, (_, i) => ({
      identifier: `ENG-${String(50 + i)}`,
      title: `Filed ${String(i)}`,
      createdAt: new Date(Date.UTC(2026, 8, 24 - 12 + i)).toISOString(),
      state: 'Triage',
    }));
    const { state, strict } = setup({ unclaimed: [...unclaimed].reverse() });
    const result = await strict.createIssue({
      team: 'ENG',
      title: 'Something new',
      project_id: 'p-alpha',
    });
    const mine = result.your_unclaimed;
    if ('error' in mine) throw new Error(mine.error);
    expect(mine).toMatchObject({ total: 12, older_than_7_days: 5 });
    expect(mine.oldest).toHaveLength(10);
    expect(mine.oldest.slice(0, 2)).toEqual([
      ['ENG-50', 'Filed 0', 'Triage', 12],
      ['ENG-51', 'Filed 1', 'Triage', 11],
    ]);
    expect(mine.note).toMatch(/A ticket is not the work/);
    const call = state.calls.find((c) => c.operation === 'StrictUnclaimedFilings');
    expect(call?.variables).toMatchObject({ team: 'ENG' });
  });
});
