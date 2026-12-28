import type { Gql } from '../graphql.js';
import { memoryClaimStore } from '../claims.js';
import { StrictLinear } from '../strict-linear.js';
import { StrictWorkspace } from '../workspace.js';
import { LIST_ISSUES_QUERY, SEARCH_ISSUES_QUERY } from '../queries.js';

interface Call {
  op: string;
  variables: Record<string, unknown>;
}

/** A Gql that answers by operation name and records every call. */
function fakeGql(answer: (op: string, variables: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const gql = ((query: string, variables: Record<string, unknown> = {}) => {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'unknown';
    calls.push({ op, variables });
    return Promise.resolve(answer(op, variables));
  }) as Gql;
  return { gql, calls };
}

function page<N>(nodes: N[], next: string | null) {
  return { nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } };
}

interface Note {
  __typename: string;
  id: string;
  type: string;
  createdAt: string;
  readAt: string | null;
  snoozedUntilAt: string | null;
  actor: { name: string; app: boolean } | null;
  botActor: null;
  issue: {
    identifier: string;
    title: string;
    url: string;
    state: { name: string; type: string };
  } | null;
  comment: { id: string; url: string } | null;
}

function note(n: number, read: boolean, app = false): Note {
  return {
    __typename: 'IssueNotification',
    id: `n-${String(n)}`,
    type: 'issueCommentMention',
    createdAt: `2026-09-${String(30 - n).padStart(2, '0')}T00:00:00.000Z`,
    readAt: read ? '2026-09-29T00:00:00.000Z' : null,
    snoozedUntilAt: null,
    actor: { name: app ? 'agent-b' : 'Ada', app },
    botActor: null,
    issue: {
      identifier: `ENG-${String(n)}`,
      title: `Ticket ${String(n)}`,
      url: `https://l/ENG-${String(n)}`,
      state: { name: 'Todo', type: 'unstarted' },
    },
    comment: { id: `c-${String(n)}`, url: `https://l/c-${String(n)}` },
  };
}

describe('workspace lists', () => {
  it('walks every page of teams and names a team whose states were cut off', async () => {
    const states = [
      { name: 'Done', type: 'completed', position: 3 },
      { name: 'Todo', type: 'unstarted', position: 1 },
    ];
    const { gql, calls } = fakeGql((_op, variables) =>
      variables['after'] === null
        ? {
            teams: page(
              [{ id: 't1', key: 'ENG', name: 'Eng', states: page(states, null) }],
              'cursor-1',
            ),
          }
        : {
            teams: page(
              [{ id: 't2', key: 'OPS', name: 'Ops', states: page(states, 'more') }],
              null,
            ),
          },
    );
    const result = await new StrictWorkspace(gql).listTeams();

    expect(calls).toHaveLength(2);
    expect(result.teams.map((team) => team.key)).toEqual(['ENG', 'OPS']);
    expect(result.teams[0]?.states.map((state) => state.name)).toEqual(['Todo', 'Done']);
    expect(result.omitted).toEqual([expect.objectContaining({ field: 'OPS.states' })]);
  });

  it('asks for the active and next cycle by default', async () => {
    const { gql, calls } = fakeGql(() => ({ cycles: page([], null) }));
    await new StrictWorkspace(gql).listCycles({ team: 'ENG' });
    expect(calls[0]?.variables['filter']).toEqual({
      or: [{ isActive: { eq: true } }, { isNext: { eq: true } }],
      team: { key: { eqIgnoreCase: 'ENG' } },
    });
  });
});

