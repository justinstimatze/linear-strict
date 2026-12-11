import { createHash } from 'node:crypto';
import {
  type FieldChanges,
  type Person,
  pullRequestUrl,
  resolveFields,
  resolveMentions,
  resolveSubscribers,
  TEAM_STATES_BY_ID_QUERY,
} from './fields.js';
import type { ClaimRecord, ClaimStore } from './claims.js';
import { diffOps, lineDiff } from './diff.js';
import { type PmNode, renderMarkdown } from './prosemirror.js';
import {
  type Connection,
  type Gql,
  type Omission,
  PAGE_SIZE,
  errorMessage,
  paginate,
} from './graphql.js';
import {
  type SectionPatch,
  addQuestion,
  answerQuestion,
  applySectionPatches,
  CHECKS_PATCHABLE_SECTIONS,
  commentKind,
  PATCHABLE_SECTIONS,
  lintForState,
  citedPullRequestNumbers,
  uncitedTicks,
  listQuestions,
  nextQuestionId,
  stripMarker,
  readSection,
  withoutGeneratedBlocks,
  impactTexts,
} from './sections.js';
import {
  type AttachmentNode,
  mergedOffMain,
  type PullRequest,
  pullRequests,
  shippedStateFindings,
} from './facts.js';
import { StrictWorkspace } from './workspace.js';
import { type UnclaimedFilings, unclaimedFilings } from './filings.js';
import {
  closestProjects,
  likelyProject,
  projectList,
  projectOpen,
  teamOpenProjects,
} from './home.js';
import {
  type Candidate,
  newBecauseArg,
  OverlapRefusal,
  overlapCandidates,
  checkedCandidates,
  memoryOverlapCheckStore,
  newCheckId,
  type OverlapCheckStore,
  overlapTextHash,
  overlapRefusal,
} from './overlap.js';
import { MARKER_URL, type StoredMarker, markerAttachmentInput } from './marker.js';
import {
  ATTACHMENTS_QUERY,
  CHILDREN_QUERY,
  COMMENT_CREATE,
  COMMENT_UPDATE,
  COMMENTS_QUERY,
  connectionQuery,
  CONTENT_HISTORY_QUERY,
  DESCRIPTION_DOC_QUERY,
  HISTORY_QUERY,
  INVERSE_RELATIONS_QUERY,
  LIST_ISSUES_QUERY,
  ISSUE_CREATE,
  ISSUE_ID_QUERY,
  ISSUE_QUERY,
  ISSUE_UPDATE,
  MARKER_DELETE,
  MARKER_UPSERT,
  PR_LINK,
  ISSUE_ATTACHMENTS_QUERY,
  ISSUE_FILES_QUERY,
  FILE_UPLOAD,
  ATTACH_FILE,
  SLACK_LINK,
  RELATION_CREATE,
  RELATION_DELETE,
  ATTACHMENT_DELETE,
  RELATIONS_QUERY,
  ISSUE_SUBSCRIBE,
  ISSUE_UNSUBSCRIBE,
  SUBSCRIBERS_QUERY,
  RESTORE_MOVES_QUERY,
  SEARCH_ISSUES_QUERY,
  TEAM_BY_KEY_QUERY,
  TEAM_STATES_QUERY,
  USERS_BY_ID_QUERY,
  VIEWER_QUERY,
} from './queries.js';
import {
  addedChecks,
  CITING,
  doneWhenItems,
  droppedChecks,
  uncitedWarning,
  UNTICKED,
} from './done-when.js';
import {
  addedChecksById,
  checksApply,
  type ChecksRules,
  checksWriteProblems,
  droppedChecksById,
  newIds,
  notMigrated,
  TICKED_BY_GRADER,
  hasSection,
} from './checks.js';
import { type IssueCore, nameOf, personOut, type Viewer } from './issue-core.js';
import {
  type Accounting,
  checkAccounting,
  editedSince,
  findMarker,
  firstUncovered,
  type FoundMarker,
  isSelfApplied,
  type MarkerNode,
} from './reconcile.js';
import {
  checkCommentArgs,
  type CommentArgs,
  type CommentDraft,
  commentBody,
  commentLabel,
  editedCommentText,
  firstContentLine,
  mentionsIn,
  patchSummary,
  rewriteMentions,
  questionFor,
  NOT_NOTIFIED,
} from './comment-rules.js';
import {
  type ListIssuesArgs,
  type ListNode,
  LIST_ISSUES_CAP,
  listFilter,
  listResult,
} from './list-issues.js';
import {
  type ChildNode,
  type CommentNode,
  type HistoryNode,
  type InverseRelationNode,
  type RelationNode,
  cappedFields,
  commentOut,
  descriptionEdits,
  otherAttachments,
  relationsOut,
  releasesOut,
} from './issue-read.js';
import { checkDescopeArgs, checkNothingDropped, signOffRefusal } from './descope.js';
import {
  RELEASE_NOTE_RUBRIC,
  RELEASE_NOTE_SECTION,
  releaseNoteArg,
  type ReleaseNote,
  type ReleaseNoteGate,
  type ReleaseNoteLabels,
  releaseNoteFindings,
  releaseNoteGateRefusal,
  releaseNoteGatesState,
  releaseNoteLabelChanges,
  releaseNoteOf,
  releaseNoteSectionState,
  type ResolvedReleaseNoteLabels,
  resolveReleaseNoteLabels,
} from './release-note.js';
import {
  releaseMovedOutOf,
  restoreRecordProblem,
  type RestoreRule,
  type StateMove,
} from './restore.js';
import { noticedByArg, routeRefusal, type RouteVerdict, type TeamRouting } from './route.js';
import { checkTeamScope, type TeamScope } from './team-scope.js';
import { type AttachDirs, type PutFile, putFileWithFetch, readAttachableImage } from './attach.js';

/**
 * PR statuses in Linear's GitHub attachment metadata that mean not merged.
 * The values seen on a real workspace's ~1,000 PR attachments were open,
 * merged, closed and draft, plus a few with no status at all (2026-09-27).
 */
const NOT_MERGED = ['open', 'closed', 'draft'];
/** A PR opened only to injure code and show a gate going red, then closed unmerged. */
const INJURY_DRAFT_TITLE = /^do[ -]not[ -]merge/i;

/** Pages of issue history get_issue reads; see getIssue. */
const HISTORY_PAGES = 2;

export interface ClaimArgs {
  as?: 'assignee' | 'delegate' | undefined;
  /** Take the assignment from the person who holds it, because they handed it over. */
  take_over?: boolean | undefined;
}

/** set_state's arguments besides the patch, named as the tool names them. */
export interface SetStateOptions {
  /** Comment id the description now reflects the thread through. */
  reconciled_through?: string | undefined;
  /** How each comment the marker moves past is accounted for. */
  accounts_for?: Accounting[] | undefined;
  /** Why a Done when item may be dropped or reworded, or the Impact line reworded. */
  descope_reason?: string | undefined;
  /** description_sha of the description the patch was written against. */
  base?: string | undefined;
  /** What stops being checked or promised if the descope is approved. */
  descope_risk?: string | undefined;
  /** The token of a sign-off question asked earlier, on the retry. */
  sign_off?: string | undefined;
}

export interface CreateIssueArgs {
  team: string;
  title: string;
  sections?: SectionPatch[] | undefined;
  parent?: string | undefined;
  project_id?: string | undefined;
  /** Why this is none of the close open tickets the overlap check returned. */
  new_because?: string | undefined;
  /** Each close open ticket the new one is separate from. */
  distinct_from?: string[] | undefined;
  /** A find_overlaps check_id: distinct_from is judged against the tickets that call returned. */
  overlap_check?: string | undefined;
  /** On a product team, who notices this once it's done and what changes for them. */
  noticed_by?: string | undefined;
  /** Whether a visitor to production will notice this once it ships. */
  release_note?: ReleaseNote | undefined; /** People to subscribe as watchers. */
  subscribers?: string[] | undefined;
  /** File into the team's triage-type state, where whoever triages it gives it a home. */
  triage?: boolean | undefined;
}

export interface StrictLinearOptions {
  gql: Gql;
  claims: ClaimStore;
  /** find_overlaps results create_issue may judge distinct_from against (overlap.ts). */
  overlapChecks?: OverlapCheckStore | undefined;
  /** The teams whose tickets carry ## Checks, and the rulebook interpreter that reads them (checks.ts). */
  checks?: ChecksRules | undefined;
  now?: () => Date;
  /** The branch "Done" means the work is on. Defaults to main. */
  mainBranch?: string;
  /** The environment in `posthog-<env>:<state>` flag labels that means users. Defaults to production. */
  productionEnv?: string;
  /** Labels that make a ticket people-only: every write to it is refused. Defaults to no-agents. */
  handsOffLabels?: string[];
  /**
   * Asks the person at the client to approve dropping unticked Done when
   * items. Without it, only a person editing in Linear can drop one.
   */
  signOff?: (request: SignOffRequest) => Promise<SignOffOutcome | SignOffAnswer>;
  /**
   * A second, read-only credential: the human this identity acts for,
   * wired by pennon's onboard from LINEAR_PRINCIPAL_TOKEN/LINEAR_PRINCIPAL_ID.
   * Absent for most identities — only get_principal_notifications reads it.
   */
  principal?: { gql: Gql; userId: string } | undefined;
  /**
   * Keeps an agent's own work off the product teams: an agent filing onto
   * one has to say what a person using the product will notice. Off when
   * absent.
   */
  teamRouting?: TeamRouting | undefined;
  /** LINEAR_STRICT_TEAMS: the only teams this server reads, writes, lists and files on (team-scope.ts). */
  teams?: TeamScope | undefined;
  /** LINEAR_STRICT_ATTACH_DIRS: the only directories attach_file reads from (attach.ts). Off when absent. */
  attachDirs?: AttachDirs | undefined;
  /** How attach_file PUTs the bytes to Linear's signed upload URL. Defaults to fetch. */
  putFile?: PutFile | undefined;
  /**
   * The label pair that says whether a ticket belongs in the release notes. It takes effect on a
   * team only where the yes and none labels exist; null turns it off. Defaults to release-note,
   * release-note-none and the optional release-note-selfhost.
   */
  releaseNoteLabels?: ReleaseNoteLabels | null | undefined;
  /**
   * What set_status does when a release-note ticket moves to Merged, Verify or Done without a
   * well-formed Release note line: "warn" (the default) moves it and returns release_note_missing;
   * "block" refuses the move.
   */
  releaseNoteGate?: ReleaseNoteGate | undefined;
  /**
   * Lets set_status put a ticket back to Done, with no claim, Done when or tick checks, when the closer
   * recorded a fresh restore for it and its history shows an integration moved it out of Done (restore.ts).
   * Off when absent.
   */
  restore?: RestoreRule | undefined;
}

/** An existing Impact line a patch rewords: what it said, and what it would say. */
export interface ImpactChange {
  before: string;
  after: string;
}

export interface SignOffRequest {
  identifier: string;
  title: string;
  /** Unticked items the patch removes or rewords. */
  dropped: string[];
  /** Items the patch puts in, in order, so a rewording can be shown as one. */
  added: string[];
  /** The Impact line, when the patch rewords one that was already there. */
  impact?: ImpactChange | undefined;
  /** Why the agent wants it. */
  reason: string;
  /** What stops being checked if the person approves, in the agent's words. */
  risk: string;
  /** The description as it stands, for a judge to weigh the reason against. */
  description: string;
  /** set_state's sign_off: the token of a question asked earlier, on the retry. */
  token?: string | undefined;
}

/**
 * unavailable: the client cannot ask. unanswered: it asked and got no answer.
 * pending: the agent has to ask first; instructions say how.
 */
export type SignOffOutcome = 'approved' | 'declined' | 'unanswered' | 'unavailable' | 'pending';

export interface SignOffAnswer {
  outcome: SignOffOutcome;
  /** What the person wrote, or the judge's reason. */
  note?: string | undefined;
  /** For anything but approved: what the client sent back, as field names and types. */
  returned?: string | undefined;
  /** For pending: what the agent must do before retrying. */
  instructions?: string | undefined;
  /** Who approved: the person at the client, or a model standing in for them. */
  signer?: 'person' | 'judge' | undefined;
  /** For a judge: the model that decided. */
  model?: string | undefined;
}

/**
 * The change to an Impact line that was already there, or undefined: a first Impact, or one that
 * differs only in whitespace or its robot prefix, is no change anyone needs to approve.
 */
function impactChange(before: string, after: string): ImpactChange | undefined {
  const was = impactTexts(before).join(' / ');
  const now = impactTexts(after).join(' / ');
  return was && was !== now ? { before: was, after: now } : undefined;
}

/**
 * A short content hash of a description, as Linear stored it, leaving out
 * generated blocks (withoutGeneratedBlocks). get_issue returns it, every
 * description write returns the new one, and a write passes the one it was
 * built from as base.
 */
export function descriptionSha(text: string) {
  return createHash('sha256').update(withoutGeneratedBlocks(text)).digest('hex').substring(0, 12);
}

/** The hash markers stored before descriptionSha left generated blocks out. */
function wholeDescriptionSha(text: string) {
  return createHash('sha256').update(text).digest('hex').substring(0, 12);
}

/** How many descriptions a server remembers by hash, to diff a stale base against. */
const REMEMBERED_DESCRIPTIONS = 500;

/** ask_to's lookup. Deactivated accounts come back too, so an active one is never mistaken for none. */
const ASK_USERS_QUERY = `query StrictAskUsers($filter: UserFilter!) {
  users(first: 10, includeDisabled: true, filter: $filter) { nodes { name displayName email active } }
}`;

export class StrictLinear {
  private readonly gql: Gql;
  private readonly claims: ClaimStore;
  private readonly overlapChecks: OverlapCheckStore;
  private readonly now: () => Date;
  private readonly mainBranch: string;
  private readonly productionEnv: string;
  private readonly handsOff: string[];
  private readonly signOff:
    ((request: SignOffRequest) => Promise<SignOffOutcome | SignOffAnswer>) | undefined;
  private viewerCache: Viewer | null = null;
  /** Descriptions this server has returned or written, by hash, so a stale base can be shown as a diff. */
  private readonly seen = new Map<string, string>();
  /** Teams, cycles, projects, initiatives and the notification inbox. */
  readonly workspace: StrictWorkspace;
  private readonly principal: { gql: Gql; userId: string } | undefined;
  private readonly principalWorkspace: StrictWorkspace | undefined;
  private principalViewerCache: Viewer | null = null;
  /**
   * Every principal notification get_principal_notifications has returned in
   * this process, by id. mark_principal_notifications_read writes only these:
   * the principal token can write anything its human can, and this list is
   * what narrows it to marking read what an agent was actually shown.
   */
  private readonly principalShown = new Map<
    string,
    { actorKind: string; createdAt: string; read: boolean }
  >();
  private readonly teamRouting: TeamRouting | undefined;
  private readonly teams: TeamScope | undefined;
  private readonly attachDirs: AttachDirs | undefined;
  private readonly putFile: PutFile;
  private readonly checks: ChecksRules | undefined;
  private readonly releaseNotePair: ReleaseNoteLabels | null;
  private readonly releaseNoteGate: ReleaseNoteGate;
  private readonly restore: RestoreRule | undefined;
  /** Each team's release-note label ids, read at most once every ten minutes. */
  private readonly releaseNoteCache = new Map<
    string,
    { at: number; value: Promise<ResolvedReleaseNoteLabels | null> }
  >();

