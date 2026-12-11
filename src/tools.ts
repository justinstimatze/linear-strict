import type { FieldChanges } from './fields.js';
import type { SectionPatch } from './sections.js';
import { CHECKS_PATCHABLE_SECTIONS, IMPACT, PATCHABLE_SECTIONS } from './sections.js';
import { COMMENT_KINDS, type CommentKind } from './comment-rules.js';
import type { Accounting } from './reconcile.js';
import type { StrictLinear } from './strict-linear.js';
import { CYCLE_WHEN, type CycleWhen } from './workspace.js';
import { RELEASE_NOTE_AREAS, RELEASE_NOTE_KINDS, releaseNoteArg } from './release-note.js';

/**
 * MCP tool behavior hints. All four are required so every tool ships an
 * explicit classification; clients use them to auto-allow reads and gate writes.
 */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface MCPToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: string;
    properties: Record<string, unknown>;
    required?: string[];
  };
  output_schema: {
    type: string;
    properties?: Record<string, unknown>;
    items?: unknown;
  };
  annotations: ToolAnnotations;
  /** Passed through as the tool's `_meta`, e.g. `anthropic/maxResultSizeChars`. */
  meta?: Record<string, unknown>;
}

const READ: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
// destructiveHint follows the MCP spec: true when a call can overwrite what is there,
// not only delete it. A section patch in replace mode, a state move and a claim all can.
const ADDS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const OVERWRITES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const OVERWRITES_IDEMPOTENT: ToolAnnotations = { ...OVERWRITES, idempotentHint: true };
const ANY_OBJECT = { type: 'object' };

/** Top-level shape of a result, with what each field means; nested shapes stay open. */
function shape(fields: Record<string, [type: string | string[], description: string]>) {
  return {
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(fields).map(([name, [type, description]]) => [name, { type, description }]),
    ),
  };
}

const PAGE_FIELDS = {
  has_more: ['boolean', 'True when more results exist; pass next_cursor as after'],
  next_cursor: [['string', 'null'], 'Cursor for the next page'],
  order: ['string', 'How results are ordered'],
  note: ['string', 'How to use these results'],
} satisfies Record<string, [string | string[], string]>;

const GET_ISSUE_OUTPUT = shape({
  issue: [
    'object',
    'Full description and fields, description_sha (pass it as base when you patch the description), and open_questions parsed from the description',
  ],
  comments: [
    'array',
    'Every comment, oldest first, each with author_kind (agent or person) and its basis',
  ],
  comment_order: ['string', 'Always oldest first'],
  description_edits: ['array', 'Who changed the description and when, oldest first'],
  relations: ['array', 'Blocks, duplicates and related tickets, both directions'],
  children: ['array', 'Sub-issues'],
  subscribers: ['array', 'Who watches the ticket and is notified of changes, by name'],
  pull_requests: ['array', 'Linked GitHub PRs with status, target branch and merge time'],
  attachments: ['array', 'Other attachments'],
  claim: [
    ['object', 'null'],
    'Your claim on this ticket and whether the description changed since',
  ],
  findings: ['array', 'Format and shipped-state problems to fix with set_state'],
  drift: ['object', 'Comments after the reconciled marker, needs_reconcile and next_step'],
  omitted: ['array', 'Anything not fetched, with the reason; empty means nothing was left out'],
});

const LIST_ISSUES_OUTPUT = shape({
  total: ['integer', 'How many tickets match; rows holds every one of them'],
  complete: ['boolean', 'Always true: a partial set is refused, never returned'],
  by_state: ['object', 'Count of matching tickets per workflow state'],
  columns: ['array', 'Names of the values in each row, in order'],
  rows: [
    'array',
    'One array per ticket: identifier, title, state, assignee, delegate, updatedAt; no descriptions',
  ],
});

const NOTIFICATIONS_OUTPUT = shape({
  notifications: ['array', 'Pointers: id, type, time, read, actor, actor_kind and the ticket'],
  unread_count: ['integer', "Linear's unread count"],
  stopped_early: ['string', 'Present when a later page failed; next_cursor resumes there'],
  ...PAGE_FIELDS,
});

const ISSUE_ARG = { type: 'string', description: 'Issue identifier (e.g. ENG-123) or UUID' };

const PATCH_SCHEMA = {
  type: 'array',
  description:
    'Description sections to change. Impact is the one plain-language line at the top saying who notices this work (mode replace). Write it as something a person using the product can see or cause, or that production evidence shows; a closer checks it by walking the product or querying production, so a rare internal event (a provider timeout, an outage, a config state) goes under Done when with the spec that injures it. Observed lines must be "YYYY-MM-DD · <source: command, SHA or query> · <what it showed>". Done when lines must be checklist items ("- [ ] <check that proves it>"). Release note (mode replace, set_state and create_issue only) is the one line the release note prints for this ticket, written when the work ships: "' +
    `<${RELEASE_NOTE_KINDS.join('|')}> · <${RELEASE_NOTE_AREAS.join('|')}>` +
    ' · <one sentence a visitor reads, second person, present tense> · flag: <PostHog flag key|none>", or NONE, which moves the ticket to the release-note-none label. Open questions changes only through comment kinds ask and answer.',
  items: {
    type: 'object',
    properties: {
      section: { type: 'string', enum: [IMPACT, ...PATCHABLE_SECTIONS] },
      mode: { type: 'string', enum: ['replace', 'append'] },
      body: { type: 'string' },
    },
    required: ['section', 'mode', 'body'],
  },
};

