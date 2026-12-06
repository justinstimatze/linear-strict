/**
 * The one seam every model call goes through: the sign-off judge and the
 * team router. Each asks for a JSON object of a fixed shape, so the shape is enforced by the API rather than asked for in prose.
 *
 * `anthropic` is the Messages API, with the system block
 * marked for the prompt cache. `openai` is any OpenAI-compatible
 * chat/completions endpoint (a self-hosted router, Mistral, vLLM), with a
 * strict `json_schema` response format; those providers cache a repeated
 * prefix on their own when they cache at all, and the system message is
 * always first and byte-identical, so it is the prefix they would cache.
 */
import { resolveJudgeKey } from './judge-key.js';
import { UpstreamError } from './refusal.js';
import { type ApiUsage, logUsage } from './usage-log.js';

export type ModelApi = 'anthropic' | 'openai';

export interface ModelRoute {
  api: ModelApi;
  apiKey: string;
  /** Messages: the host, with no path. OpenAI-compatible: the base URL including its version, e.g. https://router.example/v1. */
  baseUrl?: string | undefined;
  /** Where the key came from, for messages; never the key. */
  source: string;
}

export interface StructuredRequest {
  /** usage.jsonl's call name. */
  call: string;
  model: string;
  /** Identical on every call of this kind, so it is the cached prefix. */
  system: string;
  user: string;
  schemaName: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  /** Messages only: the cache marker's lifetime, when 5 minutes is too short. */
  cacheTtl?: '1h';
  /** Messages only: output_config.effort. */
  effort?: 'low' | 'medium' | 'high';
}

export type StructuredReply =
  | { stop: 'done'; text: string }
  | { stop: 'refusal' }
  | { stop: 'max_tokens' }
  | { stop: 'other'; reason: string; text: string };

export type StructuredCall = (request: StructuredRequest) => Promise<StructuredReply>;

const RETRY_STATUSES = new Set([502, 503, 504, 529]);

/**
 * Sends the request again, once, after a pause, when the gateway timed out or
 * the connection failed. A gateway often finishes the work after it has
 * answered 504, so the identical request returns quickly the second time.
 * Client errors are never retried.
 */
function retryingOnce(post: typeof fetch, pauseMs: number): typeof fetch {
  return async (...args: Parameters<typeof fetch>) => {
    let first: Response | undefined;
    try {
      first = await post(...args);
    } catch {
      // network error: fall through to the retry
    }
    if (first && !RETRY_STATUSES.has(first.status)) return first;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    return post(...args);
  };
}

/** Throws on an HTTP error; the caller decides what a failure means. */
export function structuredCall(
  route: ModelRoute,
  post: typeof fetch = fetch,
  retryPauseMs = 2000,
): StructuredCall {
  const send = retryingOnce(post, retryPauseMs);
  return route.api === 'openai' ? openaiCall(route, send) : anthropicCall(route, send);
}

function anthropicCall(route: ModelRoute, post: typeof fetch): StructuredCall {
  const url = `${route.baseUrl ?? 'https://api.anthropic.com'}/v1/messages`;
  return async (request) => {
    const response = await post(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': route.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: request.model,
        max_tokens: request.maxTokens,
        output_config: {
          ...(request.effort ? { effort: request.effort } : {}),
          format: { type: 'json_schema', schema: request.schema },
        },
        system: [
          {
            type: 'text',
            text: request.system,
            cache_control: {
              type: 'ephemeral',
              ...(request.cacheTtl ? { ttl: request.cacheTtl } : {}),
            },
          },
        ],
        messages: [{ role: 'user', content: request.user }],
      }),
    });
    const body = (await response.json()) as {
      content?: { type: string; text?: string }[];
      stop_reason?: string;
      usage?: ApiUsage;
      error?: { message?: string };
    };
    if (!response.ok)
      throw new UpstreamError(
        `${String(response.status)} ${body.error?.message ?? response.statusText}`,
      );
    logUsage(request.call, request.model, body.usage);
    if (body.stop_reason === 'refusal') return { stop: 'refusal' };
    if (body.stop_reason === 'max_tokens') return { stop: 'max_tokens' };
    return { stop: 'done', text: body.content?.find((block) => block.type === 'text')?.text ?? '' };
  };
}

