import { memoryClaimStore } from '../claims.js';
import { StrictLinear } from '../strict-linear.js';
import { type FakeState, fakeGql, fakeState } from './strict-fake-linear.helper.js';

function setup(overrides: Partial<FakeState> = {}) {
  const state = fakeState(overrides);
  const strict = new StrictLinear({
    gql: fakeGql(state),
    claims: memoryClaimStore(),
    now: () => new Date('2026-09-24T12:00:00Z'),
  });
  return { state, strict };
}

describe('set_fields', () => {
  it('resolves names and applies every field change in one update', async () => {
    const { state, strict } = setup();
    const result = await strict.setFields('ENG-1', {
      priority: 2,
      add_labels: ['bug'],
      remove_labels: ['needs-triage'],
      cycle: 'current',
      project: 'alpha launch',
      milestone: 'Beta',
      due_date: '2026-10-01',
      estimate: 3,
    });

    expect(state.updates).toEqual([
      {
        priority: 2,
        addedLabelIds: ['l-bug'],
        removedLabelIds: ['l-triage'],
        cycleId: 'cy-7',
        projectId: 'p-alpha',
        projectMilestoneId: 'm-beta',
        dueDate: '2026-10-01',
        estimate: 3,
      },
    ]);
    expect(result.changed).toEqual([
      'priority (high)',
      'labels (+Bug, -needs-triage)',
      'cycle (7)',
      'project (Alpha launch)',
      'milestone (Beta)',
      'due date (2026-10-01)',
      'estimate (3)',
    ]);
  });

  it('clears fields with null', async () => {
    const { state, strict } = setup();
    await strict.setFields('ENG-1', { cycle: null, due_date: null, project: null, estimate: null });
    expect(state.updates).toEqual([
      { cycleId: null, dueDate: null, projectId: null, estimate: null },
    ]);
  });

  it('refuses the whole call, writing nothing, when any name does not resolve', async () => {
    const { state, strict } = setup();
    await expect(strict.setFields('ENG-1', { priority: 1, add_labels: ['bogus'] })).rejects.toThrow(
      /No label "bogus".*not created here/,
    );
    await expect(strict.setFields('ENG-1', { add_labels: ['Area'] })).rejects.toThrow(
      /label group/,
    );
    await expect(strict.setFields('ENG-1', { cycle: 99 })).rejects.toThrow(/no cycle 99/);
    await expect(strict.setFields('ENG-1', { project: 'Nope' })).rejects.toThrow(
      /No project "Nope"/,
    );
    await expect(strict.setFields('ENG-1', { milestone: 'Beta' })).rejects.toThrow(/in no project/);
    await expect(strict.setFields('ENG-1', { due_date: '1 October' })).rejects.toThrow(
      /YYYY-MM-DD/,
    );
    await expect(strict.setFields('ENG-1', { priority: 7 })).rejects.toThrow(/priority must be/);
    expect(state.updates).toEqual([]);
  });

  it('refuses an empty call and points at the content tools', async () => {
    const { strict } = setup();
    await expect(strict.setFields('ENG-1', {})).rejects.toThrow(/set_state[\s\S]*set_status/);
  });

  it('assigns by email or "me", and takes a person\'s ticket only with take_over', async () => {
    const { state, strict } = setup();
    await expect(
      strict.setFields('ENG-1', { assignee: 'GRACE@example.com' }),
    ).resolves.toMatchObject({ changed: ['assignee (Grace)'] });
    expect(state.issue.assignee?.id).toBe('u-grace');

    await expect(strict.setFields('ENG-1', { assignee: 'Ada' })).rejects.toThrow(
      /assigned to Grace.*take_over/,
    );
    await expect(strict.setFields('ENG-1', { assignee: null })).rejects.toThrow(/take_over/);
    await strict.setFields('ENG-1', { assignee: 'me', take_over: true });
    expect(state.issue.assignee?.id).toBe('u-agent');
  });

  it("never takes another agent's ticket or delegation", async () => {
    const agent = { id: 'u-agent-b', name: 'agent-b', displayName: 'agent-b', app: true };
    const assigned = setup();
    assigned.state.issue.assignee = agent;
    await expect(
      assigned.strict.setFields('ENG-1', { assignee: 'me', take_over: true }),
    ).rejects.toThrow(/another agent/);

    const delegated = setup();
    delegated.state.issue.delegate = agent;
    await expect(delegated.strict.setFields('ENG-1', { delegate: 'me' })).rejects.toThrow(
      /delegated to agent-b/,
    );
  });

  it("moves another agent's delegation only on the principal's own ticket, only with take_over, and records it", async () => {
    const agentB = { id: 'u-agent-b', name: 'agent-b', displayName: 'agent-b', app: true };
    const grace = { id: 'u-grace', name: 'Grace', displayName: 'Grace' };
    const forGrace = (overrides: Partial<FakeState> = {}) => {
      const state = fakeState(overrides);
      const gql = fakeGql(state);
      const strict = new StrictLinear({
        gql,
        claims: memoryClaimStore(),
        now: () => new Date('2026-09-24T12:00:00Z'),
        principal: { gql, userId: 'u-grace' },
      });
      return { state, strict };
    };

    const owned = forGrace();
    owned.state.issue.assignee = grace;
    owned.state.issue.delegate = agentB;
    await expect(owned.strict.setFields('ENG-1', { delegate: 'me' })).rejects.toThrow(
      /assigned to Grace, whom you act for[\s\S]*take_over: true/,
    );
    expect(owned.state.updates).toEqual([]);

    const result = await owned.strict.setFields('ENG-1', { delegate: 'me', take_over: true });
    expect(owned.state.issue.delegate.id).toBe('u-agent');
    expect(result.take_over_comment).toMatch(/#comment-/);
    expect(owned.state.comments.at(-1)?.body).toMatch(
      /take over[\s\S]*from agent-b on behalf of Grace/,
    );

    // A ticket assigned to someone the identity does not act for stays refused.
    const others = forGrace();
    others.state.issue.assignee = { id: 'u-ada', name: 'Ada', displayName: 'Ada' };
    others.state.issue.delegate = agentB;
    await expect(
      others.strict.setFields('ENG-1', { delegate: 'me', take_over: true }),
    ).rejects.toThrow(/release it first/);

    // So does any identity with no principal wired.
    const unwired = setup();
    unwired.state.issue.assignee = grace;
    unwired.state.issue.delegate = agentB;
    await expect(
      unwired.strict.setFields('ENG-1', { delegate: 'me', take_over: true }),
    ).rejects.toThrow(/release it first/);
  });

  it('adds relations in the direction Linear reads them', async () => {
    const { state, strict } = setup({
      others: [
        { id: 'issue-2', identifier: 'ENG-2' },
        { id: 'issue-3', identifier: 'ENG-3' },
        { id: 'issue-4', identifier: 'ENG-4' },
      ],
    });
    const result = await strict.setFields('ENG-1', {
      related_to: ['ENG-2'],
      blocks: ['ENG-3'],
      blocked_by: ['ENG-4'],
    });
    expect(state.relations).toEqual([
      { issueId: 'issue-1', relatedIssueId: 'issue-2', type: 'related' },
      { issueId: 'issue-1', relatedIssueId: 'issue-3', type: 'blocks' },
      { issueId: 'issue-4', relatedIssueId: 'issue-1', type: 'blocks' },
    ]);
    expect(result.relations_added).toEqual([
      'related to ENG-2',
      'blocks ENG-3',
      'blocked by ENG-4',
    ]);
    expect(state.updates).toEqual([]);
  });
});

describe('set_fields removing links', () => {
  const others = [
    { id: 'issue-2', identifier: 'ENG-2' },
    { id: 'issue-3', identifier: 'ENG-3' },
    { id: 'issue-4', identifier: 'ENG-4' },
  ];

  it('removes only the named related relations, whichever ticket they were added from', async () => {
    const { state, strict } = setup({
      others,
      relations: [
        { issueId: 'issue-1', relatedIssueId: 'issue-2', type: 'related' },
        { issueId: 'issue-3', relatedIssueId: 'issue-1', type: 'related' },
        { issueId: 'issue-1', relatedIssueId: 'issue-4', type: 'related' },
        { issueId: 'issue-1', relatedIssueId: 'issue-2', type: 'blocks' },
      ],
    });
    const result = await strict.setFields('ENG-1', { unrelate: ['ENG-2', 'ENG-3'] });
    expect(state.relations).toEqual([
      { issueId: 'issue-1', relatedIssueId: 'issue-4', type: 'related' },
      { issueId: 'issue-1', relatedIssueId: 'issue-2', type: 'blocks' },
    ]);
    expect(result.removed).toEqual(['related to ENG-2', 'related to ENG-3']);
    expect(state.updates).toEqual([]);
  });

  it('names a ticket that was not related instead of failing', async () => {
    const { state, strict } = setup({ others });
    const result = await strict.setFields('ENG-1', { unrelate: ['ENG-2'] });
    expect(result.not_found).toEqual(['related to ENG-2']);
    expect(result.removed).toBeUndefined();
    expect(state.relations).toEqual([]);
  });

  it('unlinks the named PR and leaves every other attachment', async () => {
    const pr = 'https://github.com/acme/app/pull/12';
    const kept = 'https://github.com/acme/app/pull/13';
    const { state, strict } = setup({
      attachments: [
        { title: 'PR 12', url: pr, sourceType: 'github', metadata: {} },
        { title: 'PR 13', url: kept, sourceType: 'github', metadata: {} },
        {
          title: 'Slack thread',
          url: 'https://acme.slack.com/archives/C1/p1',
          sourceType: 'slack',
          metadata: {},
        },
      ],
    });
    const result = await strict.setFields('ENG-1', { unlink_prs: [`${pr}/files`] });
    expect(state.attachments.map((a) => a.url)).toEqual([
      kept,
      'https://acme.slack.com/archives/C1/p1',
    ]);
    expect(result.removed).toEqual([pr]);
  });

  it('refuses a URL that is not a pull request before removing anything', async () => {
    const { state, strict } = setup({
      others,
      relations: [{ issueId: 'issue-1', relatedIssueId: 'issue-2', type: 'related' }],
    });
    await expect(
      strict.setFields('ENG-1', { unrelate: ['ENG-2'], unlink_prs: ['https://example.com/x'] }),
    ).rejects.toThrow(/unlink_prs: .* is not a GitHub pull request URL/);
    expect(state.relations).toHaveLength(1);
  });
});

describe('set_fields subscribers', () => {
  it('subscribes and unsubscribes each named person, one call per person', async () => {
    const { state, strict } = setup({ subscribers: ['u-grace'] });
    const result = await strict.setFields('ENG-1', {
      add_subscribers: ['Ada'],
      remove_subscribers: ['grace@example.com'],
    });
    expect(state.subscribers).toEqual(['u-ada']);
    expect(state.calls.map((c) => c.operation)).toEqual(
      expect.arrayContaining(['StrictIssueSubscribe', 'StrictIssueUnsubscribe']),
    );
    expect(state.updates).toEqual([]);
    expect(result).toMatchObject({ subscribers_added: ['Ada'], subscribers_removed: ['Grace'] });
  });

  it('refuses the whole call on an unknown name and writes nothing', async () => {
    const { state, strict } = setup();
    await expect(
      strict.setFields('ENG-1', { priority: 2, add_subscribers: ['Ada', 'Nobody'] }),
    ).rejects.toThrow(/No active user "Nobody"/);
    expect(state.subscribers).toEqual([]);
    expect(state.updates).toEqual([]);
  });

  it('refuses a guest who cannot see the ticket team, naming them', async () => {
    const { state, strict } = setup();
    state.users.push({
      id: 'u-lin',
      name: 'Lin',
      displayName: 'Lin',
      email: 'lin@example.com',
      active: true,
      guest: true,
      teamIds: ['t-9'],
    });
    await expect(strict.setFields('ENG-1', { add_subscribers: ['Lin'] })).rejects.toThrow(
      /Lin is a guest.*ENG/,
    );
    expect(state.subscribers).toEqual([]);
  });

  it('subscribes a guest who is on the ticket team', async () => {
    const { state, strict } = setup();
    state.users.push({
      id: 'u-lin',
      name: 'Lin',
      displayName: 'Lin',
      email: 'lin@example.com',
      active: true,
      guest: true,
      teamIds: ['t-1'],
    });
    await strict.setFields('ENG-1', { add_subscribers: ['Lin'] });
    expect(state.subscribers).toEqual(['u-lin']);
  });

  it('get_issue lists who watches the ticket', async () => {
    const { strict } = setup({ subscribers: ['u-ada'] });
    const read = await strict.getIssue('ENG-1');
    expect(read.subscribers).toEqual(['Ada']);
  });
});

describe('set_fields team', () => {
  const ops = {
    id: 't-2',
    key: 'OPS',
    name: 'Operations',
    states: [
      { id: 'o-todo', name: 'Todo', type: 'unstarted' },
      { id: 'o-doing', name: 'Doing', type: 'started' },
    ],
  };

  it('moves the ticket and maps its state by name', async () => {
    const { state, strict } = setup({ teams: [ops] });
    const result = await strict.setFields('ENG-1', { team: 'ops' });
    expect(state.updates).toEqual([{ teamId: 't-2', stateId: 'o-todo' }]);
    expect(result.changed).toContain('team (OPS, state Todo)');
    expect(result).toMatchObject({ identifier: 'OPS-1', moved_from: 'ENG-1' });
  });

  it('refuses when the target team has no state of that name, listing its states', async () => {
    const { state, strict } = setup({ teams: [ops] });
    state.issue.stateId = 's-progress';
    await expect(strict.setFields('ENG-1', { team: 'OPS' })).rejects.toThrow(
      /OPS has no state "In Progress".*Todo, Doing/,
    );
    expect(state.updates).toEqual([]);
  });

  it('refuses team-scoped fields in the same call', async () => {
    const { state, strict } = setup({ teams: [ops] });
    await expect(strict.setFields('ENG-1', { team: 'OPS', add_labels: ['bug'] })).rejects.toThrow(
      /Move the team first/,
    );
    expect(state.updates).toEqual([]);
  });

  it('refuses an unknown team key', async () => {
    const { strict } = setup();
    await expect(strict.setFields('ENG-1', { team: 'NOPE' })).rejects.toThrow(
      /No team with key "NOPE"/,
    );
  });
});