// On a server whose LINEAR_STRICT_CHECKS_TEAMS is set, a patch may also name Checks (checks.ts).
const CHECKS_PATCH_SCHEMA = {
  ...PATCH_SCHEMA,
  description: `${PATCH_SCHEMA.description} Checks, on the teams that use one, holds checks with permanent ids ("- [ ] C1 · <kind> <target> · <claim> <!-- from … -->"); emptying Done when removes it once Checks carries its items. A check is written unticked and ticked only by the project's grader, which also closes the ticket; a write here that ticks one is refused.`,
  items: {
    ...PATCH_SCHEMA.items,
    properties: {
      ...PATCH_SCHEMA.items.properties,
      section: { type: 'string', enum: [IMPACT, ...CHECKS_PATCHABLE_SECTIONS] },
    },
  },
};

const BASE_ARG = {
  type: 'string',
  description:
    'description_sha of the description this patch was written against: from get_issue, or from your last write to this ticket. The write is refused, with what changed, if the description has moved since.',
};

export const strictToolDefinitions: MCPToolDefinition[] = [
  {
    name: 'get_issue',
    description:
      'Read one ticket whole: full description, every comment oldest-first (all pages), who edited the description and when, relations, subscribers, children, attachments. `omitted` lists anything not returned; an empty list means nothing was left out. `findings` lists format problems in the description and `drift.unreconciled_comments` lists comments the description may not reflect yet, and `drift.edited_after_reconcile` comments edited after it accounted for them. When drift.needs_reconcile is true, fold what those comments establish into the description with set_state (reconciled_through = newest comment id) before acting on the ticket. Tickets written from other clients get repaired this way. Pass issue.description_sha as base to the write that patches the description.',
    input_schema: { type: 'object', properties: { issue: ISSUE_ARG }, required: ['issue'] },
    output_schema: GET_ISSUE_OUTPUT,
    annotations: READ,
    // A whole ticket can pass Claude Code's default 25k-token cutoff, above which the result goes to a
    // file. Raising the limit keeps it in context instead of truncating anything.
    meta: { 'anthropic/maxResultSizeChars': 200_000 },
  },
  {
    name: 'description_history',
    description:
      "The description's past versions, from the snapshots Linear saves as it is edited: when, by whom, and a line diff against the version before. `current` says whether the live description is in a version yet, with a diff if not. With blame, every line of the current description names the version that introduced it and who made that version. Use it to see when and by whom a section or tick changed before overwriting or disputing it.",
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        blame: {
          type: 'boolean',
          description: 'Also attribute each current line to the version that introduced it',
        },
      },
      required: ['issue'],
    },
    output_schema: ANY_OBJECT,
    annotations: READ,
    meta: { 'anthropic/maxResultSizeChars': 200_000 },
  },
  {
    name: 'list_issues',
    description:
      'Every ticket matching the filters, in one call: the server pages through Linear to the end, so the answer is the whole set (total, by_state, and one row per ticket under columns). Rows hold identifier, title, state, assignee, delegate and updatedAt; there are no description excerpts, so read a ticket with get_issue before acting on it. More than 2000 matches is refused; narrow with open, state, cycle, project, label, assignee_is_me or delegate_is_me. When a task covers a set, work every row.',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Full-text search term. Omit to list by most recently updated.',
        },
        team: { type: 'string', description: 'Team key, e.g. ENG' },
        state: { type: 'string', description: 'Workflow state name, e.g. "In Progress"' },
        assignee_is_me: { type: 'boolean' },
        delegate_is_me: { type: 'boolean' },
        cycle: {
          type: 'integer',
          minimum: 1,
          description: 'Cycle number within team (list_cycles gives them); needs team',
        },
        project: { type: 'string', description: 'Project name or id' },
        open: { type: 'boolean', description: 'Only tickets not in a completed or canceled state' },
        label: { type: 'string', description: 'Label name, e.g. "planet-ready"' },
      },
    },
    output_schema: LIST_ISSUES_OUTPUT,
    annotations: READ,
    // 2000 rows run to about 260,000 characters.
    meta: { 'anthropic/maxResultSizeChars': 400_000 },
  },
  {
    name: 'whoami',
    description:
      'Who this server acts as: the Linear user or app behind the token. Claims, assignee_is_me and delegate_is_me all mean this identity.',
    input_schema: { type: 'object', properties: {} },
    output_schema: shape({
      id: ['string', 'Linear user id'],
      name: ['string', 'User name'],
      displayName: ['string', 'Display name'],
      app: ['boolean', 'True for an app (agent) identity, false for a person'],
    }),
    annotations: READ,
  },
  {
    name: 'list_teams',
    description:
      'Every team with its key and workflow states in board order. State names are what set_status takes.',
    input_schema: { type: 'object', properties: {} },
    output_schema: ANY_OBJECT,
    annotations: READ,
  },
  {
    name: 'list_cycles',
    description:
      'Cycles, earliest first. Defaults to the active and next cycle. Use a cycle number with list_issues (cycle + team) to see its tickets.',
    input_schema: {
      type: 'object',
      properties: {
        team: { type: 'string', description: 'Team key; omit for every team' },
        when: {
          type: 'string',
          enum: [...CYCLE_WHEN],
          description: 'current (active and next, default), upcoming, past or all',
        },
      },
    },
    output_schema: ANY_OBJECT,
    annotations: READ,
  },
  {
    name: 'list_projects',
    description:
      'Projects with status, lead, teams, dates and progress. Open projects only unless include_closed.',
    input_schema: {
      type: 'object',
      properties: {
        team: { type: 'string', description: 'Team key' },
        include_closed: { type: 'boolean', description: 'Include completed and canceled projects' },
      },
    },
    output_schema: ANY_OBJECT,
    annotations: READ,
  },
  {
    name: 'list_initiatives',
    description:
      'Initiatives with status, owner and target date. Unfinished ones only unless include_closed.',
    input_schema: {
      type: 'object',
      properties: {
        include_closed: { type: 'boolean', description: 'Include completed initiatives' },
      },
    },
    output_schema: ANY_OBJECT,
    annotations: READ,
  },
  {
    name: 'notifications',
    description:
      'Your Linear inbox, newest first, as pointers: ticket, notification type, who did it (agent or person) and when. Excerpt text is left out, so read the ticket with get_issue before acting. Unread only by default; paginated with next_cursor.',
    input_schema: {
      type: 'object',
      properties: {
        unread_only: { type: 'boolean', description: 'Default true' },
        since: {
          type: 'string',
          description: 'Only notifications created on or after this date, e.g. 2026-09-24',
        },
        first: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'How many to return, default 50',
        },
        after: { type: 'string', description: 'next_cursor from the previous call' },
      },
    },
    output_schema: NOTIFICATIONS_OUTPUT,
    annotations: READ,
  },
  {
    name: 'get_principal_notifications',
    description:
      "The inbox of the human this identity acts for — a different person's notifications from notifications, which is this identity's own. Same shape, deliberately a separate tool rather than a parameter, so which inbox you're reading is never ambiguous. Errors if LINEAR_PRINCIPAL_TOKEN isn't configured for this identity, or if it resolves to someone other than LINEAR_PRINCIPAL_ID.",
    input_schema: {
      type: 'object',
      properties: {
        unread_only: { type: 'boolean', description: 'Default true' },
        since: {
          type: 'string',
          description: 'Only notifications created on or after this date, e.g. 2026-09-24',
        },
        first: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'How many to return, default 50',
        },
        after: { type: 'string', description: 'next_cursor from the previous call' },
      },
    },
    output_schema: NOTIFICATIONS_OUTPUT,
    annotations: READ,
  },
  {
    name: 'mark_principal_notifications_read',
    description:
      'Mark notifications in the inbox of the human this identity acts for as read — the write twin of get_principal_notifications, separate from mark_notifications_read so which inbox is written is never ambiguous. Only notifications get_principal_notifications returned in this server can be marked; others are refused per id. Pass ids, or only_agent_actors: true to mark every unread one an agent or integration caused (fleet bookkeeping), optionally only those created before a date. Needs a principal token with write access; a read-only one is refused with what to tell your user.',
    input_schema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Ids from get_principal_notifications',
        },
        only_agent_actors: {
          type: 'boolean',
          description:
            'Mark every unread notification an agent or integration caused, among those get_principal_notifications returned',
        },
        before: {
          type: 'string',
          description:
            'With only_agent_actors: only those created before this date, e.g. 2026-10-02',
        },
      },
    },
    output_schema: ANY_OBJECT,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mark_notifications_read',
    description: 'Mark notifications read once you have handled them. Reports each id separately.',
    input_schema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Ids from notifications',
        },
      },
      required: ['ids'],
    },
    output_schema: ANY_OBJECT,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'claim',
    description:
      'Take a ticket and record the description as it stands, so a later Done check can tell whether it changed underneath you. Sets assignee to you when the ticket is unowned; sets delegate to you when a human owns it and you are an agent (app) identity. Refuses a ticket another agent holds. Claiming again after a change is how you acknowledge the new description.',
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        as: {
          type: 'string',
          enum: ['assignee', 'delegate'],
          description: 'Override the automatic choice',
        },
        take_over: {
          type: 'boolean',
          description:
            'Take the assignment from the person who holds it. Only when they handed it to you; a ticket held by another agent is never taken.',
        },
      },
      required: ['issue'],
    },
    output_schema: ANY_OBJECT,
    annotations: OVERWRITES,
  },
  {
    name: 'check_claim',
    description:
      'Whether the description changed since your claim, with a line diff. Run before opening or merging a PR for the ticket.',
    input_schema: { type: 'object', properties: { issue: ISSUE_ARG }, required: ['issue'] },
    output_schema: ANY_OBJECT,
    annotations: READ,
  },
  {
    name: 'set_state',
    description:
      'Change what the ticket says is true by patching named description sections (Observed, Cause, Fix, Done when, Release note). The description is current state; comments are the log. Pass reconciled_through (a comment id) to record that the description now reflects the thread through that comment, with accounts_for saying how each skipped comment was handled. Tick a Done when item only once its check has run, and cite what showed it after the item text: "- [x] <item> · <evidence>", where evidence is a commit SHA, a PR (#123), a file:line, a link, a CI run, "Observed 2" for a line under Observed, or `command` → result. A merge, a deploy, or being told something shipped is not the check; if nobody has run it, leave it open and say so. Removing or rewording a Done when item, ticked or not, needs descope_reason and descope_risk (unticking it with its text kept, or changing only its citation, does not), and so does rewording an Impact line the ticket already has (writing the first one, or changing only its whitespace, does not); your user is asked to approve it from those two alone, so write them for someone without the ticket open. In Claude Code the call may come back asking you to put a question to your user with AskUserQuestion first; do exactly that, then retry with the sign_off token it gives.',
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        patch: PATCH_SCHEMA,
        base: BASE_ARG,
        reconciled_through: {
          type: 'string',
          description: 'Id of the newest comment the description now reflects',
        },
        descope_risk: {
          type: 'string',
          description:
            'Required with descope_reason: what stops being checked if your user approves, and what could get through because of it; for an Impact rewording, what the ticket stops promising. At most 100 characters; they see it on one line as "If you accept".',
          maxLength: 100,
        },
        descope_reason: {
          type: 'string',
          description:
            'Required when the patch removes or rewords a Done when item, ticked or not, or rewords an existing Impact line: why that check no longer applies, or why the Impact changed. At most 100 characters; your user sees it on one line as "Why the agent wants it", and it is recorded as a comment. Keep the detail in Observed.',
          maxLength: 100,
        },
        sign_off: {
          type: 'string',
          description:
            'The token from a set_state refusal that asked you to put a sign-off question to your user. Retry the same call with it after they answer.',
          pattern: '^[0-9a-f]{12}$',
        },
        accounts_for: {
          type: 'array',
          description:
            'With reconciled_through: for each comment the marker moves past, whether it was folded into this call\'s patch or changes nothing (with a reason). Typed comments that already changed the description count on their own. {comment: "*"} covers every comment not named.',
          items: {
            type: 'object',
            properties: {
              comment: { type: 'string', description: 'Comment id, or * for the rest' },
              how: { type: 'string', enum: ['folded', 'no_state_change'] },
              reason: { type: 'string', description: 'Required for no_state_change' },
            },
            required: ['comment', 'how'],
          },
        },
      },
      required: ['issue', 'base'],
    },
    output_schema: ANY_OBJECT,
    annotations: OVERWRITES,
  },
  {
    name: 'comment',
    description:
      'Post a typed comment. evidence: a finding, optionally with an Observed patch. correction: must carry the description patch that makes the description say the corrected thing. ask: adds an OPEN row to Open questions. answer: must name the row it closes (answers: "Q3") and flips it to ANSWERED with a link. closed_by: this ticket\'s work landed under another ticket; names it (closed_by), sets the Linear relation (relation "duplicate" or "fixed_there") and records it under Fix. Move the state separately with set_status. parent replies in a comment\'s thread. edit replaces the text of a comment you posted here, keeping its header and kind. An @name in body (outside code) becomes a mention that notifies that member; one that names nobody or several is refused with the candidates.',
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        kind: { type: 'string', enum: [...COMMENT_KINDS] },
        body: {
          type: 'string',
          description:
            'Comment text, without a header: the server writes the header from kind and drops a copy typed here. For ask, the first line becomes the question row. @name mentions a member (by handle, full name or first name) and notifies them; wrap an @ that is not a mention in backticks.',
        },
        parent: {
          type: 'string',
          description:
            "Reply in this comment's thread: its id from get_issue, the 8 characters after #comment- in its URL, or the URL",
        },
        edit: {
          type: 'string',
          description:
            'Replace the text of this comment (id, 8-character prefix or URL) instead of posting a new one. Only a comment this identity posted through this server, with the same kind; the header, and any Asking or Description updated line the server added, stay. Takes no patch, answers, ask_to, closed_by, relation or parent.',
        },
        patch: PATCH_SCHEMA,
        base: { ...BASE_ARG, description: `Required with patch. ${BASE_ARG.description}` },
        answers: { type: 'string', description: 'For kind answer: the question id, e.g. Q3' },
        ask_to: {
          type: 'string',
          description:
            'For kind ask: who should answer, as a name, handle or email. One member is written as an @mention that notifies them. A name with no active member (an outside person, a deactivated account, a team, a role) is posted as text, and the comment and its row say nobody was notified. Refused, so retry: a name matching several members, or a name wrapped in a link.',
        },
        closed_by: {
          type: 'string',
          description: 'For kind closed_by: the ticket that carried the work',
        },
        relation: {
          type: 'string',
          enum: ['duplicate', 'fixed_there'],
          description:
            'For kind closed_by: duplicate (same problem) or fixed_there (a different ticket whose change fixed this one)',
        },
        author_label: {
          type: 'string',
          description:
            'Agent name for the comment header, e.g. the model. With a personal API key the header reads "<author_label> via <you>"; with an agent (app) token it defaults to the agent identity.',
        },
      },
      required: ['issue', 'kind', 'body'],
    },
    output_schema: ANY_OBJECT,
    annotations: OVERWRITES,
  },
  {
    name: 'link_slack_thread',
    description:
      "Link a Slack thread to the ticket, as a plain link: Linear's comment sync (its updates posted in the thread, the thread's replies as comments, and its 'comments are synced' message) is off unless sync is true. Pass the permalink of the thread's first message; its query string is dropped, so calling again for the same thread finds the existing link instead of adding a second. With sync, Linear's Slack app must be in the channel to post there.",
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        url: {
          type: 'string',
          description: 'https://<workspace>.slack.com/archives/<channel>/p<16 digits>',
        },
        sync: {
          type: 'boolean',
          description:
            'Default false. true turns on Linear comment sync; a Slack thread syncs with one ticket only.',
        },
      },
      required: ['issue', 'url'],
    },
    output_schema: ANY_OBJECT,
    annotations: { ...ADDS, idempotentHint: true },
  },
  {
    name: 'attach_file',
    description:
      "Upload an image (PNG, JPEG, GIF or WebP) from this server's attach directory and attach it to the ticket, such as a screenshot someone sent. Pass the file's absolute path; anything outside the directories LINEAR_STRICT_ATTACH_DIRS names, or that is not an image, is refused, and the tool is off when that is unset. Attaching the same image again finds the first attachment. Returns markdown that embeds the image, to put in a comment or the description if it should show inline.",
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        path: { type: 'string', description: 'Absolute path of the image file' },
        title: {
          type: 'string',
          description: "The attachment's title. Defaults to the file name.",
        },
      },
      required: ['issue', 'path'],
    },
    output_schema: ANY_OBJECT,
    annotations: { ...ADDS, idempotentHint: true },
  },
  {
    name: 'set_status',
    description:
      'Move a ticket to a workflow state by name. Moving to a completed state (Done) needs a Done when section with every item ticked and cited, any cited PR linked here merged, a linked PR merged into the main branch when any merged at all (link a promotion PR with set_fields link_prs), and your claim, and refuses, returning the diff, if the description changed since you claimed it. Moving a ticket labelled release-note or release-note-selfhost to Merged, Verify or a completed state without a well-formed Release note line returns release_note_missing (write the line with set_state), or is refused where the server sets LINEAR_STRICT_RELEASE_NOTE_GATE=block. This call carries no evidence of its own: write it into the description with set_state first, where this check and any close gate a project hooks onto this tool read it. Moving to a canceled state skips those checks, so it needs reason, which is posted as a comment. A duplicate state needs a duplicate relation first: post comment kind closed_by with relation "duplicate", then set the state. A closed PR titled DO NOT MERGE into the main branch, cited as a deliberate injury that shows a gate going red, passes the merged check and is named in injury_drafts.',
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        state: { type: 'string', description: 'Workflow state name' },
        reason: {
          type: 'string',
          description:
            'Why the work stops. Required for a canceled state, optional otherwise; posted as a comment.',
        },
      },
      required: ['issue', 'state'],
    },
    output_schema: ANY_OBJECT,
    annotations: OVERWRITES_IDEMPOTENT,
  },
  {
    name: 'set_fields',
    description:
      "Change a ticket's fields other than its content: title, priority, assignee or delegate, labels (release_note sets the release-note pair), cycle, project, milestone, parent, due date, estimate, relations to other tickets, linked GitHub pull requests, watchers (add_subscribers, remove_subscribers), and the team (team moves the ticket, keeping its state by name; Linear gives it a new identifier, returned with moved_from). The description changes only through set_state and the workflow state only through set_status. Names are resolved to ids first and the whole call is refused if any is unknown or ambiguous, so nothing is half-applied. Taking a ticket from its current assignee needs take_over; another agent's ticket is refused, and so is one delegated to someone else unless it is assigned to the human this identity acts for (LINEAR_PRINCIPAL_ID): then take_over moves the delegation and a comment records it.",
    input_schema: {
      type: 'object',
      properties: {
        issue: ISSUE_ARG,
        title: { type: 'string' },
        priority: { type: 'integer', description: '0 none, 1 urgent, 2 high, 3 medium, 4 low' },
        assignee: {
          type: ['string', 'null'],
          description: 'Name, display name, email or id, "me", or null to unassign',
        },
        delegate: {
          type: ['string', 'null'],
          description: 'Agent (app) user to delegate to, "me", or null to clear',
        },
        take_over: {
          type: 'boolean',
          description:
            "Required to change a person's assignment to someone else, or to move a delegation off another agent on a ticket assigned to the human you act for",
        },
        add_labels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Label names on the team or workspace. Labels are not created here.',
        },
        remove_labels: { type: 'array', items: { type: 'string' } },
        release_note: {
          type: 'string',
          enum: ['yes', 'none', 'selfhost'],
          description:
            "Whether a visitor to production will notice this once it ships, set as the release-note labels; it decides whether the ticket's Release note line reaches the release notes. selfhost: only people running their own copy notice it. yes: they can do something new, see changed behaviour or copy, stop hitting a bug they could hit, or lose something they used. none: CI, tests, specs, gates, hooks, agent tooling, ticket bookkeeping, refactors, monitoring, team docs, staff-only tools, or a fix for something that never reached production. A flag-gated feature is yes: the note checks the flag when it is drafted.",
        },
        cycle: {
          type: ['integer', 'string', 'null'],
          description: 'Cycle number, "current", "next", or null to remove it from its cycle',
        },
        project: { type: ['string', 'null'], description: 'Project name or id, or null' },
        milestone: {
          type: ['string', 'null'],
          description:
            "Milestone name in the ticket's project (or the project set in this call), or null",
        },
        parent: { type: ['string', 'null'], description: 'Parent issue identifier, or null' },
        due_date: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null' },
        estimate: { type: ['integer', 'null'] },
        related_to: {
          type: 'array',
          items: { type: 'string' },
          description: 'Issue identifiers to mark as related',
        },
        blocks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Issue identifiers this ticket blocks',
        },
        blocked_by: {
          type: 'array',
          items: { type: 'string' },
          description: 'Issue identifiers that block this ticket',
        },
        link_prs: {
          type: 'array',
          items: { type: 'string' },
          description:
            "GitHub pull request URLs to link to this ticket, such as the promotion PR that carried the work to main. Linear's GitHub integration then records where each merged, which the Done gate reads.",
        },
        unrelate: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Issue identifiers whose related relation with this ticket to remove, whichever ticket it was added from. One not related is named in not_found.',
        },
        unlink_prs: {
          type: 'array',
          items: { type: 'string' },
          description:
            'GitHub pull request URLs to unlink from this ticket. One not linked is named in not_found.',
        },
        add_subscribers: {
          type: 'array',
          items: { type: 'string' },
          description:
            'People to add as watchers: name, display name, email or id, or "me". A guest who is not on the ticket\'s team is refused, since they could not open it.',
        },
        remove_subscribers: {
          type: 'array',
          items: { type: 'string' },
          description: 'People to stop watching the ticket',
        },
        team: {
          type: 'string',
          description:
            "Team key to move the ticket to. It keeps its workflow state by name and is refused, listing the target team's states, when that team has none of the name. Labels, cycle, milestone and subscribers resolve against the team, so set them in a second call.",
        },
      },
      required: ['issue'],
    },
    output_schema: ANY_OBJECT,
    annotations: OVERWRITES,
  },
  {
    name: 'find_overlaps',
    description:
      "The open tickets on a team closest to some text, before anything is filed: the same search create_issue runs, so call it first and show the person any that already cover the request. Give title and sections exactly as you will pass them to create_issue: the description is built the same way, and check_id names this result for an hour, so create_issue with overlap_check set to it and the same title and sections judges distinct_from against these tickets. Or give free text, whose first line is read as the title. Linear's semanticSearch ranks them, so most are related only by wording: judge each yourself. method is always search; fallback is set when keyword search stood in for a failing semanticSearch, and says why.",
    input_schema: {
      type: 'object',
      properties: {
        team: { type: 'string', description: 'Team key, e.g. ENG' },
        title: {
          type: 'string',
          description: "The new ticket's title, as create_issue will get it",
        },
        sections: PATCH_SCHEMA,
        text: {
          type: 'string',
          description:
            'Instead of title and sections: what the new work is, a title line, then any detail',
        },
      },
      required: ['team'],
    },
    output_schema: ANY_OBJECT,
    annotations: READ,
  },
  {
    name: 'create_issue',
    description:
      "Create a ticket. Before filing, ask whether the work is part of a ticket that already exists: widening that ticket, or filing under it with parent, keeps one change in one place. A new ticket needs a home, parent or project_id, and ends up in a project: a sub-ticket goes in its parent's, and a parent with no project is refused until it has one. A team with no open projects is exempt, and so is a ticket filed with triage into the team's Triage state. Without a parent, the server finds the team's open tickets closest to this one and refuses until you've placed the work: under one of them (parent), into one of them (widen it and file nothing), or apart from all of them (new_because and distinct_from). The result lists what you filed on this team that no agent has taken up; filing a ticket is not doing the work, so see each into a queue. Its description is built from named sections (Observed, Cause, Fix, Done when), checked the same way set_state checks them. Include a Done when section if the ticket will be closed through set_status. Where the workspace has the release-note label pair, release_note is required, except on the agents' own team, where it defaults to none.",
    input_schema: {
      type: 'object',
      properties: {
        team: { type: 'string', description: 'Team key, e.g. ENG' },
        title: { type: 'string' },
        sections: PATCH_SCHEMA,
        parent: {
          type: 'string',
          description:
            'The ticket this work is part of, identifier or UUID. A sub-ticket skips the check for close open tickets.',
        },
        project_id: {
          type: 'string',
          description: 'The project this ticket belongs to; list_projects gives the ids.',
        },
        new_because: {
          type: 'string',
          description:
            'Why this work is separate from every close open ticket the server named, in one sentence of at most 300 characters. Posted on the new ticket.',
        },
        overlap_check: {
          type: 'string',
          description:
            'The check_id find_overlaps returned for this exact title and description (first line the title, the rest the description as filed). distinct_from is then judged against the tickets that call returned, not a fresh search. Refused if the text differs or the check is over an hour old.',
        },
        distinct_from: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Each close open ticket the server named, by identifier, that this one is separate from.',
        },
        release_note: {
          type: 'string',
          enum: ['yes', 'none', 'selfhost'],
          description:
            "Whether a visitor to production will notice this once it ships; it decides whether the ticket's Release note line reaches the release notes. selfhost: only people running their own copy notice it. A Release note section filed with the ticket sets it too (NONE means none). yes: they can do something new, see changed behaviour or copy, stop hitting a bug they could hit, or lose something they used. none: CI, tests, specs, gates, hooks, agent tooling, ticket bookkeeping, refactors, monitoring, team docs, staff-only tools, or a fix for something that never reached production. A flag-gated feature is yes: the note checks the flag when it is drafted.",
        },
        noticed_by: {
          type: 'string',
          description:
            "Required of an agent filing onto a product team, when the server routes agents' own work to a team of its own: one sentence of at most 300 characters on who notices this once it is done and what changes for them. A reviewer model reads it against the ticket, and the filing is refused, pointing at the agents' team, when it reads as the agents' own work (CI, tests, gates, hooks, agent tooling, ticket bookkeeping). Posted on the new ticket.",
        },
        subscribers: {
          type: 'array',
          items: { type: 'string' },
          description:
            'People to add as watchers once the ticket exists, resolved like set_fields add_subscribers before anything is filed',
        },
        triage: {
          type: 'boolean',
          description:
            "File into the team's Triage state, for a request whose project you can't tell: it then needs no parent or project_id, since whoever triages it gives it one. The check for close open tickets still applies. Refused on a team with triage off.",
        },
      },
      required: ['team', 'title'],
    },
    output_schema: ANY_OBJECT,
    annotations: ADDS,
  },
];

