#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pkg from '../package.json' with { type: 'json' };
import { runAuditCli } from './audit-cli.js';
import { runAuthCli } from './auth/cli.js';
import { createRefreshingProvider } from './auth/refreshing-provider.js';
import { resolveLinearAuth } from './auth/resolve.js';
import { fileClaimStore } from './claims.js';
import { getPrincipalConfig, logError } from './config.js';
import { STRICT_INSTRUCTIONS } from './instructions.js';
import { linearGql } from './linear.js';
import { runServer } from './server.js';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { askPost, askPre } from './hook.js';
import { runInstallCli, signOffHookHealth } from './install.js';
import { DEFAULT_JUDGE_MODEL, judgeSignOff } from './judge.js';
import { modelFor, modelRouteFromEnv } from './model-call.js';
import { DEFAULT_ROUTE_MODEL, routeJudge, teamRoutingFromEnv, type RouteJudge } from './route.js';
import { checksRulesFromEnv } from './checks.js';
import { fileOverlapCache, findOverlapsDeadlineFromEnv } from './overlap-cache.js';
import { OVERLAP_MODEL, type OverlapReader, overlapReader } from './overlap-model.js';
import { type Elicitor, elicitSignOff, previewSignOff } from './sign-off.js';
import { defaultStateDir, fileSignOffStore } from './sign-off-store.js';
import { guardInstance } from './single-instance.js';
import { releaseNoteGateFromEnv, releaseNoteLabelsFromEnv } from './release-note.js';
import { type SignOffRequest, StrictLinear } from './strict-linear.js';
import { strictToolHandlers, toolDefinitionsFor } from './tools.js';

async function main(): Promise<void> {
  const auth = resolveLinearAuth();
  if (!auth) {
    throw new Error(
      'Linear credentials not found. Set LINEAR_API_TOKEN (or LINEAR_API_KEY), pass --token, or run `linear-strict auth login`.',
    );
  }

  const connection: { server?: Elicitor } = {};
  const claims = fileClaimStore();
  const signOff = chooseSignOff(() => connection.server);
  // Static, unlike the server's own auth: LINEAR_PRINCIPAL_TOKEN isn't
  // refreshed or store-backed, so its Gql is built once and reused across
  // every rebuild below, instead of losing its rate-limit backoff state
  // each time the primary token refreshes.
  const principalConfig = getPrincipalConfig();
  const principalGql = principalConfig ? linearGql({ token: principalConfig.token }) : undefined;
  // The overlap check reads every open title with a model when a model route is configured.
  // A route that can't be read leaves it on Linear's searches rather than stopping the server.
  let readOverlap: OverlapReader | undefined;
  if (process.env['LINEAR_STRICT_OVERLAP'] !== 'search') {
    try {
      const route = modelRouteFromEnv(process.env);
      if (route)
        readOverlap = overlapReader({
          ...route,
          model: modelFor(route, process.env, 'LINEAR_STRICT_OVERLAP_MODEL', OVERLAP_MODEL),
        });
    } catch (error) {
      process.stderr.write(
        `linear-strict: create_issue's overlap check uses Linear's searches: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  // find_overlaps' answers, shared with create_issue across this machine's server processes for an hour.
  const overlapCache = fileOverlapCache();
  const findOverlapsDeadlineMs = findOverlapsDeadlineFromEnv(process.env);
  // Agents' own work goes on its own team when LINEAR_STRICT_FLEET_TEAM and
  // LINEAR_STRICT_PRODUCT_TEAMS are set; the judge key, when present, reads each claim.
  let routeReader: RouteJudge | undefined;
  try {
    const route = modelRouteFromEnv(process.env);
    if (route && teamRoutingFromEnv(process.env))
      routeReader = routeJudge({
        ...route,
        model: modelFor(route, process.env, 'LINEAR_STRICT_ROUTE_MODEL', DEFAULT_ROUTE_MODEL),
      });
  } catch (error) {
    process.stderr.write(
      `linear-strict: team routing requires noticed_by but no model reads it: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  const teamRouting = teamRoutingFromEnv(process.env, routeReader);
  // Teams whose tickets carry ## Checks, read with the project's rulebook. It is read once, here, so
  // a change to it takes effect at the next restart; a rulebook that won't read leaves Checks off.
  const checks = checksRulesFromEnv(process.env);
  // One StrictLinear per access token, so its viewer lookup is cached until a
  // refresh rotates the token.
  const handlers = createRefreshingProvider({
    getConfig: () => auth.getConfig(),
    build: (config) =>
      strictToolHandlers(
        new StrictLinear({
          gql: linearGql({ token: config.token, kind: config.type }),
          claims,
          mainBranch: process.env['LINEAR_STRICT_MAIN_BRANCH'] || 'main',
          productionEnv: process.env['LINEAR_STRICT_PRODUCTION_ENV'] || 'production',
          handsOffLabels: (process.env['LINEAR_STRICT_HANDS_OFF_LABELS'] || 'no-agents')
            .split(',')
            .map((label) => label.trim())
            .filter(Boolean),
          releaseNoteLabels: releaseNoteLabelsFromEnv(process.env),
          releaseNoteGate: releaseNoteGateFromEnv(process.env),
          signOff,
          overlapReader: readOverlap,
          overlapCache,
          findOverlapsDeadlineMs,
          teamRouting,
          checks,
          principal:
            principalConfig && principalGql
              ? { gql: principalGql, userId: principalConfig.userId }
              : undefined,
        }),
      ),
  });
  // Resolve now, so a stored login past its expiry is refreshed, or fails with
  // a re-login hint, before the server accepts calls.
  await handlers.get();

  let lastCallAt = 0;
  const guard =
    process.env['LINEAR_STRICT_SINGLE_INSTANCE'] === '0'
      ? undefined
      : guardInstance({
          dir: path.join(defaultStateDir(), 'instances'),
          identity: serverIdentity(),
          lastCallAt: () => lastCallAt,
          exit: (reason) => {
            process.stderr.write(`linear-strict: exiting because ${reason}.\n`);
            process.exit(0);
          },
        });
  process.on('exit', () => guard?.stop());

  connection.server = await runServer(
    {
      name: 'linear-strict',
      version: pkg.version,
      instructions: STRICT_INSTRUCTIONS,
      tools: toolDefinitionsFor(checks !== undefined),
      call: async (name, args) => {
        lastCallAt = Date.now();
        const handler = (await handlers.get())[name];
        if (!handler) throw new Error(`Unknown tool: ${name}`);
        return handler(args);
      },
    },
    new StdioServerTransport(),
  );
  // A client that closes our stdin is done with us.
  process.stdin.on('end', () => process.exit(0));
}

/**
 * What makes two servers under one parent the same server: the program, its
 * arguments, the directory, and the Linear and judge settings it was given
 * (secrets hashed with the rest, never stored).
 */
function serverIdentity(): string[] {
  const script = process.argv[1] ?? '';
  let real = script;
  try {
    real = realpathSync(script);
  } catch {
    // Keep the path as given.
  }
  const env = Object.entries(process.env)
    .filter(([key]) => key.startsWith('LINEAR_') || key === 'ANTHROPIC_API_KEY')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value ?? ''}`);
  return [real, ...process.argv.slice(2), process.cwd(), ...env];
}

/**
 * Who approves dropping an unticked Done when item. LINEAR_STRICT_SIGN_OFF=judge
 * hands it to a model, so an unattended session never waits. Otherwise the
 * person decides: through AskUserQuestion's preview when the client is Claude
 * Code and the hooks are installed, else through the elicitation form.
 */
function chooseSignOff(getServer: () => Elicitor | undefined) {
  const mode = process.env['LINEAR_STRICT_SIGN_OFF'] || 'person';
  if (mode === 'judge') {
    const route = modelRouteFromEnv(process.env);
    if (!route) {
      throw new Error(
        `LINEAR_STRICT_SIGN_OFF=judge needs a model: an Anthropic key (run \`linear-strict auth judge-key set\`, or set ANTHROPIC_API_KEY), or LINEAR_STRICT_MODEL_API=openai with its base URL and key.`,
      );
    }
    return judgeSignOff({
      ...route,
      model: modelFor(route, process.env, 'LINEAR_STRICT_JUDGE_MODEL', DEFAULT_JUDGE_MODEL),
    });
  }
  if (mode !== 'person')
    throw new Error(`LINEAR_STRICT_SIGN_OFF must be person or judge, not ${mode}.`);
  const elicit = elicitSignOff(getServer);
  const preview = previewSignOff(fileSignOffStore());
  return (request: SignOffRequest) => {
    if (request.token) return preview(request);
    if (getServer()?.getClientVersion?.()?.name !== 'claude-code') return elicit(request);
    const health = signOffHookHealth();
    if (health.files.length > 0 && health.problems.length > 0) {
      // Hooks that can't run would leave the question unanswered for good; the form still works.
      process.stderr.write(
        `linear-strict: sign-off hooks can't run, asking through the form instead: ${health.problems.join(' ')}\n`,
      );
    }
    return health.files.length > 0 && health.problems.length === 0
      ? preview(request)
      : elicit(request);
  };
}