describe('notifications', () => {
  it('returns unread pointers without excerpt text, paging until it has first, with a cursor past the last page', async () => {
    const { gql, calls } = fakeGql((_op, variables) => ({
      notificationsUnreadCount: 3,
      notifications:
        variables['after'] === null
          ? page([note(1, false, true), note(2, true)], 'cursor-1')
          : variables['after'] === 'cursor-1'
            ? page([note(3, false), note(4, true)], 'cursor-2')
            : page([note(5, false)], null),
    }));
    const result = await new StrictWorkspace(gql).notifications({ first: 2 });

    expect(calls).toHaveLength(2);
    expect(result.notifications.map((n) => [n.id, n.actor_kind])).toEqual([
      ['n-1', 'agent'],
      ['n-3', 'person'],
    ]);
    expect(result).toMatchObject({ has_more: true, next_cursor: 'cursor-2', unread_count: 3 });
    expect(JSON.stringify(result)).not.toMatch(/subtitle/);

    const rest = await new StrictWorkspace(gql).notifications({ first: 2, after: 'cursor-2' });
    expect(rest.notifications.map((n) => n.id)).toEqual(['n-5']);
    expect(rest).toMatchObject({ has_more: false, next_cursor: null });
  });

  it('leaves out notifications still snoozed', async () => {
    const snoozed = { ...note(1, false), snoozedUntilAt: '2026-10-01T00:00:00.000Z' };
    const woke = { ...note(2, false), snoozedUntilAt: '2026-09-01T00:00:00.000Z' };
    const { gql } = fakeGql(() => ({
      notificationsUnreadCount: 1,
      notifications: page([snoozed, woke], null),
    }));
    const result = await new StrictWorkspace(
      gql,
      () => new Date('2026-09-24T00:00:00.000Z'),
    ).notifications({});
    expect(result.notifications.map((n) => n.id)).toEqual(['n-2']);
  });

  it('returns what it has with a resumable cursor when a later page fails', async () => {
    const { gql } = fakeGql((_op, variables) => {
      if (variables['after'] !== null) throw new Error('rate limited');
      return { notificationsUnreadCount: 5, notifications: page([note(1, false)], 'cursor-1') };
    });
    const result = await new StrictWorkspace(gql).notifications({ first: 5 });
    expect(result.notifications).toHaveLength(1);
    expect(result).toMatchObject({ has_more: true, next_cursor: 'cursor-1' });
    expect(result.stopped_early).toMatch(/rate limited/);
  });

  it('refuses a since that is not a date', async () => {
    const { gql } = fakeGql(() => ({}));
    await expect(new StrictWorkspace(gql).notifications({ since: 'yesterday' })).rejects.toThrow(
      /ISO date/,
    );
  });

  it('marks each notification read and reports failures per id', async () => {
    const { gql } = fakeGql((_op, variables) => {
      if (variables['id'] === 'n-bad') throw new Error('not found');
      return { notificationUpdate: { success: true } };
    });
    const now = () => new Date('2026-09-24T12:00:00.000Z');
    const result = await new StrictWorkspace(gql, now).markNotificationsRead(['n-1', 'n-bad']);
    expect(result.results).toEqual([
      { id: 'n-1', read: true },
      { id: 'n-bad', read: false, error: 'not found' },
    ]);
    expect(result.read_at).toBe('2026-09-24T12:00:00.000Z');
  });
});

describe('principalNotifications', () => {
  it('refuses when no principal credential is configured', async () => {
    const { gql } = fakeGql(() => ({ issues: page([], null) }));
    const strict = new StrictLinear({ gql, claims: memoryClaimStore() });
    await expect(strict.principalNotifications({})).rejects.toThrow(
      /LINEAR_PRINCIPAL_TOKEN is not configured/,
    );
  });

  it("reads through the principal credential, not the identity's own, once the viewer id matches", async () => {
    const { gql: ownGql } = fakeGql(() => ({ issues: page([], null) }));
    const { gql: principalGql, calls: principalCalls } = fakeGql((op) =>
      op === 'StrictViewer'
        ? { viewer: { id: 'u-principal', name: 'Ada', displayName: 'Ada', app: false } }
        : { notificationsUnreadCount: 1, notifications: page([note(1, false)], null) },
    );
    const strict = new StrictLinear({
      gql: ownGql,
      claims: memoryClaimStore(),
      principal: { gql: principalGql, userId: 'u-principal' },
    });

    const result = await strict.principalNotifications({ first: 5 });

    expect(result.notifications.map((n) => n.id)).toEqual(['n-1']);
    expect(principalCalls.map((c) => c.op)).toEqual(['StrictViewer', 'StrictNotifications']);
  });

  it('refuses when the principal token resolves to a different user than LINEAR_PRINCIPAL_ID', async () => {
    const { gql: ownGql } = fakeGql(() => ({ issues: page([], null) }));
    const { gql: principalGql } = fakeGql(() => ({
      viewer: { id: 'u-someone-else', name: 'Not Ada', displayName: 'Not Ada', app: false },
    }));
    const strict = new StrictLinear({
      gql: ownGql,
      claims: memoryClaimStore(),
      principal: { gql: principalGql, userId: 'u-principal' },
    });

    await expect(strict.principalNotifications({})).rejects.toThrow(
      /resolves to user u-someone-else, not LINEAR_PRINCIPAL_ID \(u-principal\)/,
    );
  });

  it("caches the viewer check across calls, same as the identity's own viewer()", async () => {
    const { gql: ownGql } = fakeGql(() => ({ issues: page([], null) }));
    const { gql: principalGql, calls: principalCalls } = fakeGql((op) =>
      op === 'StrictViewer'
        ? { viewer: { id: 'u-principal', name: 'Ada', displayName: 'Ada', app: false } }
        : { notificationsUnreadCount: 0, notifications: page([], null) },
    );
    const strict = new StrictLinear({
      gql: ownGql,
      claims: memoryClaimStore(),
      principal: { gql: principalGql, userId: 'u-principal' },
    });

    await strict.principalNotifications({});
    await strict.principalNotifications({});

    expect(principalCalls.filter((c) => c.op === 'StrictViewer')).toHaveLength(1);
  });
});

