import { readFileSync } from 'node:fs';
import { memoryClaimStore } from '../claims.js';
import { linearGql } from '../linear.js';
import { OverlapRefusal } from '../overlap.js';
import { RELEASE_NOTE_AREAS, RELEASE_NOTE_KINDS } from '../release-note.js';
import { refusalText } from '../refusal.js';
import { StrictLinear } from '../strict-linear.js';
import { fakeGql, fakeState } from './strict-fake-linear.helper.js';

async function thrown(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    return error;
  }
  throw new Error('the call was not refused');
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('a refused call says what kind of refusal it is', () => {
  it('a Release note with an area this server does not take is invalid: the same call is refused again', async () => {
    const state = fakeState({ projects: [] });
    state.labels.push({ id: 'l-rn', name: 'release-note', isGroup: false });
    const strict = new StrictLinear({
      gql: fakeGql(state),
      claims: memoryClaimStore(),
      now: () => new Date('2026-11-01T12:00:00Z'),
    });
    const body = 'Added · Currentbot · You can ask the bot how a feature works. · flag: none';
    const error = await thrown(
      strict.setState('ENG-1', [{ section: 'Release note', mode: 'replace', body }]),
    );
    expect(refusalText(error)).toMatch(
      /^Error \[invalid\]: [\s\S]*area "Currentbot" is not one of/,
    );
  });

  it('Linear failing (a gateway status, a GraphQL error, a rate limit) is transient: the same call may pass later', async () => {
    for (const response of [
      json({}, 502),
      json({ errors: [{ message: 'Internal server error' }] }),
      json({ errors: [{ extensions: { code: 'RATELIMITED' } }] }, 429),
    ]) {
      const gql = linearGql({
        token: 'lin_api_test',
        fetch: () => Promise.resolve(response.clone()),
        sleep: () => Promise.resolve(),
      });
      const error = await thrown(gql('mutation { issueCreate { success } }'));
      expect(refusalText(error)).toMatch(/^Error \[transient\]: /);
    }
  });

  it('the network failing is transient', () => {
    expect(refusalText(new TypeError('fetch failed'))).toBe('Error [transient]: fetch failed');
  });

  it('an overlap refusal is invalid and says overlap, so a filer checks again instead of changing the draft', () => {
    expect(refusalText(new OverlapRefusal('ENG-2 is close', [], []))).toBe(
      'Error [invalid; overlap]: ENG-2 is close',
    );
  });

  it('the kinds and areas a client reads ship in dist/ as release-note.json, the list this server checks', () => {
    const shipped = JSON.parse(
      readFileSync(new URL('../release-note.json', import.meta.url), 'utf8'),
    ) as { kinds: string[]; areas: string[] };
    expect(shipped).toEqual({ kinds: [...RELEASE_NOTE_KINDS], areas: [...RELEASE_NOTE_AREAS] });
  });
});