function runHook(event: string | undefined): number {
  if (event !== 'ask-pre' && event !== 'ask-post') {
    process.stderr.write(
      'Usage: linear-strict hook ask-pre|ask-post (run by Claude Code, with the hook payload on stdin)\n',
    );
    return 1;
  }
  let input: Parameters<typeof askPre>[0];
  try {
    input = JSON.parse(readFileSync(0, 'utf8')) as typeof input;
  } catch (error) {
    // Not a payload this hook can read, so it can't be a sign-off: let the question through.
    process.stderr.write(`linear-strict hook: unreadable input (${(error as Error).message})\n`);
    return 0;
  }
  const result = (event === 'ask-pre' ? askPre : askPost)(input, fileSignOffStore());
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  return result.code;
}

const args = process.argv.slice(2);
if (args[0] === 'install') {
  try {
    process.exit(runInstallCli(args.slice(1)));
  } catch (error) {
    logError('Install failed', error);
    process.exit(1);
  }
} else if (args[0] === 'hook') {
  process.exit(runHook(args[1]));
} else if (args[0] === 'audit') {
  runAuditCli(args.slice(1)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      logError('Audit failed', error);
      process.exit(1);
    },
  );
} else if (args[0] === 'auth') {
  runAuthCli(args.slice(1)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      logError('Auth command failed', error);
      process.exit(1);
    },
  );
} else {
  // Exit on these explicitly: a registered listener otherwise replaces Node's
  // default termination, and the server would ignore its parent's shutdown.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => process.exit(0));
  }
  process.on('unhandledRejection', (reason) => {
    logError('Unhandled rejection', reason);
  });
  main().catch((error: unknown) => {
    logError('linear-strict failed to start', error);
    process.exit(1);
  });
}