describe('markPrincipalNotificationsRead', () => {
  function principalSetup(readOnly = false) {
    const { gql: ownGql, calls: ownCalls } = fakeGql(() => ({ issues: page([], null) }));
    const { gql: principalGql, calls } = fakeGql((op, variables) => {
      if (op === 'StrictViewer')
        return { viewer: { id: 'u-principal', name: 'Ada', displayName: 'Ada', app: false } };
      if (op === 'StrictNotificationRead') {
        if (readOnly) throw new Error('Forbidden: write scope required');
        return { notificationUpdate: { success: typeof variables['id'] === 'string' } };
      }
      return {
        notificationsUnreadCount: 3,
        notifications: page([note(1, false, true), note(2, false), note(3, false, true)], null),
      };
    });
    const strict = new StrictLinear({
      gql: ownGql,
      claims: memoryClaimStore(),
      principal: { gql: principalGql, userId: 'u-principal' },
    });
    return { strict, calls, ownCalls };
  }
  const marked = (calls: { op: string; variables: Record<string, unknown> }[]) =>
    calls.filter((c) => c.op === 'StrictNotificationRead').map((c) => c.variables['id']);

  it('marks only ids get_principal_notifications returned, refusing the rest per id', async () => {
    const { strict, calls, ownCalls } = principalSetup();
    await strict.principalNotifications({});
    const result = await strict.markPrincipalNotificationsRead({ ids: ['n-2', 'n-99'] });
    expect(marked(calls)).toEqual(['n-2']);
    expect(ownCalls.map((c) => c.op)).not.toContain('StrictNotificationRead');
    expect(result.results).toEqual([
      { id: 'n-2', read: true },
      {
        id: 'n-99',
        read: false,
        error: expect.stringMatching(/not returned by get_principal_notifications/) as unknown,
      },
    ]);
  });

  it('marks every unread one an agent caused, and only before a date when given', async () => {
    const all = principalSetup();
    await all.strict.principalNotifications({});
    await all.strict.markPrincipalNotificationsRead({ only_agent_actors: true });
    expect(marked(all.calls)).toEqual(['n-1', 'n-3']);
    // Already marked: a second sweep finds nothing left.
    const again = await all.strict.markPrincipalNotificationsRead({ only_agent_actors: true });
    expect(again.results).toEqual([]);

    const dated = principalSetup();
    await dated.strict.principalNotifications({});
    await dated.strict.markPrincipalNotificationsRead({
      only_agent_actors: true,
      before: '2026-09-28T00:00:00Z',
    });
    expect(marked(dated.calls)).toEqual(['n-3']);
  });

  it('marks nothing before the inbox has been read in this server', async () => {
    const { strict, calls } = principalSetup();
    const result = await strict.markPrincipalNotificationsRead({ only_agent_actors: true });
    expect(result).toMatchObject({
      results: [],
      note: expect.stringMatching(/Read the inbox/) as unknown,
    });
    expect(marked(calls)).toEqual([]);
  });

  it('says the token is read-only instead of passing on the scope error', async () => {
    const { strict } = principalSetup(true);
    await strict.principalNotifications({});
    await expect(strict.markPrincipalNotificationsRead({ ids: ['n-1'] })).rejects.toThrow(
      /LINEAR_PRINCIPAL_TOKEN is read-only.*another credential is not the fix/,
    );
  });

  it('wants ids or only_agent_actors, exactly one', async () => {
    const { strict } = principalSetup();
    await expect(strict.markPrincipalNotificationsRead({})).rejects.toThrow(/either ids/);
    await expect(
      strict.markPrincipalNotificationsRead({ ids: ['n-1'], only_agent_actors: true }),
    ).rejects.toThrow(/either ids/);
    await expect(
      strict.markPrincipalNotificationsRead({ ids: ['n-1'], before: '2026-09-28' }),
    ).rejects.toThrow(/before goes with only_agent_actors/);
  });
});