type Args = Record<string, unknown>;

function opt(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '')
    throw new Error(`${key} must be a non-empty string`);
  return value;
}

function req(args: Args, key: string): string {
  const value = opt(args, key);
  if (value === undefined) throw new Error(`${key} is required`);
  return value;
}

/** A description write must say which description it was written against. */
function baseArg(args: Args): string {
  const base = opt(args, 'base');
  if (base === undefined) {
    throw new Error(
      'Nothing was written: base is required. Pass the description_sha from your get_issue read of this ticket, or from your last write to it. It shows the patch was written against the description as it stands now.',
    );
  }
  return base;
}

function relationArg(args: Args): 'duplicate' | 'fixed_there' | undefined {
  const relation = opt(args, 'relation');
  if (relation === undefined || relation === 'duplicate' || relation === 'fixed_there')
    return relation;
  throw new Error('relation must be "duplicate" or "fixed_there"');
}

function commentKindArg(args: Args): CommentKind {
  const kind = req(args, 'kind');
  const known = COMMENT_KINDS.find((candidate) => candidate === kind);
  if (!known) throw new Error(`kind must be one of ${COMMENT_KINDS.join(', ')}`);
  return known;
}

function patches(args: Args, key: string): SectionPatch[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of {section, mode, body}`);
  return value.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`${key}[${index}] must be an object`);
    const { section, mode, body } = item as Args;
    if (typeof section !== 'string' || typeof mode !== 'string' || typeof body !== 'string') {
      throw new Error(`${key}[${index}] needs string section, mode and body`);
    }
    if (mode !== 'replace' && mode !== 'append')
      throw new Error(`${key}[${index}].mode must be "replace" or "append"`);
    return { section, mode, body };
  });
}

function accountsFor(args: Args): Accounting[] {
  const value = args['accounts_for'];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value))
    throw new Error('accounts_for must be a list of {comment, how, reason?}');
  return value.map((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object')
      throw new Error(`accounts_for[${String(index)}] must be an object`);
    const item = entry as Args;
    const how = req(item, 'how');
    if (how !== 'folded' && how !== 'no_state_change')
      throw new Error(`accounts_for[${String(index)}].how must be folded or no_state_change`);
    return { comment: req(item, 'comment'), how, reason: opt(item, 'reason') };
  });
}

function int(args: Args, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value))
    throw new Error(`${key} must be an integer`);
  return value;
}

function bool(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
  return value;
}

function strings(args: Args, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || item.trim() === '')
  ) {
    throw new Error(`${key} must be a list of non-empty strings`);
  }
  return value as string[];
}

/** A value that may be null to clear the field: undefined means leave it alone. */
function clearable<T>(
  args: Args,
  key: string,
  parse: (args: Args, key: string) => T | undefined,
): T | null | undefined {
  if (!(key in args)) return undefined;
  if (args[key] === null) return null;
  return parse(args, key);
}

function cycleArg(args: Args): number | string | null | undefined {
  if (!('cycle' in args)) return undefined;
  const value = args['cycle'];
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (value === 'current' || value === 'next') return value;
  throw new Error('cycle must be a cycle number, "current", "next", or null');
}

function fieldChanges(args: Args): FieldChanges {
  return {
    title: opt(args, 'title'),
    priority: int(args, 'priority'),
    assignee: clearable(args, 'assignee', opt),
    delegate: clearable(args, 'delegate', opt),
    take_over: bool(args, 'take_over'),
    add_labels: strings(args, 'add_labels'),
    remove_labels: strings(args, 'remove_labels'),
    release_note: releaseNoteArg(args['release_note']),
    cycle: cycleArg(args),
    project: clearable(args, 'project', opt),
    milestone: clearable(args, 'milestone', opt),
    parent: clearable(args, 'parent', opt),
    due_date: clearable(args, 'due_date', opt),
    estimate: clearable(args, 'estimate', int),
    related_to: strings(args, 'related_to'),
    blocks: strings(args, 'blocks'),
    blocked_by: strings(args, 'blocked_by'),
    link_prs: strings(args, 'link_prs'),
    unrelate: strings(args, 'unrelate'),
    unlink_prs: strings(args, 'unlink_prs'),
    add_subscribers: strings(args, 'add_subscribers'),
    remove_subscribers: strings(args, 'remove_subscribers'),
    team: opt(args, 'team'),
  };
}

export function strictToolHandlers(
  strict: StrictLinear,
): Record<string, (raw: unknown) => Promise<unknown>> {
  const withArgs =
    (fn: (args: Args) => Promise<unknown>) =>
    (raw: unknown): Promise<unknown> => {
      const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Args) : {};
      return fn(args);
    };

  return {
    get_issue: withArgs((args) => strict.getIssue(req(args, 'issue'))),
    description_history: withArgs((args) =>
      strict.descriptionHistory(req(args, 'issue'), { blame: bool(args, 'blame') }),
    ),
    list_issues: withArgs((args) =>
      strict.listIssues({
        query: opt(args, 'query'),
        team: opt(args, 'team'),
        state: opt(args, 'state'),
        assignee_is_me: bool(args, 'assignee_is_me'),
        delegate_is_me: bool(args, 'delegate_is_me'),
        cycle: int(args, 'cycle'),
        project: opt(args, 'project'),
        open: bool(args, 'open'),
        label: opt(args, 'label'),
      }),
    ),
    whoami: withArgs(() => strict.viewer()),
    list_teams: withArgs(() => strict.workspace.listTeams()),
    list_cycles: withArgs((args) => {
      const when = opt(args, 'when');
      if (when !== undefined && !(CYCLE_WHEN as readonly string[]).includes(when)) {
        throw new Error(`when must be one of ${CYCLE_WHEN.join(', ')}`);
      }
      return strict.workspace.listCycles({
        team: opt(args, 'team'),
        when: when as CycleWhen | undefined,
      });
    }),
    list_projects: withArgs((args) =>
      strict.workspace.listProjects({
        team: opt(args, 'team'),
        include_closed: bool(args, 'include_closed'),
      }),
    ),
    list_initiatives: withArgs((args) =>
      strict.workspace.listInitiatives({ include_closed: bool(args, 'include_closed') }),
    ),
    notifications: withArgs((args) =>
      strict.workspace.notifications({
        unread_only: bool(args, 'unread_only'),
        since: opt(args, 'since'),
        first: int(args, 'first'),
        after: opt(args, 'after'),
      }),
    ),
    get_principal_notifications: withArgs((args) =>
      strict.principalNotifications({
        unread_only: bool(args, 'unread_only'),
        since: opt(args, 'since'),
        first: int(args, 'first'),
        after: opt(args, 'after'),
      }),
    ),
    mark_principal_notifications_read: withArgs((args) => {
      const ids = args['ids'];
      if (
        ids !== undefined &&
        (!Array.isArray(ids) ||
          !ids.every((id): id is string => typeof id === 'string' && id !== ''))
      ) {
        throw new Error('ids must be a list of notification ids from get_principal_notifications');
      }
      return strict.markPrincipalNotificationsRead({
        ids,
        only_agent_actors: bool(args, 'only_agent_actors'),
        before: opt(args, 'before'),
      });
    }),
    mark_notifications_read: withArgs((args) => {
      const ids = args['ids'];
      if (
        !Array.isArray(ids) ||
        !ids.every((id): id is string => typeof id === 'string' && id !== '')
      ) {
        throw new Error('ids must be a list of notification ids from the notifications tool');
      }
      return strict.workspace.markNotificationsRead(ids);
    }),
    claim: withArgs((args) => {
      const as = opt(args, 'as');
      if (as !== undefined && as !== 'assignee' && as !== 'delegate')
        throw new Error('as must be assignee or delegate');
      return strict.claim(req(args, 'issue'), { as, take_over: bool(args, 'take_over') });
    }),
    check_claim: withArgs((args) => strict.checkClaim(req(args, 'issue'))),
    set_state: withArgs((args) =>
      strict.setState(req(args, 'issue'), patches(args, 'patch') ?? [], {
        reconciled_through: opt(args, 'reconciled_through'),
        accounts_for: accountsFor(args),
        descope_reason: opt(args, 'descope_reason'),
        base: baseArg(args),
        descope_risk: opt(args, 'descope_risk'),
        sign_off: opt(args, 'sign_off'),
      }),
    ),
    attach_file: withArgs((args) =>
      strict.attachFile(req(args, 'issue'), req(args, 'path'), opt(args, 'title')),
    ),
    link_slack_thread: withArgs((args) =>
      strict.linkSlackThread(req(args, 'issue'), req(args, 'url'), args['sync'] === true),
    ),
    comment: withArgs((args) => {
      const patch = patches(args, 'patch');
      return strict.comment(req(args, 'issue'), {
        kind: commentKindArg(args),
        body: req(args, 'body'),
        patch,
        base: patch && patch.length > 0 ? baseArg(args) : opt(args, 'base'),
        answers: opt(args, 'answers'),
        ask_to: opt(args, 'ask_to'),
        closed_by: opt(args, 'closed_by'),
        relation: relationArg(args),
        author_label: opt(args, 'author_label'),
        parent: opt(args, 'parent'),
        edit: opt(args, 'edit'),
      });
    }),
    set_status: withArgs((args) =>
      strict.setStatus(req(args, 'issue'), req(args, 'state'), opt(args, 'reason')),
    ),
    set_fields: withArgs((args) => strict.setFields(req(args, 'issue'), fieldChanges(args))),
    find_overlaps: withArgs((args) =>
      strict.findOverlaps(req(args, 'team'), {
        text: opt(args, 'text'),
        title: opt(args, 'title'),
        sections: patches(args, 'sections'),
      }),
    ),
    create_issue: withArgs((args) =>
      strict.createIssue({
        team: req(args, 'team'),
        title: req(args, 'title'),
        sections: patches(args, 'sections'),
        parent: opt(args, 'parent'),
        project_id: opt(args, 'project_id'),
        new_because: opt(args, 'new_because'),
        distinct_from: strings(args, 'distinct_from'),
        overlap_check: opt(args, 'overlap_check'),
        noticed_by: opt(args, 'noticed_by'),
        release_note: releaseNoteArg(args['release_note']),
        subscribers: strings(args, 'subscribers'),
        triage: bool(args, 'triage'),
      }),
    ),
  };
}

/**
 * The tool definitions for a server with or without LINEAR_STRICT_CHECKS_TEAMS: with it, a patch may
 * name Checks. Without it the definitions are exactly strictToolDefinitions.
 */
export function toolDefinitionsFor(checks: boolean): MCPToolDefinition[] {
  if (!checks) return strictToolDefinitions;
  return strictToolDefinitions.map((tool) => {
    const { properties } = tool.input_schema;
    if (!Object.values(properties).includes(PATCH_SCHEMA)) return tool;
    return {
      ...tool,
      input_schema: {
        ...tool.input_schema,
        properties: Object.fromEntries(
          Object.entries(properties).map(([key, value]) => [
            key,
            value === PATCH_SCHEMA ? CHECKS_PATCH_SCHEMA : value,
          ]),
        ),
      },
    };
  });
}
