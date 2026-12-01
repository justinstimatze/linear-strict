import { describe, expect, it } from '@jest/globals';
import { judgeSignOff } from '../judge.js';
import { modelFor, modelRouteFromEnv, structuredCall } from '../model-call.js';
import { overlapReader } from '../overlap-model.js';
import { routeJudge } from '../route.js';

function fakeFetch(reply: unknown, status = 200) {
  const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
    [];
  const fake = ((url: string, init: RequestInit) => {
    sent.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
    });
    return Promise.resolve(new Response(JSON.stringify(reply), { status }));
  }) as unknown as typeof fetch;
  return { fake, sent };
}

const chat = (content: string, finish = 'stop') => ({
  choices: [{ finish_reason: finish, message: { content } }],
  usage: {
    prompt_tokens: 900,
    completion_tokens: 40,
    prompt_tokens_details: { cached_tokens: 800 },
  },
});

const REQUEST = {
  call: 'test',
  model: 'mistral-large-2512',
  system: 'You decide.',
  user: 'The ticket.',
  schemaName: 'verdict',
  schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  maxTokens: 100,
};

describe('an OpenAI-compatible model route', () => {
  it('sends a strict json_schema chat completion to the base URL with a bearer key', async () => {
    const { fake, sent } = fakeFetch(chat('{"ok":true}'));
    const call = structuredCall(
      { api: 'openai', apiKey: 'router-key', baseUrl: 'https://router.example/v1/', source: '' },
      fake,
    );
    await expect(call(REQUEST)).resolves.toEqual({ stop: 'done', text: '{"ok":true}' });
    expect(sent[0]?.url).toBe('https://router.example/v1/chat/completions');
    expect(sent[0]?.headers['authorization']).toBe('Bearer router-key');
    expect(sent[0]?.headers['x-api-key']).toBeUndefined();
    expect(sent[0]?.body).toMatchObject({
      model: 'mistral-large-2512',
      messages: [
        { role: 'system', content: 'You decide.' },
        { role: 'user', content: 'The ticket.' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'verdict', strict: true } },
    });
  });

  it('reports a refusal, a cut-off reply and an HTTP error as such', async () => {
    const route = { api: 'openai' as const, apiKey: 'k', baseUrl: 'https://r/v1', source: '' };
    const refused = fakeFetch({ choices: [{ finish_reason: 'stop', message: { refusal: 'no' } }] });
    await expect(structuredCall(route, refused.fake)(REQUEST)).resolves.toEqual({
      stop: 'refusal',
    });
    const cut = fakeFetch(chat('{"ok":', 'length'));
    await expect(structuredCall(route, cut.fake)(REQUEST)).resolves.toEqual({
      stop: 'max_tokens',
    });
    const down = fakeFetch({ error: { message: 'no credit' } }, 402);
    await expect(structuredCall(route, down.fake)(REQUEST)).rejects.toThrow('402 no credit');
  });

  it('runs the sign-off judge on the route', async () => {
    const { fake, sent } = fakeFetch(chat('{"approve":false,"reason":"Nothing backs it."}'));
    const judge = judgeSignOff({
      api: 'openai',
      apiKey: 'k',
      baseUrl: 'https://r/v1',
      model: 'mistral-large-2512',
      fetch: fake,
    });
    await expect(
      judge({
        identifier: 'ENG-1',
        title: 'A ticket',
        description: 'Text',
        dropped: ['check A'],
        added: [],
        reason: 'r',
        risk: 'k',
      }),
    ).resolves.toMatchObject({ outcome: 'declined', note: 'Nothing backs it.' });
    expect(sent[0]?.url).toBe('https://r/v1/chat/completions');
  });

  it('runs the overlap reader on the route', async () => {
    const { fake } = fakeFetch(
      chat('{"overlaps":[{"identifier":"ENG-7","reason":"both drop logs"}]}'),
    );
    const read = overlapReader({
      api: 'openai',
      apiKey: 'k',
      baseUrl: 'https://r/v1',
      model: 'm',
      fetch: fake,
    });
    await expect(read('ENG-7 Drop logs', 'New ticket')).resolves.toEqual([
      { identifier: 'ENG-7', reason: 'both drop logs' },
    ]);
  });
});

describe('the reply limit on reasoning models', () => {
  const anthropicReply = (text: string) => ({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text }],
  });
  const overlapText = '{"overlaps":[]}';
  const routeText = '{"route":"product","reason":"r"}';

  it.each([
    ['openai', chat(overlapText), chat(routeText), 'https://r/v1'],
    ['anthropic', anthropicReply(overlapText), anthropicReply(routeText), undefined],
  ] as const)(
    'asks for 16000 tokens from the overlap reader and the router on %s',
    async (api, overlapBody, routeBody, baseUrl) => {
      const overlap = fakeFetch(overlapBody);
      await overlapReader({ api, apiKey: 'k', baseUrl, model: 'm', fetch: overlap.fake })(
        'list',
        'ticket',
      );
      expect(overlap.sent[0]?.body['max_tokens']).toBe(16000);
      const route = fakeFetch(routeBody);
      await routeJudge({ api, apiKey: 'k', baseUrl, model: 'm', fetch: route.fake })({
        title: 't',
        description: 'd',
      } as never);
      expect(route.sent[0]?.body['max_tokens']).toBe(16000);
    },
  );
});