  constructor(options: StrictLinearOptions) {
    this.gql = options.gql;
    this.claims = options.claims;
    this.overlapChecks = options.overlapChecks ?? memoryOverlapCheckStore();
    this.now = options.now ?? (() => new Date());
    this.mainBranch = options.mainBranch ?? 'main';
    this.productionEnv = options.productionEnv ?? 'production';
    this.handsOff = (options.handsOffLabels ?? ['no-agents']).map((label) => label.toLowerCase());
    this.signOff = options.signOff;
    this.workspace = new StrictWorkspace(this.gql, this.now);
    this.principal = options.principal;
    this.teamRouting = options.teamRouting;
    this.teams = options.teams?.map((key) => key.trim().toUpperCase());
    this.attachDirs = options.attachDirs;
    this.putFile = options.putFile ?? putFileWithFetch;
    this.checks = options.checks;
    this.releaseNoteGate = options.releaseNoteGate ?? 'warn';
    this.restore = options.restore;
    this.releaseNotePair =
      options.releaseNoteLabels === undefined
        ? { yes: 'release-note', none: 'release-note-none', selfhost: 'release-note-selfhost' }
        : options.releaseNoteLabels;
    this.principalWorkspace = options.principal
      ? new StrictWorkspace(options.principal.gql, this.now)
      : undefined;
  }

  private today() {
    return this.now().toISOString().slice(0, 10);
  }

  /** The team's release-note labels, or null where the workspace has not created both. */
  private releaseNoteLabels(teamId: string): Promise<ResolvedReleaseNoteLabels | null> {
    const pair = this.releaseNotePair;
    if (!pair) return Promise.resolve(null);
    const cached = this.releaseNoteCache.get(teamId);
    const at = this.now().getTime();
    if (cached && at - cached.at < 10 * 60_000) return cached.value;
    const value = resolveReleaseNoteLabels(this.gql, teamId, pair);
    // A failed read is not cached, so the next call tries again.
    value.catch(() => this.releaseNoteCache.delete(teamId));
    this.releaseNoteCache.set(teamId, { at, value });
    return value;
  }

  async viewer(): Promise<Viewer> {
    if (!this.viewerCache) {
      const data = await this.gql<{ viewer: Viewer }>(VIEWER_QUERY);
      this.viewerCache = data.viewer;
    }
    return this.viewerCache;
  }

  /**
   * The principal's own inbox, on their own token — a different person's
   * notifications from this identity's own `notifications`. Before
   * returning anything, checks that the token resolves to the id pennon
   * wired alongside it. A stale or mismatched LINEAR_PRINCIPAL_TOKEN fails
   * loudly here rather than silently serving whoever it happens to belong
   * to.
   */
  async principalNotifications(args: Parameters<StrictWorkspace['notifications']>[0]) {
    const inbox = await this.principalInbox();
    const result = await inbox.notifications(args);
    for (const n of result.notifications)
      this.principalShown.set(n.id, {
        actorKind: n.actor_kind,
        createdAt: n.created_at,
        read: n.read,
      });
    return result;
  }

  /**
   * Marks the principal's notifications read: the ids given, or with
   * only_agent_actors every unread one an agent or integration caused,
   * optionally only those created before a date. Either way only
   * notifications get_principal_notifications returned in this process.
   */
  async markPrincipalNotificationsRead(args: {
    ids?: string[] | undefined;
    only_agent_actors?: boolean | undefined;
    before?: string | undefined;
  }) {
    const bulk = args.only_agent_actors === true;
    if (bulk === (args.ids !== undefined))
      throw new Error(
        'Pass either ids (from get_principal_notifications) or only_agent_actors: true, not both and not neither.',
      );
    if (args.before !== undefined && (!bulk || Number.isNaN(Date.parse(args.before))))
      throw new Error(
        'before goes with only_agent_actors, as an ISO date or timestamp, e.g. 2026-10-02',
      );
    const inbox = await this.principalInbox();
    const unknown: string[] = [];
    let ids: string[];
    if (bulk) {
      const cutoff = args.before === undefined ? Infinity : Date.parse(args.before);
      ids = [...this.principalShown]
        .filter(([, n]) => n.actorKind === 'agent' && !n.read && Date.parse(n.createdAt) < cutoff)
        .map(([id]) => id);
      if (ids.length === 0)
        return {
          results: [],
          note: 'No unread notification from an agent among those get_principal_notifications has returned in this server. Read the inbox with it first; only what it returned can be marked.',
        };
    } else {
      ids = (args.ids ?? []).filter((id) => {
        if (this.principalShown.has(id)) return true;
        unknown.push(id);
        return false;
      });
    }
    const marked =
      ids.length > 0 ? await inbox.markNotificationsRead(ids) : { results: [], read_at: null };
    const readOnly = marked.results.find(
      (r) => 'error' in r && /scope|forbidden|permission/i.test(r.error),
    );
    if (readOnly)
      throw new Error(
        'LINEAR_PRINCIPAL_TOKEN is read-only, so nothing was marked: pennon mints the inbox token without write access unless the principal opts in (inbox_write in principals.json). Stop here and tell your user; another credential is not the fix.',
      );
    for (const r of marked.results) {
      const shown = this.principalShown.get(r.id);
      if (shown && r.read) shown.read = true;
    }
    return {
      results: [
        ...marked.results,
        ...unknown.map((id) => ({
          id,
          read: false,
          error:
            'not returned by get_principal_notifications in this server, so not marked: only notifications an agent was shown can be marked read',
        })),
      ],
      read_at: marked.read_at,
    };
  }

  /** The principal's inbox, once its token is checked against the id pennon wired with it. */
  private async principalInbox(): Promise<StrictWorkspace> {
    if (!this.principal || !this.principalWorkspace) {
      throw new Error(
        'LINEAR_PRINCIPAL_TOKEN is not configured for this identity — nothing to read. Set it (and LINEAR_PRINCIPAL_ID) via pennon onboard, or in principals.json for the human this identity acts for.',
      );
    }
    if (!this.principalViewerCache) {
      const data = await this.principal.gql<{ viewer: Viewer }>(VIEWER_QUERY);
      if (data.viewer.id !== this.principal.userId) {
        throw new Error(
          `LINEAR_PRINCIPAL_TOKEN resolves to user ${data.viewer.id}, not LINEAR_PRINCIPAL_ID (${this.principal.userId}) — refusing to serve notifications under a mismatched identity. Check principals.json and re-run pennon onboard.`,
        );
      }
      this.principalViewerCache = data.viewer;
    }
    return this.principalWorkspace;
  }

  private async core(id: string): Promise<IssueCore> {
    const data = await this.gql<{ issue: IssueCore | null }>(ISSUE_QUERY, { id });
    if (!data.issue)
      throw new Error(
        `Issue ${id} not found. Search for it with list_issues (query: words from its title).`,
      );
    // Every read and write of one ticket comes through here, so this is where the team scope holds.
    checkTeamScope(this.teams, data.issue.team?.key, `Issue ${id}`);
    return data.issue;
  }

  /** The issue, if agents may write to it: a ticket carrying a hands-off label is people-only. */
  private async writable(id: string): Promise<IssueCore> {
    const issue = await this.core(id);
    if (issue.trashed || issue.archivedAt) {
      throw new Error(
        `Nothing was written: ${issue.identifier} is ${issue.trashed ? 'in the trash' : 'archived'}. Reading it is fine; a person restores it in Linear before anyone works on it again.`,
      );
    }
    const fence = issue.labels.nodes.find((label) =>
      this.handsOff.includes(label.name.toLowerCase()),
    );
    if (fence) {
      throw new Error(
        `Nothing was written: ${issue.identifier} carries the "${fence.name}" label, which keeps agents from changing it. Reading it is fine. If it needs work, say so to a person; only a person can remove the label.`,
      );
    }
    return issue;
  }

  /** Records a description under its hash and returns the hash. */
  private remember(text: string) {
    const sha = descriptionSha(text);
    this.seen.delete(sha);
    this.seen.set(sha, text);
    const oldest = this.seen.keys().next().value;
    if (this.seen.size > REMEMBERED_DESCRIPTIONS && oldest !== undefined) this.seen.delete(oldest);
    return sha;
  }

  /**
   * Refuses a write built from a description other than the one the ticket
   * has now. Linear has no conditional update, so this is how a patch shows
   * it was written against the current text rather than an older read.
   */
  private checkBase(issue: IssueCore, base: string | undefined) {
    if (base === undefined) return;
    const current = issue.description ?? '';
    if (descriptionSha(current) === base) return;
    const read = this.seen.get(base);
    const what =
      read === undefined ? '' : ` What changed since then:\n${lineDiff(read, current)}\n`;
    throw new Error(
      `Nothing was written: ${issue.identifier}'s description is no longer the one your base (${base}) came from.${what}\nRead the ticket again with get_issue, check the patch still holds against what it says now, and repeat the call with its description_sha as base.`,
    );
  }

  private connection<N>(query: string, id: string, field: string) {
    return (after: string | null) =>
      this.gql<{ issue: Partial<Record<string, Connection<N>>> | null }>(query, { id, after }).then(
        (data) => {
          const connection = data.issue?.[field];
          if (!connection)
            throw new Error(`Linear returned no ${field} connection for issue ${id}`);
          return connection;
        },
      );
  }

