import { describe, expect, it } from '@jest/globals';
import { memoryClaimStore } from '../claims.js';
import { StrictLinear, slackThreadLinkOrNull } from '../strict-linear.js';
import { fakeGql, fakeState, type FakeState } from './strict-fake-linear.helper.js';

function setup(overrides: Partial<FakeState> = {}) {
  const state = fakeState(overrides);
  const strict = new StrictLinear({
    gql: fakeGql(state),
    claims: memoryClaimStore(),
    handsOffLabels: ['no-agents'],
    now: () => new Date('2026-12-01T12:00:00Z'),
  });
  return { state, strict };
}

const PLAIN = 'https://team.slack.com/archives/C0CN154UMTM/p1764537849123456';
const THREADED = `${PLAIN}?thread_ts=1764537849.123456&cid=C0CN154UMTM`;

describe('link_slack_thread', () => {
  it('links the thread with comment sync, stored without the query Slack adds once a thread exists', async () => {
    const { state, strict } = setup();
    const result = await strict.linkSlackThread('ENG-1', THREADED);
    expect(result).toMatchObject({ issue: 'ENG-1', linked: true, attachment: { url: PLAIN } });
    const call = state.calls.find((c) => c.operation === 'StrictSlackLink');
    expect(call?.variables).toEqual({ issueId: state.issue.id, url: PLAIN, sync: true });
  });

  it('links a second ticket from the same thread with sync off, since a thread syncs with one ticket', async () => {
    const { state, strict } = setup();
    const result = await strict.linkSlackThread('ENG-1', THREADED, false);
    expect(result).toMatchObject({ linked: true, synced: false });
    const call = state.calls.find((c) => c.operation === 'StrictSlackLink');
    expect(call?.variables).toEqual({ issueId: state.issue.id, url: PLAIN, sync: false });
  });

  it('finds the existing link on a second call for the same thread, in either form', async () => {
    const { state, strict } = setup();
    await strict.linkSlackThread('ENG-1', PLAIN);
    const again = await strict.linkSlackThread('ENG-1', THREADED);
    expect(again).toMatchObject({ linked: false, attachment: { url: PLAIN } });
    expect(state.calls.filter((c) => c.operation === 'StrictSlackLink')).toHaveLength(1);
  });

  it('refuses a URL that is not a Slack message permalink, before writing anything', async () => {
    const { state, strict } = setup();
    await expect(
      strict.linkSlackThread('ENG-1', 'https://evil.example/archives/C1/p1764537849123456'),
    ).rejects.toThrow(/not a Slack message permalink/);
    await expect(
      strict.linkSlackThread('ENG-1', 'https://team.slack.com/messages/C1'),
    ).rejects.toThrow(/not a Slack message permalink/);
    expect(state.calls.some((c) => c.operation === 'StrictSlackLink')).toBe(false);
  });

  it('refuses a ticket with a hands-off label', async () => {
    const { state, strict } = setup();
    state.issue.labels = ['no-agents'];
    await expect(strict.linkSlackThread('ENG-1', PLAIN)).rejects.toThrow(/no-agents/);
    expect(state.calls.some((c) => c.operation === 'StrictSlackLink')).toBe(false);
  });
});

describe('slackThreadLinkOrNull', () => {
  it('accepts workspace and enterprise hosts and rejects lookalikes', () => {
    expect(slackThreadLinkOrNull(`${PLAIN}#frag`)).toBe(PLAIN);
    expect(
      slackThreadLinkOrNull('https://acme.enterprise.slack.com/archives/C1/p1764537849123456'),
    ).toBe('https://acme.enterprise.slack.com/archives/C1/p1764537849123456');
    expect(
      slackThreadLinkOrNull('https://slack.com.evil.example/archives/C1/p1764537849123456'),
    ).toBeNull();
    expect(slackThreadLinkOrNull('http://team.slack.com/archives/C1/p1764537849123456')).toBeNull();
    expect(slackThreadLinkOrNull('not a url')).toBeNull();
  });
});