describe('list_issues cycle, project and label filters', () => {
  it('filters by cycle within a team, by project name or id, and by label name', async () => {
    const { gql, calls } = fakeGql(() => ({ issues: page([], null) }));
    const strict = new StrictLinear({ gql, claims: memoryClaimStore() });

    await expect(strict.listIssues({ cycle: 12 })).rejects.toThrow(/cycle needs team/);
    await strict.listIssues({ team: 'ENG', cycle: 12, project: 'Uploads' });
    expect(calls.at(-1)?.variables['filter']).toEqual({
      team: { key: { eqIgnoreCase: 'ENG' } },
      cycle: { number: { eq: 12 } },
      project: { name: { eqIgnoreCase: 'Uploads' } },
    });
    const id = '0f2c7a52-1d3e-4b8a-9c11-5e6f7a8b9c0d';
    await strict.listIssues({ project: id });
    expect(calls.at(-1)?.variables['filter']).toEqual({ project: { id: { eq: id } } });
    await strict.listIssues({ label: 'planet-ready', open: true });
    expect(calls.at(-1)?.variables['filter']).toEqual({
      state: { type: { nin: ['completed', 'canceled'] } },
      labels: { some: { name: { eqIgnoreCase: 'planet-ready' } } },
    });
    await strict.listIssues({ team: 'ENG', state: 'Todo', open: true });
    expect(calls.at(-1)?.variables['filter']).toEqual({
      team: { key: { eqIgnoreCase: 'ENG' } },
      state: { name: { eqIgnoreCase: 'Todo' }, type: { nin: ['completed', 'canceled'] } },
    });
  });
});

describe('list_issues returns the whole set', () => {
  const ticket = (n: number, state: string) => ({
    identifier: `ENG-${String(n)}`,
    title: `Ticket ${String(n)}`,
    updatedAt: '2026-09-27T00:00:00.000Z',
    priority: 0,
    dueDate: null as string | null,
    state: { name: state, type: 'unstarted' },
    assignee: null,
    delegate: null,
  });

  it('walks every page itself and hands back no cursor to stop at', async () => {
    const pages: Record<string, ReturnType<typeof page>> = {
      start: page([ticket(1, 'Todo'), ticket(2, 'Todo')], 'c1'),
      c1: page([ticket(3, 'Done')], 'c2'),
      c2: page([ticket(4, 'Todo')], null),
    };
    const { gql, calls } = fakeGql((_op, variables) => ({
      issues: pages[(variables['after'] as string | null) ?? 'start'],
    }));
    const strict = new StrictLinear({ gql, claims: memoryClaimStore() });

    const result = await strict.listIssues({ team: 'ENG', cycle: 4 });
    expect(calls).toHaveLength(3);
    expect(result).toMatchObject({ total: 4, complete: true, by_state: { Todo: 3, Done: 1 } });
    expect(result.columns).toEqual([
      'identifier',
      'title',
      'state',
      'assignee',
      'delegate',
      'updatedAt',
      'priority',
      'dueDate',
    ]);
    expect(result.rows.map((row) => row[0])).toEqual(['ENG-1', 'ENG-2', 'ENG-3', 'ENG-4']);
    expect(result).not.toHaveProperty('next_cursor');
  });

  it('asks Linear for priority and due date and gives both on every row', async () => {
    const { gql } = fakeGql(() => ({
      issues: page(
        [{ ...ticket(1, 'Todo'), priority: 1, dueDate: '2026-09-20' }, ticket(2, 'Todo')],
        null,
      ),
    }));
    const strict = new StrictLinear({ gql, claims: memoryClaimStore() });
    const result = await strict.listIssues({ team: 'ENG' });
    expect(LIST_ISSUES_QUERY).toMatch(/\bpriority dueDate\b/);
    expect(SEARCH_ISSUES_QUERY).toMatch(/\bpriority dueDate\b/);
    expect(result.rows.map((row) => row.slice(-2))).toEqual([
      ['urgent', '2026-09-20'],
      ['none', null],
    ]);
  });

  it('refuses rather than return part of the set when a later page fails', async () => {
    const { gql } = fakeGql((_op, variables) => {
      if (variables['after'] === 'c1') throw new Error('Linear is down');
      return { issues: page([ticket(1, 'Todo')], 'c1') };
    });
    const strict = new StrictLinear({ gql, claims: memoryClaimStore() });
    await expect(strict.listIssues({ team: 'ENG' })).rejects.toThrow(
      /page 2 after 1 tickets \(Linear is down\)\. Nothing is returned/,
    );
  });

  it('refuses a set too large to return whole and says how to narrow it', async () => {
    let n = 0;
    const { gql } = fakeGql(() => ({
      issues: page(
        Array.from({ length: 100 }, () => ticket((n += 1), 'Todo')),
        'more',
      ),
    }));
    const strict = new StrictLinear({ gql, claims: memoryClaimStore() });
    await expect(strict.listIssues({ team: 'ENG' })).rejects.toThrow(
      /More than 2000 tickets match.*open: true/,
    );
  });
});