  /** paginate(), but a failed first page becomes an Omission instead of an error. */
  // N is asserted from the query's selection set, the same trust Gql<T> takes; nothing here can check it.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  private async soft<N>(
    field: string,
    query: string,
    id: string,
    maxPages?: number,
    stoppedBecause?: string,
  ): Promise<{ nodes: N[]; omitted: Omission[] }> {
    try {
      return await paginate<N>(
        field,
        this.connection<N>(query, id, field),
        PAGE_SIZE,
        maxPages,
        stoppedBecause,
      );
    } catch (error) {
      return {
        nodes: [] as N[],
        omitted: [
          { field, reason: `not fetched: ${errorMessage(error)}`, fetched: 0 },
        ] as Omission[],
      };
    }
  }

  /**
   * The whole ticket: full description, every comment oldest-first, every
   * description edit with who made it, relations, children and attachments,
   * plus the caller's claim status. `omitted` lists anything not returned.
   */
  async getIssue(id: string) {
    const issue = await this.core(id);
    const viewer = await this.viewer();

    // Comments are the point of this read, so a failed first page fails the
    // call rather than degrading to a description-only answer.
    const [comments, history, relations, inverse, children, attachments, subscribers] =
      await Promise.all([
        paginate<CommentNode>(
          'comments',
          this.connection<CommentNode>(COMMENTS_QUERY, issue.id, 'comments'),
        ),
        // Linear returns history newest first and logs every field change there, so a busy ticket's
        // history runs to many pages. The latest description edit is near the top; the whole record
        // of description versions is description_history's job.
        this.soft<HistoryNode>(
          'history',
          HISTORY_QUERY,
          issue.id,
          HISTORY_PAGES,
          `only the latest ${String(HISTORY_PAGES * PAGE_SIZE)} history entries were read; description_edits lists the edits among them, and description_history has every version`,
        ),
        this.soft<RelationNode>('relations', RELATIONS_QUERY, issue.id),
        this.soft<InverseRelationNode>('inverseRelations', INVERSE_RELATIONS_QUERY, issue.id),
        this.soft<ChildNode>('children', CHILDREN_QUERY, issue.id),
        this.soft<AttachmentNode>('attachments', ATTACHMENTS_QUERY, issue.id),
        this.soft<{ id: string; name: string; displayName?: string; app?: boolean | null }>(
          'subscribers',
          SUBSCRIBERS_QUERY,
          issue.id,
        ),
      ]);

    const omitted: Omission[] = [
      ...comments.omitted,
      ...history.omitted,
      ...relations.omitted,
      ...inverse.omitted,
      ...children.omitted,
      ...attachments.omitted,
      ...subscribers.omitted,
      ...cappedFields(issue),
    ];

    const sortedComments = [...comments.nodes].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );

    const parentPlan = await this.parentPlan(issue, omitted);

    const claim = this.claims.get(issue.id, viewer.id);
    const description = issue.description ?? '';
    const drift = this.drift(findMarker(issue), description, sortedComments, history.nodes);
    const prs = pullRequests(attachments.nodes);
    let releaseNote: ResolvedReleaseNoteLabels | null = null;
    if (issue.team) {
      try {
        releaseNote = await this.releaseNoteLabels(issue.team.id);
      } catch (error) {
        omitted.push({ field: 'release_note_labels', reason: errorMessage(error) });
      }
    }

    return {
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
        gitBranchName: issue.branchName ?? null,
        state: issue.state,
        team: issue.team,
        priority: issue.priority,
        assignee: personOut(issue.assignee),
        delegate: personOut(issue.delegate),
        creator: personOut(issue.creator),
        parent: issue.parent,
        ...(parentPlan ? { parent_plan: parentPlan } : {}),
        project: issue.project,
        labels: issue.labels.nodes.map((label) => label.name),
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        archivedAt: issue.archivedAt,
        description,
        description_sha: this.remember(description),
        open_questions: listQuestions(description)
          .filter((row) => row.open)
          .map((row) => row.line),
      },
      comments: sortedComments.map(commentOut),
      comment_order: 'oldest first, by createdAt',
      description_edits: descriptionEdits(history.nodes),
      relations: relationsOut(relations.nodes, inverse.nodes),
      subscribers: subscribers.nodes.map((person) => nameOf(person)),
      children: children.nodes,
      pull_requests: prs,
      releases: releasesOut(issue.releases?.nodes ?? []),
      attachments: otherAttachments(attachments.nodes, prs),
      claim: claim ? this.claimStatus(claim, description) : null,
      findings: [
        ...lintForState(
          description,
          issue.state?.type ?? null,
          checksApply(this.checks, issue.team?.key) !== undefined,
        ),
        ...shippedStateFindings(issue.state, prs, this.mainBranch, {
          labels: issue.labels.nodes.map((label) => label.name),
          releases: issue.releases?.nodes ?? [],
          text: [description, ...sortedComments.map((comment) => comment.body)],
          productionEnv: this.productionEnv,
        }),
        ...releaseNoteFindings(
          issue.state,
          issue.labels.nodes.map((label) => label.name),
          releaseNote,
          releaseNoteBody(description),
        ),
      ],
      drift,
      omitted,
    };
  }

  /**
   * The plan a sub-ticket sits under: the parent's Fix and Done when, whole, so a
   * reader sees the design already agreed before designing its own. A section the
   * parent lacks is null. No parent gives undefined; a parent that could not be
   * read is reported in `omitted` instead.
   */
  private async parentPlan(issue: IssueCore, omitted: Omission[]) {
    if (!issue.parent) return undefined;
    try {
      const parent = await this.core(issue.parent.id);
      const text = parent.description ?? '';
      return {
        identifier: parent.identifier,
        title: parent.title,
        state: parent.state?.name ?? null,
        fix: readSection(text, 'Fix'),
        done_when: readSection(text, 'Done when'),
      };
    } catch (error) {
      omitted.push({
        field: 'parent_plan',
        reason: `not fetched: ${errorMessage(error)}`,
        fetched: 0,
      });
      return undefined;
    }
  }

  /**
   * Where the description may lag the thread. With a reconciled marker, every
   * comment after the marked one is unreconciled. Without one, the fallback
   * is every comment posted after the last description edit, and the absence
   * of a marker is itself reported.
   */
  private drift(
    found: FoundMarker | null,
    description: string,
    comments: {
      id: string;
      createdAt: string;
      editedAt: string | null;
      body: string;
      url: string;
    }[],
    history: { createdAt: string; updatedDescription: boolean | null }[],
  ) {
    const marker = found?.marker ?? null;
    // The attachment records the hash of the description this server last wrote; another hash
    // means the description was changed elsewhere since, which may have undone a fold.
    const changedElsewhere =
      found?.in === 'attachment' &&
      marker?.sha !== undefined &&
      marker.sha !== descriptionSha(description) &&
      marker.sha !== wholeDescriptionSha(description);
    const lastEdit =
      history
        .filter((entry) => entry.updatedDescription)
        .map((entry) => entry.createdAt)
        .sort()
        .pop() ?? null;

    let pending: typeof comments;
    let basis: string;
    if (marker) {
      const index = comments.findIndex((comment) => comment.id === marker.through);
      if (index === -1) {
        pending = comments.filter((comment) => comment.createdAt > marker.at);
        basis = `reconciled marker names comment ${marker.through}, which is not on this issue; counting comments after ${marker.at}`;
      } else {
        pending = comments.slice(index + 1);
        basis = `comments after the reconciled marker (${marker.by}, ${marker.at})`;
      }
    } else {
      pending = lastEdit ? comments.filter((comment) => comment.createdAt > lastEdit) : comments;
      basis = lastEdit
        ? 'no reconciled marker; comments after the last description edit'
        : 'no reconciled marker and no description edit on record; every comment';
    }

    // A comment the description already accounts for can be edited afterwards; Linear keeps no
    // version of the old text, so the fold may no longer match what the comment says.
    const covered = comments.filter((comment) => !pending.includes(comment));
    const edited = marker
      ? editedSince(covered, marker.checked)
      : lastEdit
        ? editedSince(covered, lastEdit)
        : [];
    const editedAfter = edited.map((comment) => ({
      id: comment.id,
      createdAt: comment.createdAt,
      editedAt: comment.editedAt ?? null,
      kind: commentKind(comment.body),
      url: comment.url,
    }));

    const selfApplied = pending.filter((comment) => isSelfApplied(comment.body));
    const unreconciled = pending
      .filter((comment) => !isSelfApplied(comment.body))
      .map((comment) => ({
        id: comment.id,
        createdAt: comment.createdAt,
        kind: commentKind(comment.body),
        url: comment.url,
      }));
    const needsReconcile = unreconciled.length > 0 || editedAfter.length > 0;
    return {
      reconciled_through: marker
        ? {
            through: marker.through,
            at: marker.at,
            by: marker.by,
            ...(marker.checked ? { checked: marker.checked } : {}),
            stored_in: found?.in,
          }
        : null,
      last_description_edit_at: lastEdit,
      ...(changedElsewhere
        ? {
            description_changed_elsewhere:
              'The description was edited outside linear-strict after it was last reconciled. Check that what the covered comments established is still in it.',
          }
        : {}),
      basis,
      unreconciled_comments: unreconciled,
      ...(editedAfter.length > 0 ? { edited_after_reconcile: editedAfter } : {}),
      ...(marker && !marker.checked && covered.some((comment) => comment.editedAt)
        ? {
            edits_unchecked:
              'The marker predates edit tracking, so edits to comments it covers cannot be dated against it. The next reconcile records the time.',
          }
        : {}),
      ...(selfApplied.length > 0 ? { self_applied_after_marker: selfApplied.length } : {}),
      needs_reconcile: needsReconcile,
      ...(needsReconcile
        ? {
            next_step: `Read the ${[unreconciled.length > 0 ? 'unreconciled comments' : '', editedAfter.length > 0 ? 'comments edited after the description accounted for them' : ''].filter(Boolean).join(' and ')}. Fold what they establish into the description with set_state, passing reconciled_through (the newest comment id, even if the marker already names it) and accounts_for, which says for each comment whether it was folded or changes nothing and why.`,
          }
        : {}),
    };
  }

  private claimStatus(claim: ClaimRecord, currentDescription: string) {
    const changed =
      withoutGeneratedBlocks(claim.description) !== withoutGeneratedBlocks(currentDescription);
    return {
      claimed_at: claim.claimedAt,
      edited_since_claim: changed,
      ...(changed ? { diff_since_claim: lineDiff(claim.description, currentDescription) } : {}),
    };
  }

  /**
   * Every saved version of the description, each with its whole text (the history tool shows later
   * versions as diffs, but the text is rebuilt here from each snapshot). versions is null when Linear
   * keeps no document history for the ticket.
   */
  private async descriptionVersions(id: string) {
    const data = await this.gql<{
      issue: {
        id: string;
        identifier: string;
        description: string | null;
        documentContent: { id: string } | null;
      } | null;
    }>(DESCRIPTION_DOC_QUERY, { id });
    if (!data.issue)
      throw new Error(
        `Issue ${id} not found. Search for it with list_issues (query: words from its title).`,
      );
    const { issue } = data;
    const description = issue.description ?? '';
    if (!issue.documentContent)
      return { issue, description, versions: null, unrendered: new Set<string>(), success: true };

    const history = await this.gql<{
      documentContentHistory: {
        success: boolean;
        history: { contentDataSnapshotAt: string; actorIds: string[]; contentData: PmNode }[];
      };
    }>(CONTENT_HISTORY_QUERY, { id: issue.documentContent.id });
    const snapshots = [...history.documentContentHistory.history].sort((a, b) =>
      a.contentDataSnapshotAt.localeCompare(b.contentDataSnapshotAt),
    );

    const actorIds = [...new Set(snapshots.flatMap((snapshot) => snapshot.actorIds))];
    const names = new Map<string, string>();
    if (actorIds.length > 0) {
      const users = await this.gql<{
        users: { nodes: { id: string; name: string; displayName: string; app?: boolean | null }[] };
      }>(USERS_BY_ID_QUERY, { ids: actorIds });
      for (const user of users.users.nodes) names.set(user.id, nameOf(user));
    }

    // A snapshot whose text matches the one before it changed only formatting or attribution; it is not a version.
    const unrendered = new Set<string>();
    const versions: { version: number; at: string; by: string[]; text: string }[] = [];
    for (const snapshot of snapshots) {
      const rendered = renderMarkdown(snapshot.contentData);
      for (const type of rendered.unknown) unrendered.add(type);
      if (rendered.markdown === versions.at(-1)?.text) continue;
      versions.push({
        version: versions.length + 1,
        at: snapshot.contentDataSnapshotAt,
        by: snapshot.actorIds.map((actor) => names.get(actor) ?? actor),
        text: rendered.markdown,
      });
    }
    return {
      issue,
      description,
      versions,
      unrendered,
      success: history.documentContentHistory.success,
    };
  }

  /**
   * The whole text of every saved version of the description, for a rule that must see every id a
   * ticket ever had. A history Linear says it could not read fully, or no history at all, refuses rather
   * than reads as empty.
   */
  private async versionTexts(id: string): Promise<string[]> {
    const { versions, success } = await this.descriptionVersions(id);
    if (versions === null || versions.length === 0)
      throw new Error(
        `Nothing was written: Linear returned no document history for this ticket, so whether a check id was used and retired before can't be read, and adding one could reissue a retired id. Edits to checks already there still land.`,
      );
    if (!success)
      throw new Error(
        `Nothing was written: Linear did not return the description's whole history, which is read to tell whether a check id was used before. Retry.`,
      );
    return versions.map((version) => version.text);
  }

  /**
   * The description's past versions, from the snapshots Linear saves as it is
   * edited: who made each one and what it changed. With blame, each line of the
   * current description names the version that introduced it.
   */
  async descriptionHistory(id: string, options: { blame?: boolean | undefined } = {}) {
    const { issue, description, versions, unrendered } = await this.descriptionVersions(id);
    if (versions === null) {
      return {
        issue: issue.identifier,
        versions: [],
        current: { in_a_version: false },
        omitted: [
          { field: 'versions', reason: 'Linear keeps no document history for this ticket' },
        ],
      };
    }

    const latest = versions.at(-1);
    const inAVersion = latest?.text === description;
    const result = {
      issue: issue.identifier,
      versions: versions.map((version, index) => {
        const previous = versions[index - 1];
        return previous
          ? {
              version: version.version,
              at: version.at,
              by: version.by,
              diff: lineDiff(previous.text, version.text),
            }
          : { version: version.version, at: version.at, by: version.by, text: version.text };
      }),
      current: inAVersion
        ? { in_a_version: true, version: latest.version }
        : {
            in_a_version: false,
            diff_from_latest_version: lineDiff(latest?.text ?? '', description),
          },
      ...(unrendered.size > 0 ? { unrendered: [...unrendered].sort() } : {}),
      note: 'Versions are the snapshots Linear saves of the description. Edits made close together can share one version, and the newest edit may not be in a version yet (current says). The text of version 1 is whole; each later version is a diff against the one before it.',
    };
    if (!options.blame) return result;

    // Walk the versions forward, carrying each line's origin through lines kept unchanged.
    let origins: (number | null)[] = [];
    let previousText: string | null = null;
    for (const version of [...versions, { version: null, text: description }]) {
      if (previousText === null) {
        origins = version.text.split('\n').map(() => version.version);
      } else {
        const next: (number | null)[] = [];
        let from = 0;
        for (const op of diffOps(previousText, version.text)) {
          if (op.tag === ' ') next.push(origins[from++] ?? null);
          else if (op.tag === '-') from++;
          else next.push(version.version);
        }
        origins = next;
      }
      previousText = version.text;
    }
    const byVersion = new Map(versions.map((version) => [version.version, version]));
    return {
      ...result,
      blame: description.split('\n').map((line, index) => {
        const origin = origins[index] ?? null;
        const version = origin === null ? undefined : byVersion.get(origin);
        return version
          ? { line, version: version.version, at: version.at, by: version.by }
          : { line, version: null };
      }),
    };
  }

  /**
   * Every matching ticket, walked to the last page here, so an agent never
   * holds a cursor it can stop following. Titles and state only, as rows
   * under `columns`: no description excerpts, because a cut body reads as a
   * whole one and triage goes through get_issue. A failed page, or more
   * matches than LIST_ISSUES_CAP, is refused outright rather than answered
   * with part of the set.
   */
  async listIssues(args: ListIssuesArgs) {
    if (args.cycle !== undefined && !args.team)
      throw new Error('cycle needs team: each team numbers its own cycles');
    if (args.team) checkTeamScope(this.teams, args.team, `Team ${args.team}`);

    const filter = listFilter(args, this.teams);

    const fetchPage = async (after: string | null): Promise<Connection<ListNode>> => {
      if (args.query) {
        const data = await this.gql<{ searchIssues: Connection<ListNode> }>(SEARCH_ISSUES_QUERY, {
          term: args.query,
          first: PAGE_SIZE,
          after,
          filter,
        });
        return data.searchIssues;
      }
      const data = await this.gql<{ issues: Connection<ListNode> }>(LIST_ISSUES_QUERY, {
        first: PAGE_SIZE,
        after,
        filter,
      });
      return data.issues;
    };

    const nodes: ListNode[] = [];
    let after: string | null = null;
    for (let page = 1; ; page++) {
      let connection: Connection<ListNode>;
      try {
        connection = await fetchPage(after);
      } catch (error) {
        throw new Error(
          `Linear failed on page ${String(page)} after ${String(nodes.length)} tickets (${errorMessage(error)}). Nothing is returned, so part of the set can't pass for all of it; call list_issues again.`,
          { cause: error },
        );
      }
      nodes.push(...connection.nodes);
      if (nodes.length > LIST_ISSUES_CAP) {
        throw new Error(
          `More than ${String(LIST_ISSUES_CAP)} tickets match, which is more than one answer can hold whole. Narrow the set with open: true, state, cycle, project, assignee_is_me or delegate_is_me, and list each part.`,
        );
      }
      if (!connection.pageInfo.hasNextPage) break;
      after = connection.pageInfo.endCursor;
    }

    return listResult(nodes, args.query);
  }

  private async updateIssue(id: string, input: Record<string, unknown>) {
    const data = await this.gql<{
      issueUpdate: {
        success: boolean;
        issue: { id: string; identifier: string; updatedAt: string; description: string | null };
      };
    }>(ISSUE_UPDATE, { id, input });
    if (!data.issueUpdate.success)
      throw new Error(`Linear reported issueUpdate as unsuccessful for ${id}`);
    return data.issueUpdate.issue;
  }

  /**
   * Takes the ticket for the caller and records what the description said at
   * that moment. An agent (app) identity becomes the delegate, whoever is
   * assignee: Linear's delegation model keeps a person accountable as
   * assignee and the agent as the one doing the work. A person's key, which
   * can't be a delegate, becomes the assignee. Claiming again refreshes the record, which
   * is how a claimant acknowledges a changed description. Never takes a
   * ticket another agent holds, and takes a person's assignment only with
   * `take_over`.
   */
  async claim(id: string, args: ClaimArgs = {}) {
    const issue = await this.writable(id);
    const viewer = await this.viewer();

    if (issue.delegate && issue.delegate.id !== viewer.id) {
      throw new Error(
        `${issue.identifier} is delegated to ${nameOf(issue.delegate)}. Ask them to release it before claiming.`,
      );
    }

    const otherOwner = issue.assignee && issue.assignee.id !== viewer.id ? issue.assignee : null;
    if (otherOwner?.app) {
      throw new Error(
        `${issue.identifier} is assigned to ${nameOf(otherOwner)}, another agent. Ask it to release the ticket before claiming.`,
      );
    }
    const as = args.as ?? (viewer.app ? 'delegate' : 'assignee');
    if (as === 'delegate' && !viewer.app) {
      throw new Error(
        `${issue.identifier} is assigned to ${otherOwner ? nameOf(otherOwner) : 'nobody'}, and only an agent (app) identity can be a delegate; this server is authenticated as ${viewer.name}, a user. If ${otherOwner ? nameOf(otherOwner) : 'the owner'} handed it to you, pass as: "assignee" with take_over: true.`,
      );
    }
    if (as === 'assignee' && otherOwner && !args.take_over) {
      throw new Error(
        `${issue.identifier} is assigned to ${nameOf(otherOwner)}; claiming as assignee would take it from them. Pass take_over: true only if they handed it to you.`,
      );
    }

    const field = as === 'assignee' ? 'assigneeId' : 'delegateId';
    const alreadyHeld =
      as === 'assignee' ? issue.assignee?.id === viewer.id : issue.delegate?.id === viewer.id;
    const updated = alreadyHeld
      ? { updatedAt: issue.updatedAt, description: issue.description }
      : await this.updateIssue(issue.id, { [field]: viewer.id });

    const record: ClaimRecord = {
      issueId: issue.id,
      identifier: issue.identifier,
      claimedAt: this.now().toISOString(),
      claimedBy: { id: viewer.id, name: nameOf(viewer) },
      updatedAt: updated.updatedAt,
      description: updated.description ?? '',
    };
    const previous = this.claims.get(issue.id, viewer.id);
    this.claims.put(record);

    return {
      identifier: issue.identifier,
      claimed_as: as,
      by: record.claimedBy.name,
      claimed_at: record.claimedAt,
      ...(previous
        ? {
            reclaimed: true,
            description_changed_since_previous_claim: previous.description !== record.description,
          }
        : {}),
    };
  }

  /** Whether the description changed since the caller's claim, with the diff. */
  async checkClaim(id: string) {
    const issue = await this.core(id);
    const viewer = await this.viewer();
    const claim = this.claims.get(issue.id, viewer.id);
    if (!claim) {
      return {
        identifier: issue.identifier,
        claimed: false,
        reason: `No claim by ${viewer.name} is recorded on this machine.`,
      };
    }
    return {
      identifier: issue.identifier,
      claimed: true,
      ...this.claimStatus(claim, issue.description ?? ''),
    };
  }

  /**
   * Writes a new description and keeps the caller's claim snapshot honest:
   * the snapshot advances to the written text only when the description the
   * patch was applied to is the one the claimant last saw. Otherwise someone
   * else changed it in between, and the snapshot stays where it was so the
   * Done check still reports that change.
   *
   * Linear has no conditional update, so the description is read again just
   * before the write, and the write is refused if it moved since this call
   * read it. That narrows the window in which a patch would overwrite another
   * writer's change to the time between those two requests.
   */
  private async writeDescription(
    issue: IssueCore,
    next: string,
    marker?: StoredMarker,
    alsoSet: Record<string, unknown> = {},
  ) {
    const viewer = await this.viewer();
    // A marker line left in the description from before markers moved to an attachment goes with this write.
    next = stripMarker(next);
    const before = issue.description ?? '';
    const current = (await this.core(issue.id)).description ?? '';
    if (current !== before) {
      throw new Error(
        `Nothing was written: ${issue.identifier}'s description changed after this call read it, and writing now would overwrite that change. What changed:\n${lineDiff(before, current)}\n\nRead the ticket again, then repeat the call against what it says now.`,
      );
    }
    // A write that changes nothing still rebuilds Linear's rich-text document, dropping its text
    // attribution, so the same text is not sent again. The marker below may still move.
    // alsoSet rides in the same update (the release-note label that follows a Release note line).
    const extra = Object.keys(alsoSet).length > 0;
    const updated =
      next === before && !extra
        ? { updatedAt: issue.updatedAt, description: before }
        : await this.updateIssue(issue.id, {
            ...(next === before ? {} : { description: next }),
            ...alsoSet,
          });
    const written = updated.description ?? '';

    const claim = this.claims.get(issue.id, viewer.id);
    let unseenChange: string | null = null;
    if (claim) {
      if (withoutGeneratedBlocks(claim.description) === withoutGeneratedBlocks(before)) {
        this.claims.put({ ...claim, description: written, updatedAt: updated.updatedAt });
      } else {
        unseenChange = lineDiff(claim.description, before);
      }
    }

    // The marker's hash follows the description this server wrote, so a later
    // read can tell a description changed elsewhere from one written here.
    const keep = marker ?? findMarker(issue)?.marker;
    let markerWarning: string | null = null;
    if (keep) {
      try {
        const data = await this.gql<{ attachmentCreate: { success: boolean } }>(MARKER_UPSERT, {
          input: markerAttachmentInput(issue.id, keep, descriptionSha(written)),
        });
        if (!data.attachmentCreate.success)
          throw new Error('Linear reported attachmentCreate as unsuccessful');
        // A card left at an earlier version's URL would show the ticket two markers.
        for (const old of issue.markerAttachment?.nodes ?? []) {
          if (old.url !== MARKER_URL) await this.gql(MARKER_DELETE, { id: old.id });
        }
      } catch (error) {
        if (marker) {
          throw new Error(
            `The description was written, but the reconciled marker was not: ${errorMessage(error)}. The section patches landed. Repeat the call with reconciled_through and no patch to move the marker.`,
            { cause: error },
          );
        }
        markerWarning = `The description was written, but its reconciled marker could not be updated (${errorMessage(error)}), so the next read may report the description as changed elsewhere.`;
      }
    }
    return { written, unseenChange, markerWarning };
  }

  /**
   * Patch named sections of the description, and optionally move the
   * reconciled marker. Every description write on this server, here or in
   * comment(), goes through the same validated section patches.
   */
  async setState(id: string, patches: SectionPatch[] = [], options: SetStateOptions = {}) {
    const {
      reconciled_through: reconciledThrough,
      accounts_for: accountsFor = [],
      descope_reason: descopeReason,
      base,
      descope_risk: descopeRisk,
      sign_off: signOffToken,
    } = options;
    if (!Array.isArray(patches)) throw new Error('patch must be an array');
    if (patches.length === 0 && !reconciledThrough) {
      throw new Error(
        'Pass at least one section patch, or reconciled_through to confirm the description already reflects the thread',
      );
    }
    if (accountsFor.length > 0 && !reconciledThrough)
      throw new Error('accounts_for only applies with reconciled_through');
    const issue = await this.writable(id);
    this.checkBase(issue, base);
    const next = applySectionPatches(issue.description ?? '', patches, this.patchable(issue));
    await this.checkChecks(issue, issue.description ?? '', next);
    const labelSync = patches.some(
      (p) => p.section.trim().toLowerCase() === RELEASE_NOTE_SECTION.toLowerCase(),
    )
      ? await this.releaseNoteLabelSync(issue, next)
      : null;

    const reconciled = reconciledThrough
      ? await this.reconcile(issue, reconciledThrough, accountsFor, patches.length > 0)
      : null;

    const { dropped, impact, note, signer, model } = await this.checkDescope(
      issue,
      next,
      descopeReason,
      'set_state',
      descopeRisk,
      signOffToken,
    );

    const { written, unseenChange, markerWarning } = await this.writeDescription(
      issue,
      next,
      reconciled?.moved,
      labelSync?.input ?? {},
    );
    const descope =
      (dropped.length > 0 || impact) && descopeReason
        ? await this.postDescope(issue, dropped, impact, descopeReason, descopeRisk, {
            note,
            signer,
            model,
          })
        : null;
    return {
      identifier: issue.identifier,
      updated_sections: patchSummary(patches),
      description_sha: this.remember(written),
      ...(labelSync?.note ? { release_note: labelSync.note } : {}),
      ...(reconciled
        ? { reconciled_through: reconciled.marker, accounted: reconciled.accounting }
        : {}),
      ...(descope ? { descope } : {}),
      ...(markerWarning ? { marker_warning: markerWarning } : {}),
      ...uncitedWarning(issue.description ?? '', written),
      ...(unseenChange
        ? {
            warning:
              'The description had changed since your claim before this patch. The patch landed, but the Done check will refuse until you re-read the ticket and claim again.',
            diff_since_claim: unseenChange,
          }
        : {}),
    };
  }

  /**
   * Checks that reconciled_through names a comment at or after the current
   * marker, and that every comment it newly covers is accounted for. Returns
   * the marker to store; writes nothing.
   */
  private async reconcile(
    issue: IssueCore,
    reconciledThrough: string,
    accountsFor: Accounting[],
    hasPatch: boolean,
  ) {
    const comments = await paginate<MarkerNode>(
      'comments',
      this.connection<MarkerNode>(
        connectionQuery(
          'comments',
          'id createdAt editedAt body user { name displayName app } botActor { name } externalUser { name }',
        ),
        issue.id,
        'comments',
      ),
    );
    const [gap] = comments.omitted;
    if (gap)
      throw new Error(`Could not read every comment to check reconciled_through: ${gap.reason}`);
    const ordered = [...comments.nodes].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
    const index = ordered.findIndex((comment) => comment.id === reconciledThrough);
    const through = ordered[index];
    if (!through)
      throw new Error(
        `reconciled_through: ${reconciledThrough} is not a comment on ${issue.identifier}`,
      );

    const previous = findMarker(issue)?.marker ?? null;
    const start = previous ? firstUncovered(ordered, previous) : 0;
    if (start > index + 1 || start === -1) {
      throw new Error(
        `The description is already reconciled through a later comment (${previous?.through ?? 'unknown'}); reconciled_through cannot move back.`,
      );
    }
    // Comments the previous marker already covered, edited since it was written, need accounting again.
    const edited = previous ? editedSince(ordered.slice(0, start), previous.checked) : [];
    const accounting = checkAccounting(
      [...edited, ...ordered.slice(start, index + 1)],
      accountsFor,
      hasPatch,
    );

    const viewer = await this.viewer();
    const moved: StoredMarker = {
      through: through.id,
      at: through.createdAt,
      by: nameOf(viewer),
      checked: this.now().toISOString(),
    };
    const later = ordered.length - index - 1;
    const marker = later > 0 ? { ...moved, comments_still_after: later } : moved;
    return { moved, marker, accounting };
  }

  /** Records an approved descope as a comment, naming what changed, who signed off and why. */
  private async postDescope(
    issue: IssueCore,
    dropped: string[],
    impact: ImpactChange | undefined,
    reason: string,
    risk: string | undefined,
    {
      note,
      signer,
      model,
    }: { note?: string | undefined; signer?: string | undefined; model?: string | undefined },
  ) {
    const viewer = await this.viewer();
    const label = viewer.app ? nameOf(viewer) : `agent via ${nameOf(viewer)}`;
    const judged = signer === 'judge';
    const approval = judged
      ? `approved by a model judge (${model ?? 'unknown model'}) standing in for the person, who was not asked:`
      : `with sign-off from the person at the client:`;
    const body = [
      `🤖 ${label} · ${this.today()} · descope`,
      '',
      ...(dropped.length > 0
        ? [`Dropped from Done when, ${approval}`, ...dropped.map((item) => `- ${item}`), '']
        : []),
      ...(impact
        ? [
            `Impact line changed, ${approval}`,
            `- Was: ${impact.before}`,
            `- Now: ${impact.after}`,
            '',
          ]
        : []),
      `Reason: ${reason.trim()}`,
      ...(risk?.trim()
        ? [
            '',
            `${dropped.length > 0 ? (impact ? 'What stops being checked or promised' : 'What stops being checked') : 'What approving gives up'}: ${risk.trim()}`,
          ]
        : []),
      ...(note ? ['', `${judged ? 'The judge wrote' : 'They wrote'}: ${note}`] : []),
    ].join('\n');
    try {
      const comment = await this.postComment(issue.id, body);
      return {
        dropped,
        ...(impact ? { impact } : {}),
        reason: reason.trim(),
        signed_off: true,
        signed_off_by: judged ? `judge (${model ?? 'unknown model'})` : 'person',
        comment_url: comment.url,
      };
    } catch (error) {
      throw new Error(
        `The description was written ${[dropped.length > 0 ? `without ${dropped.join('; ')}` : null, impact ? `with the Impact line "${impact.after}" in place of "${impact.before}"` : null].filter(Boolean).join(' and ')}, but the descope comment recording the reason did not post: ${errorMessage(error)}. Post the reason with comment kind evidence.`,
        { cause: error },
      );
    }
  }

  /**
   * Dropping or rewording an unticked Done when item is removing a check,
   * which the agent that would otherwise fail it does not get to do alone:
   * it needs a reason and a yes from the person at the client. Rewording an
   * Impact line that was already there is the same kind of change to what the
   * ticket promises, and gets the same sign-off; writing the first one does
   * not. Returns the dropped items and the Impact change once approved;
   * throws otherwise, before anything is written.
   */
  private async checkDescope(
    issue: IssueCore,
    next: string,
    reason: string | undefined,
    via = 'set_state',
    risk?: string,
    token?: string,
  ) {
    const before = issue.description ?? '';
    const checks = checksApply(this.checks, issue.team?.key);
    const dropped = checks
      ? [...notMigrated(checks, before, next), ...droppedChecksById(checks, before, next)]
      : droppedChecks(before, next);
    const impact = impactChange(before, next);
    if (dropped.length === 0 && !impact) {
      checkNothingDropped(reason, token);
      return { dropped, impact, note: undefined, signer: undefined, model: undefined };
    }
    const { reason: why, risk: what } = checkDescopeArgs(dropped, via, reason, risk, impact);
    const raw = this.signOff
      ? await this.signOff({
          identifier: issue.identifier,
          title: issue.title,
          dropped,
          added: [
            ...addedChecks(before, next),
            ...(checks ? addedChecksById(checks, before, next) : []),
          ],
          ...(impact ? { impact } : {}),
          reason: why,
          risk: what,
          description: issue.description ?? '',
          token,
        })
      : 'unavailable';
    const answer: SignOffAnswer = typeof raw === 'string' ? { outcome: raw } : raw;
    if (answer.outcome !== 'approved') throw new Error(signOffRefusal(answer, dropped, impact));
    return {
      dropped,
      impact,
      note: answer.note,
      signer: answer.signer ?? 'person',
      model: answer.model,
    };
  }

  /**
   * The sections a write may patch: Checks only on a team that uses one, and Release note only through
   * set_state, which moves the release-note label with it.
   */
  private patchable(issue: IssueCore, releaseNote = true) {
    const sections = checksApply(this.checks, issue.team?.key)
      ? CHECKS_PATCHABLE_SECTIONS
      : PATCHABLE_SECTIONS;
    return releaseNote ? sections : sections.filter((name) => name !== RELEASE_NOTE_SECTION);
  }

  /**
   * The label change that keeps a ticket's release-note label in step with the Release note line
   * `next` holds: NONE moves it to the none label, and a line moves a none or unlabelled ticket to the
   * yes label (a self-host ticket keeps its own). Null input when the labels already agree, or the
   * workspace lacks them, which the note then says.
   */
  private async releaseNoteLabelSync(
    issue: IssueCore,
    next: string,
  ): Promise<{ input: Record<string, unknown>; note?: string } | null> {
    const state = releaseNoteSectionState(releaseNoteBody(next));
    if (state !== 'none' && state !== 'line') return null;
    const pair = issue.team ? await this.releaseNoteLabels(issue.team.id) : null;
    if (!pair)
      return {
        input: {},
        note: 'this workspace has no release-note labels, so only the line was written',
      };
    const carried = issue.labels.nodes.map((label) => label.name);
    const now = releaseNoteOf(carried, pair);
    const want: ReleaseNote =
      state === 'none' ? 'none' : now === 'yes' || now === 'selfhost' ? now : 'yes';
    if (now === want) return null;
    const ids: Record<ReleaseNote, string | null> = pair.ids;
    const add = ids[want];
    if (!add) return null;
    const { remove } = releaseNoteLabelChanges(want, pair);
    const removeIds = issue.labels.nodes
      .filter((label) => remove.some((name) => name.toLowerCase() === label.name.toLowerCase()))
      .map((label) => label.id);
    const label = want === 'none' ? pair.none : pair.yes;
    return {
      input: {
        addedLabelIds: [add],
        ...(removeIds.length > 0 ? { removedLabelIds: removeIds } : {}),
      },
      note: `labelled "${label}" to match the Release note line`,
    };
  }

  /**
   * Refuses a write whose ## Checks section the rulebook's grammar can't read, whose Impact
   * claims no check cites, or that issues an id the ticket had before. Earlier versions are read only
   * when the write adds an id.
   */
  private async checkChecks(issue: IssueCore, before: string, next: string) {
    const m = checksApply(this.checks, issue.team?.key);
    if (!m) return;
    const earlier = newIds(m, before, next).length > 0 ? await this.versionTexts(issue.id) : [];
    const problems = checksWriteProblems(m, before, next, earlier);
    if (problems.length === 1) throw new Error(problems[0]);
    if (problems.length > 1)
      throw new Error(
        `Nothing was written. ${String(problems.length)} things to fix before the retry:\n\n${problems
          .map((p, i) => `${String(i + 1)}. ${p}`)
          .join('\n\n')}`,
      );
  }

  private async postComment(issueId: string, body: string, parentId?: string) {
    const data = await this.gql<{
      commentCreate: { success: boolean; comment: { id: string; url: string; createdAt: string } };
    }>(COMMENT_CREATE, { input: { issueId, body, ...(parentId ? { parentId } : {}) } });
    if (!data.commentCreate.success)
      throw new Error('Linear reported commentCreate as unsuccessful');
    return data.commentCreate.comment;
  }

  /**
   * A typed comment. A correction must carry the description patch that
   * makes the description say the corrected thing; an answer must name the
   * Open questions row it closes. The comment is the log, the description
   * is the state, and neither lands without the other.
   */
  async comment(id: string, args: CommentArgs) {
    const patch = args.patch ?? [];
    checkCommentArgs(args, patch);
    const typed = commentBody(args.body, patch.length > 0 || args.edit !== undefined);
    if (typed === '') {
      throw new Error(
        'body holds only a comment header. The server writes the header from kind; send the content alone.',
      );
    }
    if (args.edit !== undefined) return this.editComment(id, args.edit, args.kind, typed);

    const issue = await this.writable(id);
    this.checkBase(issue, args.base);
    const viewer = await this.viewer();

    // Validate everything before the first write, so a refusal writes nothing.
    let description = issue.description ?? '';
    if (patch.length > 0) {
      description = applySectionPatches(description, patch, this.patchable(issue, false));
      await this.checkChecks(issue, issue.description ?? '', description);
      await this.checkDescope(issue, description, undefined, 'comment');
    }
    const questionId = questionFor(args, description);
    const closedBy =
      args.kind === 'closed_by' && args.closed_by
        ? await this.closingIssue(issue, args.closed_by)
        : null;
    const target =
      args.kind === 'ask' && args.ask_to ? await this.askTarget(args.ask_to, viewer) : null;
    const asked = target && 'handle' in target ? target.handle : null;
    const unreached = target && 'name' in target ? target.name : null;
    const { body, mentioned } = await this.withMentions(typed);
    const parent = args.parent ? await this.threadRoot(issue, args.parent) : null;

    const label = commentLabel(args, viewer);
    const date = this.today();
    const subject = questionId ?? closedBy?.identifier;
    const header = `🤖 ${label} · ${date} · ${args.kind}${subject ? ` ${subject}` : ''}`;
    const askLine = asked
      ? `\n\nAsking @${asked}`
      : unreached
        ? `\n\nAsking ${unreached} ${NOT_NOTIFIED}`
        : '';
    const patchNote =
      patch.length > 0 ? `\n\nDescription updated: ${patchSummary(patch).join(', ')}.` : '';
    const draft: CommentDraft = {
      issue,
      args: { ...args, body, ...(unreached ? { ask_to: `${unreached} (not notified)` } : {}) },
      patch,
      description,
      date,
      label,
      text: `${header}\n\n${body}${askLine}${patchNote}`,
      parentId: parent?.id,
    };

    const posted =
      args.kind === 'correction' || args.kind === 'evidence'
        ? await this.postLogged(draft)
        : closedBy && args.relation
          ? await this.postClosedBy(draft, closedBy, args.relation)
          : await this.postQuestionRow(draft, questionId);
    const notified = [...(asked ? [asked] : []), ...mentioned].map((handle) => `@${handle}`);
    return {
      ...posted,
      ...(parent ? { reply_to: parent.id } : {}),
      ...(notified.length > 0 ? { mentioned: [...new Set(notified)] } : {}),
      ...(unreached
        ? {
            ask_to_notified: false,
            ask_to_note: `"${unreached}" is no active workspace member, so the question was posted and the ticket says nobody was notified. Reach them another way, or ask a member.`,
          }
        : {}),
    };
  }

  /**
   * Replaces the text of a comment this identity posted through this server. The header it was
   * posted under stays, since its kind, date and question row are what the post did; the new text
   * gets the same header, mention and hook checks a new comment does. Linear dates the edit
   * (editedAt), and get_issue flags it when the description already accounted for the comment.
   */
  private async editComment(id: string, ref: string, kind: CommentArgs['kind'], typed: string) {
    const issue = await this.writable(id);
    const viewer = await this.viewer();
    const target = await this.findComment(issue, ref, 'edit');
    const by = target.user ? nameOf(target.user) : (target.botActor?.name ?? 'an integration');
    if (target.user?.id !== viewer.id) {
      throw new Error(
        `Nothing was written: comment ${target.id} on ${issue.identifier} was written by ${by}, not ${nameOf(viewer)}. Only its author edits a comment. Reply under it with parent, or post a correction.`,
      );
    }
    const original = commentKind(target.body);
    if (original === null) {
      throw new Error(
        `Nothing was written: comment ${target.id} on ${issue.identifier} has no 🤖 header, so ${nameOf(viewer)} typed it in Linear rather than an agent posting it here. Edit it in Linear, or reply under it with parent.`,
      );
    }
    if (original !== kind) {
      throw new Error(
        `Nothing was written: comment ${target.id} is a${/^[aeiou]/.test(original) ? 'n' : ''} ${original} comment, and an edit keeps its kind. Pass kind "${original}", or post a new ${kind} comment.`,
      );
    }
    const { body, mentioned } = await this.withMentions(typed);
    if (kind === 'ask' && firstContentLine(body) !== firstContentLine(target.body)) {
      throw new Error(
        `Nothing was written: the first line of an ask is its row under Open questions, which an edit leaves as it was: "${firstContentLine(target.body)}". Keep that line, or post a new ask for a different question.`,
      );
    }
    const text = editedCommentText(target.body, body);
    const result = {
      identifier: issue.identifier,
      kind,
      edited: target.id,
      comment_url: target.url,
      ...(mentioned.length > 0 ? { mentioned: mentioned.map((handle) => `@${handle}`) } : {}),
    };
    if (text === target.body.trim()) return { ...result, unchanged: true };
    const data = await this.gql<{
      commentUpdate: { success: boolean; comment: { id: string; url: string; editedAt: string } };
    }>(COMMENT_UPDATE, { id: target.id, input: { body: text } });
    if (!data.commentUpdate.success)
      throw new Error('Linear reported commentUpdate as unsuccessful');
    return {
      ...result,
      editedAt: data.commentUpdate.comment.editedAt,
      note: 'If the description already accounted for this comment, get_issue now lists it under drift.edited_after_reconcile until the next reconcile.',
    };
  }

  /** A comment on this ticket, by id, the 8-character prefix its URL shows, or that URL. */
  private async findComment(issue: IssueCore, ref: string, role: 'edit' | 'parent') {
    const wanted = ref
      .trim()
      .replace(/^.*#comment-/, '')
      .toLowerCase();
    const comments = await paginate<CommentNode>(
      'comments',
      this.connection<CommentNode>(COMMENTS_QUERY, issue.id, 'comments'),
    );
    const exact = comments.nodes.filter((comment) => comment.id.toLowerCase() === wanted);
    const matches =
      exact.length > 0 || wanted.length < 8
        ? exact
        : comments.nodes.filter((comment) => comment.id.toLowerCase().startsWith(wanted));
    const [found] = matches;
    if (found && matches.length === 1) return found;
    if (matches.length > 1) {
      throw new Error(
        `Nothing was written: ${role} ${ref} matches ${String(matches.length)} comments on ${issue.identifier}: ${matches.map((comment) => comment.id).join(', ')}. Pass the full id.`,
      );
    }
    const [gap] = comments.omitted;
    throw new Error(
      gap
        ? `Nothing was written: ${role} ${ref} is not among the comments read on ${issue.identifier}, and not all of them could be read (${gap.reason}). Retry.`
        : `Nothing was written: ${role} ${ref} is not a comment on ${issue.identifier}. Pass a comment id from get_issue: the full id, or the 8 characters after #comment- in its URL.`,
    );
  }

  // Linear threads are one level deep, so a reply to a reply goes under the comment that opened the thread.
  private async threadRoot(issue: IssueCore, ref: string) {
    const found = await this.findComment(issue, ref, 'parent');
    return { id: found.parent?.id ?? found.id };
  }

  /** The body with each @name rewritten to its member's handle; refuses one that names nobody or several. */
  private async withMentions(body: string) {
    const names = mentionsIn(body);
    if (names.length === 0) return { body, mentioned: [] };
    const handles = await resolveMentions(this.gql, names);
    return { body: rewriteMentions(body, handles), mentioned: [...new Set(handles.values())] };
  }

  /**
   * Links a Slack thread to the ticket. Comment sync (Linear posting the
   * ticket's updates in the thread, and the thread's replies coming back as
   * comments) is off unless asked for: its "comments are synced" message is
   * noise to the person who reported. Slack adds ?thread_ts=…&cid=… to a message's permalink once it
   * has a thread, so the link is stored without its query: the same thread
   * always gives the same link, and a second call finds the first.
   */
  async linkSlackThread(id: string, url: string, sync = false) {
    const link = slackThreadLink(url);
    const issue = await this.writable(id);
    const existing = await this.gql<{
      issue: { attachments: { nodes: { id: string; url: string }[] } } | null;
    }>(ISSUE_ATTACHMENTS_QUERY, { id: issue.id });
    const found = existing.issue?.attachments.nodes.find(
      (a) => slackThreadLinkOrNull(a.url) === link,
    );
    if (found)
      return {
        issue: issue.identifier,
        linked: false,
        attachment: found,
        note: 'This thread is already linked to this ticket.',
      };
    const data = await this.gql<{
      attachmentLinkSlack: { success: boolean; attachment: { id: string; url: string } };
    }>(SLACK_LINK, { issueId: issue.id, url: link, sync });
    if (!data.attachmentLinkSlack.success)
      throw new Error('Linear reported attachmentLinkSlack as unsuccessful');
    return {
      issue: issue.identifier,
      linked: true,
      synced: sync,
      attachment: data.attachmentLinkSlack.attachment,
    };
  }

  /**
   * Uploads an image from one of the attach directories and attaches it to the ticket. The
   * attachment's metadata carries the image's sha256, so attaching the same bytes again finds the
   * first attachment instead of adding a second. Returns markdown that embeds the image, for a
   * caller that also wants it inline in a comment or the description.
   */
  async attachFile(id: string, path: string, title?: string) {
    const image = await readAttachableImage(path, this.attachDirs);
    const issue = await this.writable(id);
    const name = title?.trim() || image.filename;
    const existing = await this.gql<{
      issue: {
        attachments: {
          nodes: { id: string; url: string; title: string; metadata: Record<string, unknown> }[];
        };
      } | null;
    }>(ISSUE_FILES_QUERY, { id: issue.id });
    const found = existing.issue?.attachments.nodes.find(
      (a) => a.metadata['sha256'] === image.sha256,
    );
    if (found)
      return {
        issue: issue.identifier,
        attached: false,
        attachment: { id: found.id, url: found.url, title: found.title },
        markdown: `![${found.title}](${found.url})`,
        note: 'This image is already attached to this ticket.',
      };
    const upload = await this.gql<{
      fileUpload: {
        success: boolean;
        uploadFile: {
          uploadUrl: string;
          assetUrl: string;
          headers: { key: string; value: string }[];
        } | null;
      };
    }>(FILE_UPLOAD, {
      contentType: image.contentType,
      filename: image.filename,
      size: image.bytes.length,
    });
    const target = upload.fileUpload.uploadFile;
    if (!upload.fileUpload.success || !target)
      throw new Error('Linear reported fileUpload as unsuccessful. Nothing was attached.');
    await this.putFile(
      target.uploadUrl,
      {
        'Content-Type': image.contentType,
        'Cache-Control': 'public, max-age=31536000',
        ...Object.fromEntries(target.headers.map((h) => [h.key, h.value])),
      },
      image.bytes,
    );
    const created = await this.gql<{
      attachmentCreate: {
        success: boolean;
        attachment: { id: string; url: string; title: string };
      };
    }>(ATTACH_FILE, {
      input: {
        issueId: issue.id,
        url: target.assetUrl,
        title: name,
        metadata: {
          sha256: image.sha256,
          contentType: image.contentType,
          size: image.bytes.length,
        },
      },
    });
    if (!created.attachmentCreate.success)
      throw new Error(
        `Linear reported attachmentCreate as unsuccessful. The image was uploaded to ${target.assetUrl} but is not on ${issue.identifier}.`,
      );
    return {
      issue: issue.identifier,
      attached: true,
      attachment: created.attachmentCreate.attachment,
      markdown: `![${name}](${target.assetUrl})`,
    };
  }

  private async closingIssue(issue: IssueCore, ref: string) {
    const found = await this.gql<{ issue: { id: string; identifier: string } | null }>(
      ISSUE_ID_QUERY,
      { id: ref },
    );
    if (!found.issue) throw new Error(`closed_by: ${ref} not found`);
    if (found.issue.id === issue.id) throw new Error('closed_by names this same ticket');
    return found.issue;
  }

  /**
   * Who an ask is put to. One active member is written as an @handle line, which Linear turns into
   * a mention that notifies them. A name with no active member (an outside person, a deactivated
   * account, a team, a role) is posted as text, and the comment and its question row say nobody was
   * notified. A name a retry fixes is refused: a link around a name or email, or several members.
   */
  private async askTarget(
    askTo: string,
    viewer: Viewer,
  ): Promise<{ handle: string } | { name: string }> {
    const wanted = askTo.trim().replace(/\s+/g, ' ');
    if (/\]\(|mailto:|^<.*>$/.test(wanted)) {
      const email = wanted
        .split(/[\s<>()[\]]/)
        .map((part) => part.replace(/^mailto:/, ''))
        .find((part) => {
          const at = part.indexOf('@');
          return at > 0 && at === part.lastIndexOf('@') && part.indexOf('.', at) > at + 1;
        });
      throw new Error(
        `Nothing was written: ask_to is written as a link (${wanted}). Pass the bare ${email ? `email, ${email}` : 'name or email'}.`,
      );
    }
    if (wanted.toLowerCase() === 'me') return { handle: viewer.name };
    const { users } = await this.gql<{
      users: {
        nodes: { name: string; displayName: string; email: string | null; active: boolean }[];
      };
    }>(ASK_USERS_QUERY, {
      filter: {
        or: [
          { name: { eqIgnoreCase: wanted } },
          { displayName: { eqIgnoreCase: wanted } },
          { email: { eqIgnoreCase: wanted } },
        ],
      },
    });
    const active = users.nodes.filter((user) => user.active);
    const [only] = active;
    if (only && active.length === 1) return { handle: only.displayName };
    if (active.length > 1)
      throw new Error(
        `Nothing was written: ask_to "${wanted}" matches ${String(active.length)} members: ${active.map((u) => `${u.name} <${u.email ?? u.displayName}>`).join(', ')}. Pass the email of the one who should answer.`,
      );
    // A deactivated account (often someone outside who has left) can't be mentioned, and a retry
    // can only drop the name, so it is posted like any other name with no active member.
    return { name: wanted };
  }

  // A correction's patch lands before its comment: if the comment then
  // fails, the description is still right and only the log entry is missing.
  private async postLogged({ issue, args, patch, description, text, parentId }: CommentDraft) {
    const wrote = patch.length > 0 ? await this.writeDescription(issue, description) : null;
    let comment;
    try {
      comment = await this.postComment(issue.id, text, parentId);
    } catch (error) {
      throw new Error(
        `The description patch landed but the comment did not post (${errorMessage(error)}). Retry the comment as kind "evidence" without a patch.`,
        { cause: error },
      );
    }
    return {
      identifier: issue.identifier,
      kind: args.kind,
      comment_url: comment.url,
      ...(wrote
        ? {
            updated_sections: patchSummary(patch),
            description_sha: this.remember(wrote.written),
          }
        : {}),
      ...(patch.length > 0 ? uncitedWarning(issue.description ?? '', description) : {}),
      ...(wrote?.unseenChange
        ? {
            warning: 'The description had changed since your claim.',
            diff_since_claim: wrote.unseenChange,
          }
        : {}),
    };
  }

  private async postClosedBy(
    { issue, args, description, date, text, parentId }: CommentDraft,
    closedBy: { id: string; identifier: string },
    relation: 'duplicate' | 'fixed_there',
  ) {
    const comment = await this.postComment(issue.id, text, parentId);
    const steps: string[] = [];
    try {
      // Linear reads a duplicate relation as "issueId duplicates relatedIssueId".
      await this.gql(RELATION_CREATE, {
        input: {
          issueId: issue.id,
          relatedIssueId: closedBy.id,
          type: relation === 'duplicate' ? 'duplicate' : 'related',
        },
      });
      steps.push('relation');
      const line = `Closed by ${closedBy.identifier} (${relation === 'duplicate' ? 'duplicate' : 'fixed there'}) on ${date} · [comment](${comment.url})`;
      await this.writeDescription(
        issue,
        applySectionPatches(
          description,
          [{ section: 'Fix', mode: 'append', body: line }],
          this.patchable(issue),
        ),
      );
      steps.push('description');
    } catch (error) {
      throw new Error(
        `The comment posted (${comment.url}) but only [${steps.join(', ') || 'nothing'}] of [relation, description] landed: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    return {
      identifier: issue.identifier,
      kind: args.kind,
      closed_by: closedBy.identifier,
      relation,
      comment_url: comment.url,
    };
  }

  // ask and answer need the comment's URL for the row, so the comment goes first.
  private async postQuestionRow(
    { issue, args, patch, description, date, label, text, parentId }: CommentDraft,
    questionId: string | null,
  ) {
    const comment = await this.postComment(issue.id, text, parentId);
    const rowId = questionId ?? nextQuestionId(description);
    let sha: string;
    try {
      const next =
        args.kind === 'ask'
          ? addQuestion(description, {
              id: rowId,
              date,
              askedBy: label,
              askedTo: args.ask_to,
              question: args.body.split('\n')[0] ?? args.body,
              link: comment.url,
            })
          : answerQuestion(description, rowId, date, comment.url);
      sha = this.remember((await this.writeDescription(issue, next)).written);
    } catch (error) {
      throw new Error(
        `The comment posted (${comment.url}) but the Open questions row was not written: ${errorMessage(error)}. The description does not reflect this ${args.kind} yet.`,
        { cause: error },
      );
    }
    return {
      identifier: issue.identifier,
      kind: args.kind,
      question: questionId,
      comment_url: comment.url,
      description_sha: sha,
      ...(patch.length > 0 ? { updated_sections: patchSummary(patch) } : {}),
    };
  }

  /**
   * Changes the fields that are not the ticket's content: priority, owner,
   * labels, cycle, project, milestone, parent, dates, estimate, relations.
   * Everything is resolved and checked first; the field update is one write,
   * and relations follow it.
   */
  async setFields(id: string, changes: FieldChanges) {
    if (changes.team !== undefined)
      checkTeamScope(this.teams, changes.team, `Team ${changes.team}`);
    const issue = await this.writable(id);
    const viewer = await this.viewer();
    if (changes.release_note !== undefined) {
      const pair = issue.team ? await this.releaseNoteLabels(issue.team.id) : null;
      if (pair && changes.release_note === 'selfhost' && !pair.selfhost) {
        throw new Error(
          `release_note "selfhost" needs the label "${this.releaseNotePair?.selfhost ?? 'release-note-selfhost'}" on ${issue.team?.key ?? 'this team'} or the workspace, and it is not there. Labels are not created here; a person creates it in the workspace's release-note label group.`,
        );
      }
      if (!pair) {
        throw new Error(
          `release_note needs the labels "${this.releaseNotePair?.yes ?? 'release-note'}" and "${this.releaseNotePair?.none ?? 'release-note-none'}" on ${issue.team?.key ?? 'this team'} or the workspace, and they are not both there. Labels are not created here.`,
        );
      }
      // Linear refuses to remove a label the ticket lacks, so only what it carries is touched.
      const { add, remove } = releaseNoteLabelChanges(changes.release_note, pair);
      const carried = (await this.core(issue.id)).labels.nodes.map((label) =>
        label.name.toLowerCase(),
      );
      const has = (name: string) => carried.includes(name.toLowerCase());
      changes = {
        ...changes,
        add_labels: [...(changes.add_labels ?? []), ...(has(add) ? [] : [add])],
        remove_labels: [...(changes.remove_labels ?? []), ...remove.filter(has)],
      };
    }
    const {
      input,
      changed,
      relations,
      pullRequests,
      unrelate,
      unlinkPullRequests,
      delegateTakenFrom,
      subscribe,
      unsubscribe,
    } = await resolveFields(
      this.gql,
      issue,
      { ...viewer, principalId: this.principal?.userId },
      changes,
    );

    let updatedAt = issue.updatedAt;
    let identifier = issue.identifier;
    if (Object.keys(input).length > 0) {
      const updated = await this.updateIssue(issue.id, input);
      updatedAt = updated.updatedAt;
      identifier = updated.identifier;
    }

    let takeOverComment: string | undefined;
    if (delegateTakenFrom) {
      const label = viewer.app ? nameOf(viewer) : `agent via ${nameOf(viewer)}`;
      const to = changed.find((c) => c.startsWith('delegate ')) ?? 'delegate';
      const body = `🤖 ${label} · ${this.today()} · take over\n\nMoved the delegation from ${delegateTakenFrom} on behalf of ${nameOf(issue.assignee ?? viewer)}, the assignee: ${to}.`;
      try {
        takeOverComment = (await this.postComment(issue.id, body)).url;
      } catch (error) {
        throw new Error(
          `${issue.identifier}'s delegation moved from ${delegateTakenFrom}, but the comment recording it did not post: ${errorMessage(error)}. Post it with comment kind evidence.`,
          { cause: error },
        );
      }
    }

    const added: string[] = [];
    for (const relation of relations) {
      try {
        await this.gql(RELATION_CREATE, {
          input: {
            issueId: relation.issueId,
            relatedIssueId: relation.relatedIssueId,
            type: relation.type,
          },
        });
      } catch (error) {
        throw new Error(
          `${changed.length > 0 ? `The field changes landed (${changed.join(', ')})` : 'No field changes were asked for'}, and ${added.length > 0 ? `only ${added.join(', ')}` : 'none'} of the relations did before "${relation.label}" failed: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      added.push(relation.label);
    }

    // One call per person: issueUpdate's subscriberIds replaces the whole set and would drop anyone already watching.
    const subscribed: string[] = [];
    const unsubscribed: string[] = [];
    for (const [people, mutation, done] of [
      [subscribe, ISSUE_SUBSCRIBE, subscribed],
      [unsubscribe, ISSUE_UNSUBSCRIBE, unsubscribed],
    ] as const) {
      for (const person of people) {
        try {
          const data = await this.gql<Record<string, { success: boolean }>>(mutation, {
            id: issue.id,
            userId: person.id,
          });
          if (!Object.values(data)[0]?.success) throw new Error('Linear reported it unsuccessful');
        } catch (error) {
          const before = [
            ...changed,
            ...added,
            ...subscribed.map((name) => `+${name}`),
            ...unsubscribed.map((name) => `-${name}`),
          ];
          throw new Error(
            `${before.length > 0 ? `These landed: ${before.join(', ')}. ` : ''}${mutation === ISSUE_SUBSCRIBE ? 'Subscribing' : 'Unsubscribing'} ${person.label} failed: ${errorMessage(error)}`,
            { cause: error },
          );
        }
        done.push(person.label);
      }
    }

    const linked: { url: string; target_branch: string | null }[] = [];
    for (const url of pullRequests) {
      try {
        const data = await this.gql<{
          attachmentLinkGitHubPR: {
            success: boolean;
            attachment: { url: string; metadata: Record<string, unknown> | null } | null;
          };
        }>(PR_LINK, { issueId: issue.id, url });
        if (!data.attachmentLinkGitHubPR.success)
          throw new Error('Linear reported attachmentLinkGitHubPR as unsuccessful');
        const branch = data.attachmentLinkGitHubPR.attachment?.metadata?.['targetBranch'];
        linked.push({ url, target_branch: typeof branch === 'string' ? branch : null });
      } catch (error) {
        const before = [...changed, ...added, ...linked.map((pr) => pr.url)];
        throw new Error(
          `${before.length > 0 ? `These landed: ${before.join(', ')}. ` : ''}Linking ${url} failed: ${errorMessage(error)}. Linear links a PR only from a repository its GitHub integration can see.`,
          { cause: error },
        );
      }
    }

    // Removal is for taking back links this ticket was given: a related relation either way round,
    // and a PR attachment by URL. Blocking relations are left alone, since unrelate names "related".
    const removed: string[] = [];
    const absent: string[] = [];
    const landedBefore = () => [...changed, ...added, ...linked.map((pr) => pr.url), ...removed];
    if (unrelate.length > 0) {
      const [outgoing, incoming] = await Promise.all([
        paginate<RelationNode>(
          'relations',
          this.connection<RelationNode>(RELATIONS_QUERY, issue.id, 'relations'),
        ),
        paginate<InverseRelationNode>(
          'inverseRelations',
          this.connection<InverseRelationNode>(
            INVERSE_RELATIONS_QUERY,
            issue.id,
            'inverseRelations',
          ),
        ),
      ]);
      for (const other of unrelate) {
        const ids = [
          ...outgoing.nodes
            .filter((r) => r.type === 'related' && r.relatedIssue.identifier === other.identifier)
            .map((r) => r.id),
          ...incoming.nodes
            .filter((r) => r.type === 'related' && r.issue.identifier === other.identifier)
            .map((r) => r.id),
        ];
        if (ids.length === 0) {
          absent.push(`related to ${other.identifier}`);
          continue;
        }
        for (const id of ids) {
          try {
            const data = await this.gql<{ issueRelationDelete: { success: boolean } }>(
              RELATION_DELETE,
              { id },
            );
            if (!data.issueRelationDelete.success)
              throw new Error('Linear reported issueRelationDelete as unsuccessful');
          } catch (error) {
            const before = landedBefore();
            throw new Error(
              `${before.length > 0 ? `These landed: ${before.join(', ')}. ` : ''}Removing the relation to ${other.identifier} failed: ${errorMessage(error)}`,
              { cause: error },
            );
          }
        }
        removed.push(`related to ${other.identifier}`);
      }
    }
    if (unlinkPullRequests.length > 0) {
      const existing = await this.gql<{
        issue: { attachments: { nodes: { id: string; url: string }[] } } | null;
      }>(ISSUE_ATTACHMENTS_QUERY, { id: issue.id });
      const nodes = existing.issue?.attachments.nodes ?? [];
      for (const url of unlinkPullRequests) {
        const matches = nodes.filter((a) => pullRequestUrl(a.url) === url);
        if (matches.length === 0) {
          absent.push(url);
          continue;
        }
        for (const attachment of matches) {
          try {
            const data = await this.gql<{ attachmentDelete: { success: boolean } }>(
              ATTACHMENT_DELETE,
              { id: attachment.id },
            );
            if (!data.attachmentDelete.success)
              throw new Error('Linear reported attachmentDelete as unsuccessful');
          } catch (error) {
            const before = landedBefore();
            throw new Error(
              `${before.length > 0 ? `These landed: ${before.join(', ')}. ` : ''}Unlinking ${url} failed: ${errorMessage(error)}`,
              { cause: error },
            );
          }
        }
        removed.push(url);
      }
    }
    return {
      identifier,
      ...(identifier !== issue.identifier ? { moved_from: issue.identifier } : {}),
      changed,
      ...(takeOverComment ? { take_over_comment: takeOverComment } : {}),
      ...(added.length > 0 ? { relations_added: added } : {}),
      ...(removed.length > 0 ? { removed } : {}),
      ...(absent.length > 0
        ? {
            not_found: absent,
            not_found_note:
              'These were not linked to this ticket, so nothing was removed for them.',
          }
        : {}),
      ...(subscribed.length > 0 ? { subscribers_added: subscribed } : {}),
      ...(unsubscribed.length > 0 ? { subscribers_removed: unsubscribed } : {}),
      ...(linked.length > 0
        ? {
            prs_linked: linked,
            ...(linked.some((pr) => pr.target_branch === null)
              ? {
                  prs_note:
                    "Linear hadn't recorded a target branch for every linked PR yet; its GitHub integration fills that in, and get_issue shows it.",
                }
              : {}),
          }
        : {}),
      updatedAt,
    };
  }

  /**
   * Moves the ticket to a workflow state by name. A completed state is the
   * Done gate, which needs the caller's claim and returns the diff instead of
   * moving the ticket if the description changed after it.
   */
  async setStatus(id: string, stateName: string, reason?: string) {
    const issue = await this.writable(id);
    const viewer = await this.viewer();
    const data = await this.gql<{
      issue: { team: { states: { nodes: { id: string; name: string; type: string }[] } } };
    }>(TEAM_STATES_QUERY, { id: issue.id });
    const states = data.issue.team.states.nodes;
    const target = states.find(
      (state) => state.name.toLowerCase() === stateName.trim().toLowerCase(),
    );
    if (!target) {
      throw new Error(
        `No state "${stateName}" on ${issue.team?.key ?? 'this team'}. States: ${states.map((s) => s.name).join(', ')}`,
      );
    }

    if (target.type === 'duplicate') await this.checkDuplicateRelation(issue, target.name);

    let releaseNoteMissing: string | null = null;
    if (releaseNoteGatesState(target)) {
      const pair = issue.team ? await this.releaseNoteLabels(issue.team.id) : null;
      const refusal = releaseNoteGateRefusal(
        issue.identifier,
        target.name,
        issue.labels.nodes.map((label) => label.name),
        pair,
        releaseNoteBody(issue.description ?? ''),
      );
      if (refusal && this.releaseNoteGate === 'block') throw new Error(refusal);
      releaseNoteMissing = refusal
        ? refusal.replace(/^Refusing to move (\S+) to ([^:]+): /, '$1 moved to $2, but ')
        : null;
    }

    // A restore claims nothing new, so the Done gate has nothing to check it against.
    const restoring = target.type === 'completed' && (await this.isRestore(issue, target.id));
    const { unchecked, branchUnchecked, injuryDrafts } =
      target.type === 'completed' && !restoring
        ? await this.checkDoneGate(
            issue,
            target.name,
            viewer,
            states.map((state) => state.name),
          )
        : { unchecked: [], branchUnchecked: false, injuryDrafts: [] };

    // Canceling ends the work without the Done checks, so it has to say why, where people will read it.
    const why = reason?.trim();
    if (target.type === 'canceled' && !why) {
      throw new Error(
        `Refusing to move ${issue.identifier} to ${target.name} without a reason: canceling skips the Done when checks, so pass reason saying why the work stops (duplicate of another ticket, no longer wanted, superseded by what).`,
      );
    }

    const updated = await this.updateIssue(issue.id, { stateId: target.id });
    if (target.type === 'completed' || target.type === 'canceled')
      this.claims.delete(issue.id, viewer.id);
    const reasonComment = why ? await this.postStateReason(issue, target.name, why, viewer) : null;
    return {
      identifier: issue.identifier,
      state: target.name,
      updatedAt: updated.updatedAt,
      ...(reasonComment ? { reason_comment: reasonComment } : {}),
      ...(releaseNoteMissing ? { release_note_missing: releaseNoteMissing } : {}),
      ...(unchecked.length > 0
        ? {
            unchecked_prs: `Linear's GitHub attachment gave no merge status for ${unchecked.join(', ')}, so whether ${unchecked.length === 1 ? 'it' : 'they'} merged was not checked.`,
          }
        : {}),
      ...(injuryDrafts.length > 0
        ? {
            injury_drafts: `${injuryDrafts.join(', ')} ${injuryDrafts.length === 1 ? 'is a closed DO NOT MERGE PR' : 'are closed DO NOT MERGE PRs'} into ${this.mainBranch}, accepted as a deliberate injury that shows a gate going red. Linear does not give a PR's commits, so whether each commit is on ${this.mainBranch} or names itself the injury was left to the repo's own hook.`,
          }
        : {}),
      ...(branchUnchecked
        ? {
            unchecked_branch: `The linked PRs could not be read, so whether this work is on ${this.mainBranch} was not checked.`,
          }
        : {}),
    };
  }

  /**
   * Whether this move to a completed state undoes an integration's move out of it: the closer's
   * fresh record says restore, the ticket sits in a state that is not completed, and its latest state
   * change is a workflow bot's move out of the very state being written. Any doubt returns false, and
   * the Done gate runs as it always does.
   */
  private async isRestore(issue: IssueCore, targetId: string): Promise<boolean> {
    if (!this.restore || issue.state?.type === 'completed') return false;
    if (restoreRecordProblem(this.restore, issue.identifier, this.now())) return false;
    try {
      const data = await this.gql<{ issue: { history: { nodes: StateMove[] } } | null }>(
        RESTORE_MOVES_QUERY,
        { id: issue.id },
      );
      return releaseMovedOutOf(data.issue?.history.nodes ?? [])?.id === targetId;
    } catch {
      return false;
    }
  }

  /**
   * The Done gate: a Done when section, a claim by this caller that has seen
   * the current description, every item ticked with a citation, and every
   * cited PR merged, and, when linked PRs merged, one of them into the main
   * branch. Returns the cited PRs whose merge status is unknown, and whether
   * the linked PRs couldn't be read for the main-branch check. Every
   * problem but a Checks section is named in one refusal.
   */
  private async checkDoneGate(
    issue: IssueCore,
    stateName: string,
    viewer: Viewer,
    states: string[],
  ): Promise<{ unchecked: string[]; branchUnchecked: boolean; injuryDrafts: string[] }> {
    const doneWhen = readSection(issue.description ?? '', 'Done when');
    // On a team that uses ## Checks, a ticket with the section is closed by the project's grader, which
    // reads each check's evidence and writes Linear itself; no caller of this server closes it.
    if (
      checksApply(this.checks, issue.team?.key) &&
      hasSection(issue.description ?? '', 'Checks')
    ) {
      throw new Error(
        `Refusing to move ${issue.identifier} to ${stateName}: it has a ## Checks section, and the grader closes tickets with Checks once every check has its evidence (a walk's pass, a reader's value, a run or proof). Nothing to do here but the work each check names; ${TICKED_BY_GRADER}.`,
      );
    }
    // Every other problem is collected, so one refusal names all of them.
    const problems: string[] = [];
    if (!doneWhen?.trim()) {
      problems.push(
        `Refusing to move ${issue.identifier} to ${stateName}: the description has no Done when section, so nothing says what finished means. Add one with set_state (checklist items that each name the check that proves it), then retry.`,
      );
    }
    const claim = this.claims.get(issue.id, viewer.id);
    if (!claim) {
      problems.push(
        `Refusing to move ${issue.identifier} to ${stateName}: no claim by ${viewer.name} is recorded, so there is nothing to check the description against. Claim it, re-read it, then retry.`,
      );
    } else {
      const status = this.claimStatus(claim, issue.description ?? '');
      if (status.edited_since_claim)
        problems.push(
          `Refusing to move ${issue.identifier} to ${stateName}: the description changed since your claim at ${claim.claimedAt}. Check the work against it, then claim again to acknowledge it.\n\n${status.diff_since_claim}`,
        );
    }
    const open = doneWhenItems(issue.description ?? '', UNTICKED);
    if (open.length > 0) {
      problems.push(
        `Refusing to move ${issue.identifier} to ${stateName}: ${String(open.length)} Done when item${open.length === 1 ? ' is' : 's are'} not ticked:\n${open.map((item) => `- [ ] ${item}`).join('\n')}\n\nRun each check, add what it showed to Observed, and tick the item with set_state (replace the Done when section). If an item no longer applies, drop it with set_state and a descope_reason; your user is asked to approve it.`,
      );
    }
    const uncited = uncitedTicks(issue.description ?? '');
    if (uncited.length > 0) {
      problems.push(
        `Refusing to move ${issue.identifier} to ${stateName}: ${String(uncited.length)} ticked Done when item${uncited.length === 1 ? ' does' : 's do'} not cite what showed ${uncited.length === 1 ? 'it' : 'them'} true:\n${uncited.map(({ item, reason }) => `- [x] ${item} (${reason})`).join('\n')}\n\n${CITING}`,
      );
    }
    const attachments = await this.soft<AttachmentNode>('attachments', ATTACHMENTS_QUERY, issue.id);
    const prs = pullRequests(attachments.nodes);
    let unchecked: string[] = [];
    let injuryDrafts: string[] = [];
    try {
      ({ unchecked, injuryDrafts } = citedPullRequestsMerged(
        prs,
        issue.identifier,
        stateName,
        issue.description ?? '',
        this.mainBranch,
      ));
    } catch (error) {
      problems.push(errorMessage(error));
    }
    const offMain = mergedOffMain(prs, this.mainBranch, issue.releases?.nodes ?? []);
    if (offMain) {
      const where = offMain
        .map((pr) => `PR #${String(pr.number)} into ${pr.targetBranch ?? ''}`)
        .join(', ');
      problems.push(
        `Refusing to move ${issue.identifier} to ${stateName}: its linked PRs merged only into other branches (${where}), and Done means the work is on ${this.mainBranch}. If it has reached ${this.mainBranch}, find the PR that took it there, confirm the merge commit is on ${this.mainBranch} (git merge-base --is-ancestor <sha> origin/${this.mainBranch}), link that PR with set_fields link_prs, and retry. If it hasn't, move it to a state for merged work waiting to ship (states: ${states.join(', ')}).`,
      );
    }
    if (problems.length > 0) refuseMove(issue.identifier, stateName, problems);
    const branchUnchecked = attachments.omitted.length > 0;
    return { unchecked, branchUnchecked, injuryDrafts };
  }

  /**
   * Linear moves a ticket to a duplicate-type state only once it has a duplicate relation, and its
   * refusal names neither the relation's direction nor the tool that makes one, so this says both
   * first. When the relations can't be read, Linear's own check decides.
   */
  private async checkDuplicateRelation(issue: IssueCore, stateName: string) {
    const relations = await this.soft<RelationNode>('relations', RELATIONS_QUERY, issue.id);
    if (relations.omitted.length > 0) return;
    if (relations.nodes.some((relation) => relation.type === 'duplicate')) return;
    throw new Error(
      `Refusing to move ${issue.identifier} to ${stateName}: it has no duplicate relation, and Linear moves a ticket to a duplicate state only once it has one. Post a comment kind closed_by with relation "duplicate" and closed_by naming the original; that sets the relation and records it under Fix. Then set the state.`,
    );
  }

  /** Posts why a ticket moved, as a comment on it. */
  private async postStateReason(issue: IssueCore, stateName: string, why: string, viewer: Viewer) {
    const label = viewer.app ? nameOf(viewer) : `agent via ${nameOf(viewer)}`;
    try {
      return (
        await this.postComment(issue.id, `🤖 ${label} · ${this.today()} · ${stateName}\n\n${why}`)
      ).url;
    } catch (error) {
      throw new Error(
        `${issue.identifier} moved to ${stateName}, but the comment giving the reason did not post: ${errorMessage(error)}. Post it with comment kind evidence.`,
        { cause: error },
      );
    }
  }

  /**
   * The open tickets on a team close to a new ticket, before anything is
   * filed: the same search create_issue runs. Given a title and sections, the
   * description is built exactly as create_issue builds it, so the check_id
   * holds for that filing. Given free text, its first line is read as the
   * title and the rest as the description.
   */
  async findOverlaps(
    teamKey: string,
    request:
      | string
      | {
          text?: string | undefined;
          title?: string | undefined;
          sections?: SectionPatch[] | undefined;
        },
  ) {
    const input = typeof request === 'string' ? { text: request } : request;
    const body = (input.text ?? '').trim();
    const given = (input.title ?? '').trim();
    if (!body && !given) throw new Error('text is empty, and no title was given');
    checkTeamScope(this.teams, teamKey, `Team ${teamKey}`);
    const teams = await this.gql<{ teams: { nodes: { id: string; key: string }[] } }>(
      TEAM_BY_KEY_QUERY,
      { key: teamKey },
    );
    const team = teams.teams.nodes[0];
    if (!team) throw new Error(`No team with key "${teamKey}". list_teams gives the keys.`);
    let first: string;
    let description: string | undefined;
    if (given) {
      first = given;
      description = this.newIssueDescription(team.key, input.sections);
    } else {
      const [line = '', ...rest] = body.split('\n');
      first = line;
      description = rest.join('\n').trim();
    }
    const { candidates, fallback } = await overlapCandidates(
      this.gql,
      team.key,
      first.trim(),
      description || undefined,
    );
    const checkId = newCheckId();
    this.overlapChecks.put(checkId, {
      team: team.key,
      hash: overlapTextHash(first, description || undefined),
      candidates,
      at: this.now().getTime(),
    });
    return {
      team: team.key,
      check_id: checkId,
      overlaps: candidates.map((c) => ({
        identifier: c.identifier,
        title: c.title,
        state: c.state,
        url: c.url,
      })),
      method: 'search' as const,
      ...(fallback ? { fallback } : {}),
    };
  }

  /**
   * The project a new ticket goes in. One named wins; a sub-ticket otherwise
   * takes its parent's, as in Linear's own app, when that project is open and
   * on the same team (a closed project takes no new work, and another team's
   * may not include this one). Anything else is refused with the team's open
   * projects listed, and for a parent with no usable project, the one its
   * neighbours suggest. A team with no open projects is exempt.
   */
  private async home(
    team: { id: string; key: string },
    parent: IssueCore | undefined,
    projectId: string | undefined,
    text: string,
  ): Promise<{ projectId?: string; inherited?: string; note?: string }> {
    if (projectId) return { projectId };
    const theirs = parent?.project;
    const sameTeam = parent?.team?.id === team.id;
    if (theirs && projectOpen(theirs.status) && sameTeam)
      return { projectId: theirs.id, inherited: theirs.name };

    let projects;
    try {
      projects = await teamOpenProjects(this.gql, team.key);
    } catch (error) {
      throw new Error(
        `Nothing was filed: a new ticket needs a project, and reading the team's projects failed (${errorMessage(error)}). Retry, or pass project_id (list_projects gives them).`,
        { cause: error },
      );
    }
    if (projects.length === 0)
      return { note: 'the team has no open projects, so this was filed without one' };
    const closest = await closestProjects(this.gql, team.key, text, projects);
    const choices = `${projectList(projects, closest)}\nIf none fits, ask your user where it belongs.`;
    if (!parent) {
      throw new Error(
        `Nothing was filed: a new ticket needs a home, so it lands in somebody's queue and in a project's reports rather than in the pile. Pass parent (the ticket this work is part of) or project_id. ${choices}`,
      );
    }
    const state = !theirs
      ? 'has no project'
      : !sameTeam
        ? `is on another team, and its project ${theirs.name} may not include ${team.key}`
        : `is in ${theirs.name}, which is ${theirs.status?.type ?? 'closed'}`;
    const fix = !sameTeam
      ? 'Pass project_id for this ticket.'
      : await likelyProject(this.gql, parent.id, projects).then((likely) =>
          likely
            ? `${parent.identifier} probably belongs in ${likely.project.name} (${likely.project.id}), since ${likely.why}: give it that with set_fields project and retry, and this one goes in it too. Or pass project_id for this ticket alone.`
            : `Give ${parent.identifier} a project with set_fields project and retry, and this one goes in it too. Or pass project_id for this ticket alone.`,
        );
    throw new Error(
      `Nothing was filed: the parent ${parent.identifier} ${state}, so a ticket under it would show in no project's reports. ${fix} ${choices}`,
    );
  }

  /**
   * Files a ticket. It needs a home (a parent or a project), and one filed
   * without a parent has to account for the open tickets closest to it: the
   * agents had been splitting one change into several small tickets and
   * filing them as if filing were the fix. The result lists the filer's own
   * tickets still waiting for anyone to take them up.
   */
  /** A new ticket's description from its sections: the one builder create_issue and find_overlaps share. */
  private newIssueDescription(
    teamKey: string,
    sections: SectionPatch[] | undefined,
  ): string | undefined {
    return sections?.length
      ? applySectionPatches(
          '',
          sections,
          checksApply(this.checks, teamKey) ? CHECKS_PATCHABLE_SECTIONS : PATCHABLE_SECTIONS,
        )
      : undefined;
  }

  async createIssue(args: CreateIssueArgs) {
    if (!args.title.trim()) throw new Error('title is empty');
    checkTeamScope(this.teams, args.team, `Team ${args.team}`);
    // Every refusal below is collected and reported in one error, so a filing that is missing three
    // things takes one retry, not three. Only an unknown team stops the checks early.
    const problems: string[] = [];
    const collect = <T>(f: () => T): T | undefined => {
      try {
        return f();
      } catch (error) {
        problems.push(errorMessage(error));
        return undefined;
      }
    };
    const newBecause = collect(() => newBecauseArg(args.new_because));
    const noticedBy = collect(() => noticedByArg(args.noticed_by));
    const releaseNoteGiven = collect(() => releaseNoteArg(args.release_note));
    // Argument checks need no call, so they refuse before the first one.
    if (problems.length > 0) refuseAll(problems);
    const teams = await this.gql<{ teams: { nodes: { id: string; key: string }[] } }>(
      TEAM_BY_KEY_QUERY,
      {
        key: args.team,
      },
    );
    const team = teams.teams.nodes[0];
    if (!team) throw new Error(`No team with key "${args.team}". list_teams gives the keys.`);

    let watchers: Person[] = [];
    if (args.subscribers?.length) {
      try {
        watchers = await resolveSubscribers(
          this.gql,
          args.subscribers,
          { identifier: `the new ${team.key} ticket`, team },
          await this.viewer(),
          true,
        );
      } catch (error) {
        problems.push(errorMessage(error));
      }
    }

    const description = this.newIssueDescription(team.key, args.sections);
    if (description !== undefined) {
      const m = checksApply(this.checks, team.key);
      if (m) problems.push(...checksWriteProblems(m, '', description));
    }

    // Whether a visitor will notice this, decided now by whoever knows the work. The agents' own team
    // holds nothing a visitor sees, so it defaults to none there; everywhere else it is required.
    const releaseNotePair = await this.releaseNoteLabels(team.id);
    let releaseNote: ReleaseNote | undefined;
    if (releaseNotePair) {
      // A Release note section filed with the ticket decides the label too, so the two cannot disagree.
      const line =
        description === undefined
          ? 'missing'
          : releaseNoteSectionState(releaseNoteBody(description));
      const fromLine: ReleaseNote | undefined =
        line === 'none'
          ? 'none'
          : line === 'line'
            ? releaseNoteGiven === 'selfhost'
              ? 'selfhost'
              : 'yes'
            : undefined;
      if (fromLine && releaseNoteGiven && fromLine !== releaseNoteGiven)
        problems.push(
          `release_note "${releaseNoteGiven}" contradicts the Release note section, which ${line === 'none' ? 'says NONE' : 'holds a line'}; drop release_note and the section decides, or make them agree.`,
        );
      releaseNote =
        releaseNoteGiven ??
        fromLine ??
        (team.key.toUpperCase() === this.teamRouting?.fleetTeam ? 'none' : undefined);
      if (releaseNote === 'selfhost' && !releaseNotePair.ids.selfhost)
        problems.push(
          `release_note "selfhost" needs the label "${this.releaseNotePair?.selfhost ?? 'release-note-selfhost'}", and ${team.key} and the workspace lack it. Labels are not created here; a person creates it in the workspace's release-note label group.`,
        );
      if (releaseNote === undefined && args.release_note === undefined) {
        problems.push(
          `release_note is required on ${team.key}: say whether a visitor to production will notice this once it ships. ${RELEASE_NOTE_RUBRIC}`,
        );
      }
    }

    // An agent's own work goes on the fleet team; a product team holds what a person would notice.
    let routeVerdict: RouteVerdict | undefined;
    const routing = this.teamRouting;
    if (routing?.productTeams.includes(team.key.toUpperCase()) && (await this.viewer()).app) {
      if (noticedBy !== undefined && routing.judge) {
        routeVerdict = await routing.judge({
          team: team.key,
          fleetTeam: routing.fleetTeam,
          title: args.title.trim(),
          description: description ?? '',
          noticedBy,
        });
      }
      // A noticed_by already refused for its length is reported once, above, not again as missing.
      const refused =
        args.noticed_by !== undefined && noticedBy === undefined
          ? undefined
          : routeRefusal(routing, team.key, noticedBy, routeVerdict);
      if (refused) problems.push(refused);
    }

    // Triage is the team's inbox: whoever triages a ticket there gives it its project, so a ticket
    // filed into it needs no home yet. It still goes through the check for close open tickets below.
    let triageStateId: string | undefined;
    if (args.triage) {
      const data = await this.gql<{
        team: { states: { nodes: { id: string; name: string; type: string }[] } } | null;
      }>(TEAM_STATES_BY_ID_QUERY, { id: team.id });
      const states = data.team?.states.nodes ?? [];
      triageStateId = states.find((state) => state.type === 'triage')?.id;
      if (!triageStateId)
        problems.push(
          `triage: ${team.key} has no Triage state (triage is off for the team), so drop triage and pass parent or project_id. States: ${states.map((state) => state.name).join(', ')}`,
        );
    }

    const parent = args.parent ? await this.core(args.parent) : undefined;
    const parentId = parent?.id;
    let home: Awaited<ReturnType<typeof this.home>> | undefined;
    if (args.triage && !parent && !args.project_id) {
      home = { note: `filed into ${team.key}'s Triage without a project; triage gives it one` };
    } else {
      try {
        home = await this.home(
          team,
          parent,
          args.project_id,
          `${args.title.trim()}\n\n${description ?? ''}`,
        );
      } catch (error) {
        problems.push(errorMessage(error));
      }
    }

    // A sub-ticket has already said what it belongs to; anything else is checked against the open tickets.
    let candidates: Candidate[] = [];
    let overlapUnchecked: string | undefined;
    let overlapNote: string | undefined;
    let overlap: OverlapRefusal | undefined;
    if (!parentId) {
      if (args.overlap_check) {
        // The filer was shown these tickets for this exact text: judge distinct_from against them,
        // not a second search that may rank differently or include a ticket filed since.
        try {
          candidates = checkedCandidates(
            this.overlapChecks,
            args.overlap_check,
            team.key,
            overlapTextHash(args.title, description),
            this.now().getTime(),
          );
        } catch (error) {
          refuseAll([...problems, errorMessage(error)]);
        }
      } else {
        try {
          ({ candidates, fallback: overlapNote } = await overlapCandidates(
            this.gql,
            team.key,
            args.title.trim(),
            description,
          ));
        } catch (error) {
          overlapUnchecked = `the search for close open tickets failed (${errorMessage(error)}), so this was filed without that check`;
        }
      }
      overlap = overlapRefusal(candidates, newBecause, args.distinct_from ?? []) ?? undefined;
    }
    if (problems.length > 0 || overlap) refuseAll(problems, overlap);
    if (!home) throw new Error('unreachable: no home and no refusal');
    const projectId = home.projectId;

    const input = {
      teamId: team.id,
      title: args.title.trim(),
      ...(description !== undefined ? { description } : {}),
      ...(projectId ? { projectId } : {}),
      ...(parentId ? { parentId } : {}),
      ...(triageStateId ? { stateId: triageStateId } : {}),
      ...(releaseNotePair && releaseNote && releaseNotePair.ids[releaseNote]
        ? { labelIds: [releaseNotePair.ids[releaseNote]] }
        : {}),
    };
    const data = await this.gql<{
      issueCreate: {
        success: boolean;
        issue: { id: string; identifier: string; url: string; title: string };
      };
    }>(ISSUE_CREATE, { input });
    if (!data.issueCreate.success) throw new Error('Linear reported issueCreate as unsuccessful');
    const created = data.issueCreate.issue;

    let filedNew: { comment_url: string } | { comment_failed: string } | undefined;
    if (candidates.length > 0 && newBecause !== undefined) {
      const viewer = await this.viewer();
      const label = viewer.app ? nameOf(viewer) : `agent via ${nameOf(viewer)}`;
      try {
        const comment = await this.postComment(
          created.id,
          `🤖 ${label} · ${this.today()} · filed new\n\nNot part of ${candidates.map((c) => c.identifier).join(', ')}: ${newBecause}`,
        );
        filedNew = { comment_url: comment.url };
      } catch (error) {
        filedNew = {
          comment_failed: `${errorMessage(error)}. Post the reason with comment kind note.`,
        };
      }
    }

    let routed: { comment_url: string } | { comment_failed: string } | undefined;
    if (noticedBy !== undefined && routeVerdict !== undefined) {
      const viewer = await this.viewer();
      const label = viewer.app ? nameOf(viewer) : `agent via ${nameOf(viewer)}`;
      const read =
        routeVerdict.route === 'unknown'
          ? `Routing not reviewed (${routeVerdict.model}: ${routeVerdict.error}); the pull-request path check still applies.`
          : `Reviewed by ${routeVerdict.model}: ${routeVerdict.reason}`;
      try {
        const comment = await this.postComment(
          created.id,
          `🤖 ${label} · ${this.today()} · filed on ${team.key}\n\nWho notices: ${noticedBy}\n\n${read}`,
        );
        routed = { comment_url: comment.url };
      } catch (error) {
        routed = {
          comment_failed: `${errorMessage(error)}. Post who notices with comment kind note.`,
        };
      }
    }

    let yourUnclaimed: UnclaimedFilings | { error: string };
    try {
      yourUnclaimed = await unclaimedFilings(this.gql, team.key, this.now());
    } catch (error) {
      yourUnclaimed = { error: `not fetched: ${errorMessage(error)}` };
    }
    // The ticket exists now, so a failed subscription is reported, never thrown.
    const subscribed: string[] = [];
    const subscribeFailed: string[] = [];
    for (const person of watchers) {
      try {
        const data = await this.gql<{ issueSubscribe: { success: boolean } }>(ISSUE_SUBSCRIBE, {
          id: created.id,
          userId: person.id,
        });
        if (!data.issueSubscribe.success) throw new Error('Linear reported it unsuccessful');
        subscribed.push(person.label);
      } catch (error) {
        subscribeFailed.push(`${person.label} (${errorMessage(error)})`);
      }
    }

    return {
      ...created,
      ...(subscribed.length > 0 ? { subscribers: subscribed } : {}),
      ...(subscribeFailed.length > 0
        ? {
            subscribers_failed: `${subscribeFailed.join('; ')}. Retry with set_fields add_subscribers.`,
          }
        : {}),
      ...(filedNew ? { filed_new: filedNew } : {}),
      ...(routed ? { routed } : {}),
      ...(routeVerdict?.route === 'unknown' ? { route_unchecked: routeVerdict.error } : {}),
      ...(overlapUnchecked ? { overlap_unchecked: overlapUnchecked } : {}),
      ...(overlapNote ? { overlap_note: overlapNote } : {}),
      ...(home.inherited ? { project: home.inherited } : {}),
      ...(home.note ? { home_note: home.note } : {}),
      ...(releaseNotePair && releaseNote
        ? { release_note: releaseNote }
        : releaseNoteGiven
          ? {
              release_note_unset:
                'this workspace has no release-note labels, so release_note was not recorded',
            }
          : {}),
      your_unclaimed: yourUnclaimed,
    };
  }
}

