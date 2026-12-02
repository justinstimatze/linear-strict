import { memoryClaimStore } from '../claims.js';
import type { Gql } from '../graphql.js';
import { StrictLinear } from '../strict-linear.js';
import { teamScopeFromEnv } from '../team-scope.js';
import { fakeGql, fakeState } from './strict-fake-linear.helper.js';

// The fake's one ticket, ENG-1, is on ENG. A server scoped to IWS must not touch it.
function setup(teams: string[] | undefined) {
  const state = fakeState();
  const strict = new StrictLinear({ gql: fakeGql(state), claims: memoryClaimStore(), teams });
  return { state, strict };
}

const OUTSIDE = /not on a team this server serves \(IWS\)/;

describe('LINEAR_STRICT_TEAMS', () => {
  it('reads a comma-separated list of team keys, and nothing when unset or blank', () => {
    expect(teamScopeFromEnv({ LINEAR_STRICT_TEAMS: ' iws, Ops ,' })).toEqual(['IWS', 'OPS']);
    expect(teamScopeFromEnv({})).toBeUndefined();
    expect(teamScopeFromEnv({ LINEAR_STRICT_TEAMS: ' , ' })).toBeUndefined();
  });

  it('refuses to read a ticket on another team', async () => {
    await expect(setup(['IWS']).strict.getIssue('ENG-1')).rejects.toThrow(OUTSIDE);
    await expect(setup(['eng']).strict.getIssue('ENG-1')).resolves.toMatchObject({
      issue: { identifier: 'ENG-1' },
    });
    await expect(setup(undefined).strict.getIssue('ENG-1')).resolves.toBeDefined();
  });

  it('refuses every write to a ticket on another team', async () => {
    const { state, strict } = setup(['IWS']);
    await expect(strict.comment('ENG-1', { kind: 'evidence', body: 'x' })).rejects.toThrow(OUTSIDE);
    await expect(
      strict.linkSlackThread('ENG-1', 'https://ws.slack.com/archives/C1/p1764500000123456'),
    ).rejects.toThrow(OUTSIDE);
    await expect(strict.setFields('ENG-1', { add_labels: ['planet-ready'] })).rejects.toThrow(
      OUTSIDE,
    );
    expect(state.updates).toEqual([]);
  });

  it('files, searches for overlaps and moves tickets only on its teams', async () => {
    const { state, strict } = setup(['IWS']);
    await expect(strict.createIssue({ team: 'ENG', title: 'x' })).rejects.toThrow(OUTSIDE);
    await expect(strict.findOverlaps('ENG', 'x')).rejects.toThrow(OUTSIDE);
    const scoped = setup(['ENG', 'IWS']).strict;
    await expect(scoped.setFields('ENG-1', { team: 'CUR' })).rejects.toThrow(
      /not on a team this server serves/,
    );
    expect(state.created).toEqual([]);
  });

  it('lists only its teams: a named team must be one, and no team means all of them', async () => {
    const calls: Record<string, unknown>[] = [];
    const gql = ((_query: string, variables: Record<string, unknown> = {}) => {
      calls.push(variables);
      return Promise.resolve({
        issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      });
    }) as unknown as Gql;
    const strict = new StrictLinear({ gql, claims: memoryClaimStore(), teams: ['IWS', 'OPS'] });
    await expect(strict.listIssues({ team: 'ENG' })).rejects.toThrow(
      /not on a team this server serves/,
    );
    await strict.listIssues({ open: true });
    expect(calls.at(-1)?.['filter']).toEqual({
      team: { key: { in: ['IWS', 'OPS'] } },
      state: { type: { nin: ['completed', 'canceled'] } },
    });
    await strict.listIssues({ team: 'iws' });
    expect(calls.at(-1)?.['filter']).toEqual({ team: { key: { eqIgnoreCase: 'iws' } } });
  });
});