function openaiCall(route: ModelRoute, post: typeof fetch): StructuredCall {
  const base = (route.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = `${base}/chat/completions`;
  return async (request) => {
    const response = await post(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${route.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        max_tokens: request.maxTokens,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: request.schemaName, schema: request.schema, strict: true },
        },
      }),
    });
    const body = (await response.json()) as {
      choices?: {
        finish_reason?: string;
        message?: { content?: string | null; refusal?: string | null };
      }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
      error?: { message?: string } | string;
    };
    if (!response.ok) {
      const message = typeof body.error === 'string' ? body.error : body.error?.message;
      throw new UpstreamError(`${String(response.status)} ${message ?? response.statusText}`);
    }
    const cached = body.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    logUsage(
      request.call,
      request.model,
      body.usage && {
        input_tokens: (body.usage.prompt_tokens ?? 0) - cached,
        output_tokens: body.usage.completion_tokens ?? 0,
        cache_read_input_tokens: cached,
      },
    );
    const choice = body.choices?.[0];
    if (choice?.message?.refusal || choice?.finish_reason === 'content_filter')
      return { stop: 'refusal' };
    if (choice?.finish_reason === 'length') return { stop: 'max_tokens' };
    const text = choice?.message?.content ?? '';
    if (choice?.finish_reason && choice.finish_reason !== 'stop')
      return { stop: 'other', reason: choice.finish_reason, text };
    return { stop: 'done', text };
  };
}

/**
 * Which endpoint the model calls use. LINEAR_STRICT_MODEL_API=openai sends
 * them to LINEAR_STRICT_MODEL_BASE_URL with LINEAR_STRICT_MODEL_API_KEY, and
 * needs a model named for each role in use (LINEAR_STRICT_MODEL, or the
 * per-role variables), since the Claude defaults mean nothing there.
 * Otherwise it is Anthropic's Messages API with the judge key, as before;
 * LINEAR_STRICT_MODEL_BASE_URL then points it at a Messages-compatible host.
 * Null when no key is configured.
 */
export function modelRouteFromEnv(
  env: Record<string, string | undefined>,
  anthropicKey: () => { key: string; source: string } | null = resolveJudgeKey,
): ModelRoute | null {
  const api = env['LINEAR_STRICT_MODEL_API']?.trim() || 'anthropic';
  const baseUrl = env['LINEAR_STRICT_MODEL_BASE_URL']?.trim() || undefined;
  if (api === 'openai') {
    if (!baseUrl)
      throw new Error(
        'LINEAR_STRICT_MODEL_API=openai needs LINEAR_STRICT_MODEL_BASE_URL, the endpoint up to and including its version (for example https://router.example/v1).',
      );
    const apiKey = env['LINEAR_STRICT_MODEL_API_KEY']?.trim();
    if (!apiKey)
      throw new Error('LINEAR_STRICT_MODEL_API=openai needs LINEAR_STRICT_MODEL_API_KEY.');
    return { api, apiKey, baseUrl, source: 'LINEAR_STRICT_MODEL_API_KEY' };
  }
  if (api !== 'anthropic')
    throw new Error(`LINEAR_STRICT_MODEL_API must be anthropic or openai, not ${api}.`);
  const found = anthropicKey();
  return found ? { api, apiKey: found.key, baseUrl, source: found.source } : null;
}

/**
 * The model for one role: its own variable, then LINEAR_STRICT_MODEL, then
 * the Claude default, which only an Anthropic route may fall back to.
 */
export function modelFor(
  route: ModelRoute,
  env: Record<string, string | undefined>,
  roleVariable: string,
  anthropicDefault: string,
): string {
  const named = env[roleVariable]?.trim() || env['LINEAR_STRICT_MODEL']?.trim();
  if (named) return named;
  if (route.api === 'anthropic') return anthropicDefault;
  throw new Error(
    `LINEAR_STRICT_MODEL_API=openai needs a model: set LINEAR_STRICT_MODEL, or ${roleVariable} for this role.`,
  );
}