/**
 * One error for every refusal a create_issue call collected. A lone refusal is thrown as it is; several
 * are numbered under one "Nothing was filed". The overlap candidates stay on the error as data.
 */
function refuseAll(problems: string[], overlap?: OverlapRefusal): never {
  if (problems.length === 0 && overlap) throw overlap;
  if (problems.length === 1 && !overlap) throw new Error(problems[0]);
  const all = [...problems, ...(overlap ? [overlap.message] : [])];
  const message = `Nothing was filed. ${String(all.length)} things to fix before the retry:\n\n${all
    .map((m, i) => `${String(i + 1)}. ${m.replace(/^Nothing was filed:?\s*/, '')}`)
    .join('\n\n')}`;
  throw overlap
    ? new OverlapRefusal(message, overlap.candidates, overlap.missing)
    : new Error(message);
}

/**
 * One error for every problem the Done gate found. A lone one is thrown as it is; several are
 * numbered under one "Refusing to move", so the caller fixes them all before the retry.
 */
function refuseMove(identifier: string, stateName: string, problems: string[]): never {
  if (problems.length === 1) throw new Error(problems[0]);
  const lead = `Refusing to move ${identifier} to ${stateName}`;
  throw new Error(
    `${lead}. ${String(problems.length)} things to fix before the retry:\n\n${problems
      .map((m, i) => `${String(i + 1)}. ${m.replace(`${lead}: `, '')}`)
      .join('\n\n')}`,
  );
}