describe('modelRouteFromEnv', () => {
  const noKey = () => null;

  it('reads the OpenAI-compatible route from its three variables', () => {
    expect(
      modelRouteFromEnv(
        {
          LINEAR_STRICT_MODEL_API: 'openai',
          LINEAR_STRICT_MODEL_BASE_URL: 'https://router.example/v1',
          LINEAR_STRICT_MODEL_API_KEY: 'router-key',
        },
        noKey,
      ),
    ).toEqual({
      api: 'openai',
      apiKey: 'router-key',
      baseUrl: 'https://router.example/v1',
      source: 'LINEAR_STRICT_MODEL_API_KEY',
    });
  });

  it('refuses an OpenAI route missing its base URL or key, and an unknown API', () => {
    expect(() => modelRouteFromEnv({ LINEAR_STRICT_MODEL_API: 'openai' }, noKey)).toThrow(
      /LINEAR_STRICT_MODEL_BASE_URL/,
    );
    expect(() =>
      modelRouteFromEnv(
        { LINEAR_STRICT_MODEL_API: 'openai', LINEAR_STRICT_MODEL_BASE_URL: 'https://r/v1' },
        noKey,
      ),
    ).toThrow(/LINEAR_STRICT_MODEL_API_KEY/);
    expect(() => modelRouteFromEnv({ LINEAR_STRICT_MODEL_API: 'gemini' }, noKey)).toThrow(
      /anthropic or openai/,
    );
  });

  it('stays on Anthropic with the judge key by default, and is null without one', () => {
    expect(modelRouteFromEnv({}, noKey)).toBeNull();
    expect(modelRouteFromEnv({}, () => ({ key: 'sk-ant-x', source: 'ANTHROPIC_API_KEY' }))).toEqual(
      { api: 'anthropic', apiKey: 'sk-ant-x', baseUrl: undefined, source: 'ANTHROPIC_API_KEY' },
    );
  });
});

describe('modelFor', () => {
  const openai = { api: 'openai' as const, apiKey: 'k', source: '' };
  const anthropic = { api: 'anthropic' as const, apiKey: 'k', source: '' };

  it('takes the role variable, then LINEAR_STRICT_MODEL, then the Claude default on Anthropic only', () => {
    const env = { LINEAR_STRICT_MODEL: 'mistral-large-2512', LINEAR_STRICT_JUDGE_MODEL: 'judge-m' };
    expect(modelFor(openai, env, 'LINEAR_STRICT_JUDGE_MODEL', 'claude-x')).toBe('judge-m');
    expect(modelFor(openai, env, 'LINEAR_STRICT_ROUTE_MODEL', 'claude-x')).toBe(
      'mistral-large-2512',
    );
    expect(modelFor(anthropic, {}, 'LINEAR_STRICT_ROUTE_MODEL', 'claude-x')).toBe('claude-x');
    expect(() => modelFor(openai, {}, 'LINEAR_STRICT_ROUTE_MODEL', 'claude-x')).toThrow(
      /LINEAR_STRICT_MODEL/,
    );
  });
});

describe('retrying a gateway timeout', () => {
  const route = {
    api: 'openai',
    apiKey: 'k',
    baseUrl: 'https://router.example/v1',
    source: '',
  } as const;
  const sequence = (...replies: (Response | Error)[]) => {
    let sent = 0;
    const fake = (() => {
      const next = replies[sent++];
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }) as unknown as typeof fetch;
    return { fake, count: () => sent };
  };
  const ok = () => new Response(JSON.stringify(chat('{"ok":true}')), { status: 200 });
  const html504 = () => new Response('<html>504</html>', { status: 504 });

  it('a 504 then a 200 returns the answer', async () => {
    const { fake, count } = sequence(html504(), ok());
    await expect(structuredCall(route, fake, 0)(REQUEST)).resolves.toEqual({
      stop: 'done',
      text: '{"ok":true}',
    });
    expect(count()).toBe(2);
  });

  it('a network error then a 200 returns the answer', async () => {
    const { fake } = sequence(new TypeError('fetch failed'), ok());
    await expect(structuredCall(route, fake, 0)(REQUEST)).resolves.toMatchObject({ stop: 'done' });
  });

  it('two 504s throw after exactly two attempts', async () => {
    const { fake, count } = sequence(html504(), html504(), ok());
    await expect(structuredCall(route, fake, 0)(REQUEST)).rejects.toThrow();
    expect(count()).toBe(2);
  });

  it('a 400 is not retried', async () => {
    const { fake, count } = sequence(
      new Response(JSON.stringify({ error: { message: 'bad schema' } }), { status: 400 }),
      ok(),
    );
    await expect(structuredCall(route, fake, 0)(REQUEST)).rejects.toThrow('400 bad schema');
    expect(count()).toBe(1);
  });

  it('the Messages path retries a 529 too', async () => {
    const reply = { content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' };
    const { fake, count } = sequence(
      new Response('{}', { status: 529 }),
      new Response(JSON.stringify(reply), { status: 200 }),
    );
    await expect(
      structuredCall({ api: 'anthropic', apiKey: 'k', source: '' }, fake, 0)(REQUEST),
    ).resolves.toEqual({ stop: 'done', text: 'hi' });
    expect(count()).toBe(2);
  });
});
