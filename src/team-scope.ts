/**
 * The teams this server serves, from LINEAR_STRICT_TEAMS (comma-separated team keys). Unset, it
 * serves every team its token can see. Set, a ticket on any other team can't be read or written,
 * and nothing is filed, searched for overlaps, listed or moved there. A token sees every team its
 * user or app belongs to; this narrows a server that serves one team, such as an intake agent, to
 * that team, whatever the agent asks for.
 */

export type TeamScope = readonly string[];

export function teamScopeFromEnv(env: NodeJS.ProcessEnv): TeamScope | undefined {
  const keys = (env['LINEAR_STRICT_TEAMS'] ?? '')
    .split(',')
    .map((key) => key.trim().toUpperCase())
    .filter(Boolean);
  return keys.length > 0 ? keys : undefined;
}

/** Throws unless the team key is one this server serves (always passes with no scope). */
export function checkTeamScope(
  scope: TeamScope | undefined,
  key: string | null | undefined,
  what: string,
) {
  if (!scope) return;
  if (key && scope.includes(key.trim().toUpperCase())) return;
  throw new Error(
    `${what} is not on a team this server serves (${scope.join(', ')}). Nothing was read or written.`,
  );
}