/**
 * A PR cited on a ticked item and linked to the ticket has to be merged. A
 * PR linked elsewhere cannot be checked from here and passes; its citation
 * still tells a reader where to look. The status comes from the metadata
 * Linear's GitHub integration keeps on the attachment, which Linear doesn't
 * document, so only a status that says the PR is not merged refuses; a
 * missing or unfamiliar one passes and is named in the result.
 */
function citedPullRequestsMerged(
  prs: PullRequest[],
  identifier: string,
  stateName: string,
  description: string,
  mainBranch: string,
): { unchecked: string[]; injuryDrafts: string[] } {
  const cited = citedPullRequestNumbers(description);
  if (cited.length === 0) return { unchecked: [], injuryDrafts: [] };
  const linked = prs.filter((pr) => cited.includes(pr.number));
  // Only the attachment's title, status and branch are known here; the repo's hook checks the commits.
  const injuries = linked.filter(
    (pr) =>
      pr.status === 'closed' &&
      !pr.draft &&
      pr.targetBranch === mainBranch &&
      INJURY_DRAFT_TITLE.test(pr.title.trim()),
  );
  const unmerged = linked.filter(
    (pr) => !injuries.includes(pr) && (pr.draft || NOT_MERGED.includes(pr.status)),
  );
  if (unmerged.length > 0) {
    throw new Error(
      `Refusing to move ${identifier} to ${stateName}: a ticked Done when item cites ${unmerged.map((pr) => `PR #${String(pr.number)}, which is ${pr.draft ? 'a draft' : pr.status}`).join(' and ')}, not merged. Tick it once the PR merges, or cite the one that did.`,
    );
  }
  const name = (pr: PullRequest) => `PR #${String(pr.number)}`;
  return {
    unchecked: linked
      .filter((pr) => pr.status !== 'merged' && !unmerged.includes(pr) && !injuries.includes(pr))
      .map(name),
    injuryDrafts: injuries.map(name),
  };
}

/** The ## Release note section's text, or null when there is none or it is written twice. */
function releaseNoteBody(description: string): string | null {
  try {
    return readSection(description, RELEASE_NOTE_SECTION);
  } catch {
    return null;
  }
}

/** A Slack message permalink with its query and fragment dropped, or null when it isn't one. */
export function slackThreadLinkOrNull(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !/(^|\.)slack\.com$/.test(parsed.hostname)) return null;
  if (!/^\/archives\/[A-Z0-9]+\/p\d{16}$/.test(parsed.pathname)) return null;
  return `https://${parsed.hostname}${parsed.pathname}`;
}

function slackThreadLink(raw: string): string {
  const link = slackThreadLinkOrNull(raw);
  if (!link)
    throw new Error(
      `Nothing was linked: ${raw} is not a Slack message permalink. Pass the thread's first message as https://<workspace>.slack.com/archives/<channel>/p<16 digits>, from Copy link in Slack or chat.getPermalink.`,
    );
  return link;
}
