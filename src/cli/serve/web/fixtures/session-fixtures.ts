import type { ApprovalLogEntry, ApprovalPageInfo } from '../../types';
import type { AnswerBlock } from '../../../../shared/answer-blocks';
import { FIXTURE_SESSION_PREFIX } from '../lib/dev';

/**
 * Canned session pages, one per state the "now" card can be in, so every
 * variant can be opened on demand instead of waiting for a real run to reach
 * it. The session page renders these through the same stream hook and the
 * same components as a real session; only the data source differs.
 *
 * Reached from Settings > Developer (dev builds only) at
 * /sessions/fixture-<id>. Times are relative to page load so "waiting 2h"
 * style copy reads naturally.
 */
export interface SessionFixture {
  /** URL slug after `fixture-`. */
  id: string;
  label: string;
  /** What the page should show; the reviewer's checklist for the card. */
  hint: string;
  /** Raw session status, as the stream's status event carries it. */
  status: string;
  approval: Omit<ApprovalPageInfo, 'logs'>;
  logs: ApprovalLogEntry[];
}

const PROJECT = 'fixtures';
const MODEL = 'anthropic:claude-sonnet-5';
const RESUME_TOKEN = 'fixture-resume-token';
const MINUTE = 60_000;

function agent(id: string, name: string, description: string): ApprovalPageInfo['agent'] {
  // No filePath on purpose: the learnings and revision panels fetch by it and
  // there is no daemon-side session behind a fixture to answer them.
  return { id: `agents/${id}`, name, description, runPath: `agents/${id}.agentuse` };
}

function header(
  id: string,
  sessionStatus: string,
  startedAgo: number,
  extra: Partial<Omit<ApprovalPageInfo, 'logs'>> = {},
): Omit<ApprovalPageInfo, 'logs'> {
  return {
    sessionId: `${FIXTURE_SESSION_PREFIX}${id}`,
    sessionStatus,
    project: PROJECT,
    projectPath: '/fixtures',
    createdAt: Date.now() - startedAgo,
    model: MODEL,
    agent: agent('weekly-digest', 'Weekly Digest', 'Collects the week\'s notable changes and drafts one digest post.'),
    learning: { capture: true, apply: true },
    tokenUsage: {
      input: 184_200,
      cachedInput: 151_000,
      output: 3_420,
      context: { activeTokens: 31_000, contextLimit: 200_000, usagePercentage: 15.5, compacted: false, compactions: 0, updatedAt: Date.now() },
    },
    ...extra,
  };
}

function reasoning(id: string, ago: number, message: string): ApprovalLogEntry {
  return { id, type: 'reasoning', status: 'completed', title: 'Reasoning', message, time: Date.now() - ago };
}

function text(id: string, ago: number, message: string): ApprovalLogEntry {
  return { id, type: 'text', status: 'completed', title: 'Assistant response', message, time: Date.now() - ago };
}

function tool(
  id: string,
  ago: number,
  name: string,
  status: 'completed' | 'running' | 'error',
  intent: string,
  extra: Partial<ApprovalLogEntry> = {},
): ApprovalLogEntry {
  return {
    id,
    type: 'tool',
    tool: name,
    callId: `call_${id}`,
    status,
    title: `${name} ${status}`,
    time: Date.now() - ago,
    details: {
      intent,
      input: JSON.stringify({ query: 'changes since monday', limit: 20 }, null, 2),
      ...(status === 'completed' ? { output: JSON.stringify({ items: 14, took_ms: 812 }, null, 2) } : {}),
      ...(status === 'error' ? { output: 'Error: upstream returned 502 Bad Gateway' } : {}),
    },
    ...extra,
  };
}

/** The spine every fixture shares: a few steps that already happened. */
function warmup(ago: number): ApprovalLogEntry[] {
  return [
    { id: 'learnings', type: 'corrections', title: '6 learnings applied', applied: 6, active: 6, time: Date.now() - ago },
    reasoning('r1', ago - MINUTE, '**Planning the digest**\n\nRead the change feed first, then group by theme.'),
    tool('t1', ago - 2 * MINUTE, 'store_search', 'completed', 'Read the week\'s change feed'),
    tool('t2', ago - 3 * MINUTE, 'tools__bash', 'completed', 'Count changes per theme'),
    reasoning('r2', ago - 4 * MINUTE, '**Three themes stand out**\n\nRelease notes, incidents, and one policy change.'),
  ];
}

const DRAFT = [
  '## Weekly digest, draft',
  '',
  'Three things happened this week worth your time:',
  '',
  '1. **Releases**: two minor versions shipped, one with a breaking flag rename.',
  '2. **Incidents**: one 40-minute outage on the ingest path, root cause a stale cache key.',
  '3. **Policy**: retention for raw logs drops from 90 to 30 days starting next month.',
].join('\n');

function gate(ago: number, extra: Partial<NonNullable<ApprovalLogEntry['details']>> = {}): ApprovalLogEntry {
  return {
    id: 'gate',
    type: 'tool',
    tool: 'await_human',
    callId: 'call_gate',
    status: 'pending',
    title: 'await_human pending',
    time: Date.now() - ago,
    details: {
      resumeToken: RESUME_TOKEN,
      prompt: 'Publish this digest to the team channel?',
      summary: 'Digest covering releases, one incident and the retention change.',
      context: 'Goes to #team-updates, read by about 40 people.',
      risk: 'Posts publicly to the channel and cannot be edited after posting.',
      draft: DRAFT,
      changes: [{ label: 'Post to #team-updates', content: DRAFT }],
      ...extra,
    },
  };
}

/** Every block type, every callout tone and the optional fields, so one page
 *  shows how each one draws. It runs past the 12 blocks a model may send. */
const ALL_BLOCKS: AnswerBlock[] = [
  { type: 'text', title: 'text', body: 'A short paragraph with **emphasis** and a [link](https://example.com).' },
  { type: 'stats', items: [
    { value: '4 of 4', label: 'stats: good tone', change: '+1', tone: 'good' },
    { value: '12%', label: 'stats: was and change', was: '9%', change: '+3 pts' },
    { value: '2', label: 'stats: warn tone', change: 'late', tone: 'warn' },
    { value: '0', label: 'stats: bad tone', change: '-3', tone: 'bad' },
  ] },
  { type: 'bars', title: 'bars', items: [
    { label: 'bars: highlight', value: 820, display: '820 likes', highlight: true },
    { label: 'Facebook', value: 410 },
    { label: 'LinkedIn', value: 120 },
  ] },
  { type: 'items', items: [
    { title: 'items: recommended', text: 'The card marked as the pick.', recommended: true },
    { title: 'items: plain', text: 'A second option without the mark.' },
  ] },
  { type: 'facts', items: [
    { label: 'Account', value: '@lifehackorg on X' },
    { label: 'When', value: 'Tue Nov 24, 9:00 am Vancouver' },
  ] },
  { type: 'timeline', title: 'timeline', items: [
    { text: 'Found the source post', when: '9:02 am' },
    { text: 'Brief approved', when: '9:40 am' },
    { text: 'Scheduled on 4 accounts' },
  ] },
  { type: 'callout', tone: 'info', title: 'callout: info', text: 'Something worth knowing.' },
  { type: 'callout', tone: 'good', title: 'callout: good', text: 'Something that went right.' },
  { type: 'callout', tone: 'warn', title: 'callout: warn', text: 'Something risky to check.' },
  { type: 'callout', tone: 'bad', title: 'callout: bad', text: 'Something blocked or broken.' },
  { type: 'links', items: [
    { label: 'links: with a note', url: 'https://example.com/a', note: 'Opens in a new tab.' },
    { label: 'links: plain', url: 'https://example.com/b' },
  ] },
  { type: 'copy', items: [
    { label: 'copy: label', value: 'test+blocks@stepcase.net' },
    { value: 'bf5c183a-2d41-4f7e-9c1a-6a0e1b7d5e02' },
  ] },
  { type: 'table', title: 'table', columns: ['Account', 'When', 'Post ID'], rows: [
    ['X @lifehackorg', 'Tue Nov 24, 9:00 am', 'bf5c183a'],
    ['LinkedIn page LifeHack', 'Thu Nov 26, 1:00 pm', 'b0a889a6'],
  ] },
  {
    type: 'diff',
    title: 'diff',
    before: 'Hi Sam,\n\nThanks for writing in. Refunds are open for 14 days after you buy, so yours has closed.\n\nBest,\nLifeHack Support',
    after: 'Hi Sam,\n\nThanks for writing in. Refunds are open for 30 days after you buy, so yours is still open and I have sent it back to your card.\n\nIt can take up to 5 working days to show.\n\nBest,\nLifeHack Support',
    note: 'diff: note, for why the text changed.',
  },
];

export function buildSessionFixtures(): SessionFixture[] {
  return [
    {
      id: 'wrapping-up', label: 'Wrapping up', hint: 'Budget notice delivered; current work can finish safely.',
      status: 'running',
      approval: header('wrapping-up', 'running', 4 * MINUTE, {
        executionBudget: { configuredMs: 5 * MINUTE, elapsedMs: 4 * MINUTE, effectiveMs: 5 * MINUTE, noticeDeliveredAt: Date.now() - 1000 },
      }),
      logs: warmup(4 * MINUTE),
    },
    {
      id: 'wrapped-up-incomplete', label: 'Wrapped up incomplete', hint: 'An ordinary incomplete response before the hard deadline.',
      status: 'error',
      approval: header('wrapped-up-incomplete', 'error', 5 * MINUTE, {
        errorCode: 'INCOMPLETE', errorMessage: 'Verified the primary claim; the secondary comparison remains unchecked.',
        executionBudget: { configuredMs: 5 * MINUTE, elapsedMs: 4.5 * MINUTE, effectiveMs: 5 * MINUTE, noticeDeliveredAt: Date.now() - MINUTE, wrappedUpAt: Date.now() - 30_000 },
      }),
      logs: warmup(5 * MINUTE),
    },
    {
      id: 'working',
      label: 'Working',
      hint: 'Spinner in the head, the running step as the focus, three recent steps under it, transcript folded, Stop in the bar.',
      status: 'running',
      approval: header('working', 'running', 6 * MINUTE),
      logs: [
        ...warmup(6 * MINUTE),
        tool('t3', 40_000, 'store_search', 'completed', 'Pull incident timeline'),
        tool('t4', 8_000, 'tools__fetch', 'running', 'Fetch the release notes page'),
      ],
    },
    {
      id: 'decision',
      label: 'Decision needed',
      hint: 'Gate card as the focus with approve / reject / comment, transcript folded, no result block.',
      status: 'waiting',
      approval: header('decision', 'suspended', 25 * MINUTE, {
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() + 3 * 60 * MINUTE,
        suspendedAt: Date.now() - 12 * MINUTE,
        timing: { running: false, calculatedAt: Date.now(), wallMs: 25 * MINUTE, activeMs: 9 * MINUTE, approvalMs: 12 * MINUTE, approvalCount: 1 },
      }),
      logs: [
        ...warmup(25 * MINUTE),
        text('a1', 14 * MINUTE, 'Draft ready. Asking for approval before posting.'),
        gate(12 * MINUTE),
      ],
    },
    {
      id: 'decision-options',
      label: 'Decision, pick one',
      hint: 'Same gate, but with three options and a recommended pick; approve waits for a choice when none is recommended.',
      status: 'waiting',
      approval: header('decision-options', 'suspended', 25 * MINUTE, {
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() + 3 * 60 * MINUTE,
        suspendedAt: Date.now() - 5 * MINUTE,
        options: [
          { id: 'short', label: 'Short version', description: 'Three bullets, no detail.' },
          { id: 'full', label: 'Full digest', description: 'Bullets plus the incident timeline.', recommended: true },
          { id: 'skip', label: 'Skip this week', description: 'Nothing worth a post.' },
        ],
      }),
      logs: [
        ...warmup(25 * MINUTE),
        gate(5 * MINUTE, {
          prompt: 'Which version should go out?',
          options: [
            { id: 'short', label: 'Short version', description: 'Three bullets, no detail.' },
            { id: 'full', label: 'Full digest', description: 'Bullets plus the incident timeline.', recommended: true },
            { id: 'skip', label: 'Skip this week', description: 'Nothing worth a post.' },
          ],
        }),
      ],
    },
    {
      id: 'result',
      label: 'Result',
      hint: 'Green Result head, headline and body from report_complete, recorded metric chips, tiles under it, transcript open.',
      status: 'completed',
      approval: header('result', 'completed', 40 * MINUTE, {
        timing: { running: false, calculatedAt: Date.now(), wallMs: 11 * MINUTE, activeMs: 9 * MINUTE, approvalMs: 2 * MINUTE, approvalCount: 1 },
      }),
      logs: [
        ...warmup(40 * MINUTE),
        {
          ...gate(33 * MINUTE),
          status: 'completed',
          title: 'await_human approved',
          details: { prompt: 'Publish this digest to the team channel?', draft: DRAFT, decisionStatus: 'approved', decisionReviewer: 'leon' },
        },
        tool('t5', 31 * MINUTE, 'tools__post_message', 'completed', 'Post the digest to #team-updates'),
        {
          ...tool('m1', 30 * MINUTE, 'tools__record_metric', 'completed', 'Record the post'),
          details: {
            intent: 'Record the post',
            input: JSON.stringify({ metric: 'digests_posted', count: 1 }),
            output: JSON.stringify({ success: true, metric: 'digests_posted' }),
          },
        },
        {
          ...tool('done', 29 * MINUTE, 'report_complete', 'completed', 'Report the digest as posted'),
          details: {
            intent: 'Report the digest as posted',
            input: JSON.stringify({ headline: 'Posted the weekly digest to #team-updates' }),
            output: 'Recorded and delivered.',
            runOutcome: {
              kind: 'complete',
              headline: 'Posted the weekly digest to #team-updates',
              body: [
                'Covered two releases, one incident and the retention change.',
                '',
                '| Theme | Items |',
                '|---|---|',
                '| Releases | 2 |',
                '| Incidents | 1 |',
                '| Policy | 1 |',
              ].join('\n'),
            },
          },
        },
      ],
    },
    {
      id: 'result-blocks',
      label: 'Result, at-a-glance blocks',
      hint: 'Report drawn from blocks: stat tiles, a schedule table and one warning, with the short Markdown note under them.',
      status: 'completed',
      approval: header('result-blocks', 'completed', 40 * MINUTE, {
        timing: { running: false, calculatedAt: Date.now(), wallMs: 11 * MINUTE, activeMs: 9 * MINUTE, approvalMs: 2 * MINUTE, approvalCount: 1 },
      }),
      logs: [
        ...warmup(40 * MINUTE),
        {
          ...tool('done', 29 * MINUTE, 'report_outcome', 'completed', 'Report the image as scheduled'),
          details: {
            intent: 'Report the image as scheduled',
            input: JSON.stringify({ status: 'complete', headline: 'Scheduled the "Resting, or hiding?" image on all 4 accounts' }),
            output: 'Recorded and delivered.',
            runOutcome: {
              kind: 'complete',
              headline: 'Scheduled the "Resting, or hiding?" image on all 4 accounts',
              blocks: [
                { type: 'stats', items: [
                  { value: '4 of 4', label: 'accounts queued and checked', tone: 'good' },
                  { value: 'Nov 24', label: 'first post goes out' },
                  { value: '1', label: 'approval used (plan rebuilt)' },
                ] },
                { type: 'table', title: 'Schedule', columns: ['Account', 'When (Vancouver)', 'Post ID'], rows: [
                  ['X @lifehackorg (2-post thread)', 'Tue Nov 24, 9:00 am', 'bf5c183a'],
                  ['LinkedIn page LifeHack', 'Thu Nov 26, 1:00 pm', 'b0a889a6'],
                  ['Facebook LifeHack', 'Sat Nov 28, 4:00 pm', 'f7f75f38'],
                  ['Instagram lifehackorg', 'Sat Nov 28, 4:00 pm', '2611d1bf'],
                ] },
                { type: 'callout', tone: 'warn', title: 'X can post a missed job late', text: 'The queue cannot drop a job after its slot passes, so check X on Tuesday if the Mac was asleep.' },
              ],
              body: 'The LinkedIn time in the earlier plan had already passed, so the plan was rebuilt with the same image and caption.',
            },
          },
        },
      ],
    },
    {
      id: 'all-blocks',
      label: 'Every block type',
      hint: 'One report using every at-a-glance block, each callout tone and the optional fields, to check how each one draws.',
      status: 'completed',
      approval: header('all-blocks', 'completed', 40 * MINUTE, {
        timing: { running: false, calculatedAt: Date.now(), wallMs: 11 * MINUTE, activeMs: 9 * MINUTE, approvalMs: 0, approvalCount: 0 },
      }),
      logs: [
        ...warmup(40 * MINUTE),
        {
          ...tool('done', 29 * MINUTE, 'report_outcome', 'completed', 'Report every block type'),
          details: {
            intent: 'Report every block type',
            input: JSON.stringify({ status: 'complete', headline: 'Every block type, in one report' }),
            output: 'Recorded and delivered.',
            runOutcome: {
              kind: 'complete',
              headline: 'Every block type, in one report',
              blocks: ALL_BLOCKS,
            },
          },
        },
      ],
    },
    {
      id: 'decision-artifact',
      label: 'Decision, saved work',
      hint: 'Gate that says what each answer does and what to check first, then one button that opens the work; notes stay folded.',
      status: 'waiting',
      approval: header('decision-artifact', 'suspended', 25 * MINUTE, {
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() + 3 * 60 * MINUTE,
        suspendedAt: Date.now() - 6 * MINUTE,
      }),
      logs: [
        ...warmup(25 * MINUTE),
        {
          ...gate(6 * MINUTE),
          details: {
            resumeToken: RESUME_TOKEN,
            prompt: 'Is the weekly digest "Two releases and one outage" ready?',
            onApprove: 'It is locked and waits for Friday. Nobody else sees it yet, and you get one more yes or no before it is sent.',
            onReject: 'This week goes out without a digest.',
            checkFirst: 'The outage paragraph. It names the team that caused it.',
            artifactPaths: ['drafts/weekly-digest.md'],
            artifactTitle: 'Read the digest',
            context: 'Built from 14 changes. Tone matches last week.',
          },
        },
      ],
    },
    {
      id: 'decision-blocks',
      label: 'Decision, at-a-glance blocks',
      hint: 'Older gate without the "If you approve" lines: facts and stats under the question, before the reply and the original it answers.',
      status: 'waiting',
      approval: header('decision-blocks', 'suspended', 25 * MINUTE, {
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() + 3 * 60 * MINUTE,
        suspendedAt: Date.now() - 6 * MINUTE,
      }),
      logs: [
        ...warmup(25 * MINUTE),
        {
          ...gate(6 * MINUTE),
          details: {
          resumeToken: RESUME_TOKEN,
          prompt: 'Post this reply from @leonho to Luke Kwan\'s approval-fatigue question?',
          risk: 'Posts publicly from @leonho and cannot be edited.',
          blocks: [
            { type: 'facts', items: [
              { label: 'Account', value: '@leonho on X' },
              { label: 'When', value: 'Right after approval' },
              { label: 'Length', value: '241 of 280 characters, no link' },
            ] },
            { type: 'stats', items: [
              { value: '3 of 10', label: 'replies left in today\'s budget' },
              { value: '1.33', label: 'avg engagement for this reply style', change: 'best', tone: 'good' },
            ] },
          ],
          reference: { label: 'Replying to', author: 'Luke Kwan', url: 'https://x.com/example/status/1', excerpt: 'Every agent tool I try ends up asking me to approve 40 things a day. At some point I just click yes on all of them. How is that safer?' },
          changes: [{ label: 'Reply on X from @leonho, right after approval', content: 'The fix is fewer, better asks: one gate per real-world action, with the facts on the card so the yes takes five seconds, and everything reversible just runs.' }],
          },
        },
      ],
    },
    {
      id: 'error',
      label: 'Needs attention',
      hint: 'Red head, the failure text as the focus, the failed step under it, tiles, Discard in the menu.',
      status: 'error',
      approval: header('error', 'error', 50 * MINUTE, {
        errorCode: 'TOOL_ERROR',
        errorMessage: 'tools__fetch failed twice in a row: upstream returned 502 Bad Gateway.',
        timing: { running: false, calculatedAt: Date.now(), wallMs: 7 * MINUTE, activeMs: 7 * MINUTE, approvalMs: 0, approvalCount: 0 },
      }),
      logs: [
        ...warmup(50 * MINUTE),
        tool('t6', 44 * MINUTE, 'tools__fetch', 'error', 'Fetch the release notes page'),
        tool('t7', 43 * MINUTE, 'tools__fetch', 'error', 'Retry the release notes page'),
        {
          id: 'session-error',
          type: 'session',
          status: 'error',
          title: 'Session failed',
          time: Date.now() - 43 * MINUTE,
          details: { errorMessage: 'tools__fetch failed twice in a row: upstream returned 502 Bad Gateway.' },
        },
      ],
    },
    {
      id: 'incomplete',
      label: 'Incomplete',
      hint: 'Error head with the agent\'s own reason via report_incomplete; the partial outcome shows in the result slot below the failure.',
      status: 'error',
      approval: header('incomplete', 'error', 50 * MINUTE, {
        errorCode: 'INCOMPLETE',
        errorMessage: 'The change feed was empty for the week, so there is nothing to digest.',
        timing: { running: false, calculatedAt: Date.now(), wallMs: 3 * MINUTE, activeMs: 3 * MINUTE, approvalMs: 0, approvalCount: 0 },
      }),
      logs: [
        ...warmup(50 * MINUTE),
        {
          ...tool('done', 47 * MINUTE, 'report_incomplete', 'completed', 'Report the run incomplete'),
          details: {
            intent: 'Report the run incomplete',
            input: JSON.stringify({ reason: 'The change feed was empty for the week.' }),
            output: 'Recorded: this run will end marked incomplete.',
            runOutcome: { kind: 'incomplete', headline: 'The change feed was empty for the week, so there is nothing to digest.', body: 'Checked the feed twice, ten minutes apart. Both reads returned zero items.' },
          },
        },
      ],
    },
    {
      id: 'agent-updated',
      label: 'Waiting, agent updated since',
      hint: 'Gate card with an info notice above the buttons: what changed, Keep old and Use new version.',
      status: 'waiting',
      approval: header('agent-updated', 'suspended', 25 * MINUTE, {
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() + 3 * 60 * MINUTE,
        suspendedAt: Date.now() - 12 * MINUTE,
        agentUpdate: { changes: ['the instructions', 'judge rules'], version: 'fixture' },
      }),
      logs: [
        ...warmup(25 * MINUTE),
        text('a1', 14 * MINUTE, 'Draft ready. Asking for approval before posting.'),
        gate(12 * MINUTE),
      ],
    },
    {
      id: 'agent-updated-ended',
      label: 'Ended, agent updated since',
      hint: 'Ended run: notice above the follow-up box says the next run uses the new version, with a button to use it for follow-ups here.',
      status: 'completed',
      approval: header('agent-updated-ended', 'completed', 30 * MINUTE, {
        // A file path makes the ended run continuable, which is where the
        // notice sits. The learnings panel's fetch for it fails quietly.
        agent: { ...agent('weekly-digest', 'Weekly Digest', 'Collects the week\'s notable changes and drafts one digest post.'), filePath: '/fixtures/agents/weekly-digest.agentuse' },
        agentUpdate: { changes: ['the instructions'], version: 'fixture' },
        timing: { running: false, calculatedAt: Date.now(), wallMs: 4 * MINUTE, activeMs: 4 * MINUTE, approvalMs: 0, approvalCount: 0 },
      }),
      logs: [
        ...warmup(30 * MINUTE),
        text('a2', 26 * MINUTE, DRAFT),
      ],
    },
    {
      id: 'chat-message',
      label: 'Waiting again after a message from Claude Code',
      hint: 'Round-two gate. The earlier gate reads "Message from Claude Code" instead of a reviewer decision.',
      status: 'waiting',
      approval: header('chat-message', 'suspended', 25 * MINUTE, {
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() + 3 * 60 * MINUTE,
        suspendedAt: Date.now() - 2 * MINUTE,
      }),
      logs: [
        ...warmup(25 * MINUTE),
        {
          ...gate(12 * MINUTE),
          id: 'gate-1',
          callId: 'call_gate_1',
          status: 'completed',
          title: 'await_human commented',
          details: { prompt: 'Publish this digest to the team channel?', draft: DRAFT, decisionStatus: 'comment', decisionComment: 'Cut it to the incident only. Leon wants one item this week.', decisionReviewer: 'Claude Code', decisionFromChat: true },
        },
        text('a3', 4 * MINUTE, 'Cut the digest to the incident only, as asked.'),
        gate(2 * MINUTE),
      ],
    },
    {
      id: 'change-redo',
      label: 'Waiting again after your change',
      hint: 'Round-two gate with the "What should change?" box in place of Comment, and above it "Keep this change every time?" with Just this one and Every time. Every time shows the rule before it saves.',
      status: 'waiting',
      approval: header('change-redo', 'suspended', 25 * MINUTE, {
        agent: { ...agent('weekly-digest', 'Weekly Digest', 'Collects the week\'s notable changes and drafts one digest post.'), filePath: '/fixtures/agents/weekly-digest.agentuse' },
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() + 3 * 60 * MINUTE,
        suspendedAt: Date.now() - 2 * MINUTE,
      }),
      logs: [
        ...warmup(25 * MINUTE),
        {
          ...gate(12 * MINUTE),
          id: 'gate-1',
          callId: 'call_gate_1',
          status: 'completed',
          title: 'await_human commented',
          details: { prompt: 'Publish this digest to the team channel?', draft: DRAFT, decisionStatus: 'comment', decisionComment: 'Lead with the incident, then the releases.', decisionReviewer: 'web' },
        },
        text('a3', 4 * MINUTE, 'Moved the incident to the top, as asked.'),
        gate(2 * MINUTE),
      ],
    },
    {
      id: 'ended-sent',
      label: 'Ended after an approved post went out',
      hint: 'Ended card. The box asks "What should change next time?" and says the run already acted. Sending opens the rule preview for the next run; nothing is re-run.',
      status: 'completed',
      approval: header('ended-sent', 'completed', 40 * MINUTE, {
        approvedStepRan: true,
        agent: { ...agent('weekly-digest', 'Weekly Digest', 'Collects the week\'s notable changes and drafts one digest post.'), filePath: '/fixtures/agents/weekly-digest.agentuse' },
      }),
      logs: [
        ...warmup(40 * MINUTE),
        {
          ...gate(30 * MINUTE),
          status: 'completed',
          title: 'await_human approved',
          details: { prompt: 'Publish this digest to the team channel?', draft: DRAFT, decisionStatus: 'approved', decisionReviewer: 'web' },
        },
        text('a3', 5 * MINUTE, 'Posted the digest to #team-updates.'),
      ],
    },
    {
      id: 'failed-run',
      label: 'Failed before anything went out',
      hint: 'Error card. Under the box: "Nothing that needed your OK was sent." with Try again and Fix the agent.',
      status: 'error',
      approval: header('failed-run', 'error', 20 * MINUTE, {
        agent: { ...agent('weekly-digest', 'Weekly Digest', 'Collects the week\'s notable changes and drafts one digest post.'), filePath: '/fixtures/agents/weekly-digest.agentuse' },
        errorCode: 'TOOL_ERROR',
        errorMessage: 'GitHub returned 401 Bad credentials while listing merged pull requests.',
      }),
      logs: [
        ...warmup(20 * MINUTE),
      ],
    },
    {
      id: 'failed-after-sent',
      label: 'Failed after an approved post went out',
      hint: 'Error card. Under the box: "A step you approved ran before this failed, so it may have gone out." with Fix the agent only; no Try again. The box asks what should change next time.',
      status: 'error',
      approval: header('failed-after-sent', 'error', 40 * MINUTE, {
        approvedStepRan: true,
        agent: { ...agent('weekly-digest', 'Weekly Digest', 'Collects the week\'s notable changes and drafts one digest post.'), filePath: '/fixtures/agents/weekly-digest.agentuse' },
        errorCode: 'TOOL_ERROR',
        errorMessage: 'Slack returned 500 while pinning the digest.',
      }),
      logs: [
        ...warmup(40 * MINUTE),
        {
          ...gate(30 * MINUTE),
          status: 'completed',
          title: 'await_human approved',
          details: { prompt: 'Publish this digest to the team channel?', draft: DRAFT, decisionStatus: 'approved', decisionReviewer: 'web' },
        },
        text('a3', 5 * MINUTE, 'Posted the digest to #team-updates.'),
      ],
    },
    {
      id: 'expired',
      label: 'Expired gate',
      hint: 'Idle card labelled Paused with the expiry note; the old gate stays in the transcript without buttons.',
      status: 'waiting',
      approval: header('expired', 'suspended', 26 * 60 * MINUTE, {
        approvalKind: 'await_human',
        currentResumeToken: RESUME_TOKEN,
        expiresAt: Date.now() - 2 * 60 * MINUTE,
        suspendedAt: Date.now() - 25 * 60 * MINUTE,
      }),
      logs: [
        ...warmup(26 * 60 * MINUTE),
        gate(25 * 60 * MINUTE),
      ],
    },
    {
      id: 'ended-empty',
      label: 'Ended, nothing to show',
      hint: 'Idle card labelled Ended with the fallback note: a run that stopped before producing anything.',
      status: 'completed',
      approval: header('ended-empty', 'completed', 10 * MINUTE),
      logs: [],
    },
    {
      id: 'child-suspended',
      label: 'Sub-agent, paused at the parent\'s gate',
      hint: 'View-only overlay: "Paused for the parent\'s decision", the view-only meta, and an Open-the-parent button. No approve buttons here.',
      status: 'waiting',
      approval: header('child-suspended', 'suspended', 30 * MINUTE, {
        agent: agent('digest-writer', 'Digest Writer', 'Writes the digest body from the grouped changes.'),
        viewOnly: true,
        parentSessionId: `${FIXTURE_SESSION_PREFIX}decision`,
        parentAgentName: 'Weekly Digest',
        parentHref: `/sessions/${FIXTURE_SESSION_PREFIX}decision`,
        additionalInstruction: 'Write the digest for the three themes listed. Keep it under 200 words.',
        approvalKind: 'await_human',
        suspendedAt: Date.now() - 12 * MINUTE,
        timing: { running: false, calculatedAt: Date.now(), wallMs: 30 * MINUTE, activeMs: 6 * MINUTE, approvalMs: 12 * MINUTE, approvalCount: 1 },
      }),
      logs: [
        ...warmup(30 * MINUTE),
        gate(12 * MINUTE),
      ],
    },
    {
      id: 'child-result',
      label: 'Sub-agent, finished',
      hint: 'Result card with the view-only meta and an Open-parent button under the tiles.',
      status: 'completed',
      approval: header('child-result', 'completed', 30 * MINUTE, {
        agent: agent('digest-writer', 'Digest Writer', 'Writes the digest body from the grouped changes.'),
        viewOnly: true,
        parentSessionId: `${FIXTURE_SESSION_PREFIX}result`,
        parentAgentName: 'Weekly Digest',
        parentHref: `/sessions/${FIXTURE_SESSION_PREFIX}result`,
        timing: { running: false, calculatedAt: Date.now(), wallMs: 4 * MINUTE, activeMs: 4 * MINUTE, approvalMs: 0, approvalCount: 0 },
      }),
      logs: [
        ...warmup(30 * MINUTE),
        text('a2', 26 * MINUTE, DRAFT),
      ],
    },
  ];
}

export function sessionFixture(sessionId: string): SessionFixture | undefined {
  if (!sessionId.startsWith(FIXTURE_SESSION_PREFIX)) return undefined;
  const id = sessionId.slice(FIXTURE_SESSION_PREFIX.length);
  return buildSessionFixtures().find((fixture) => fixture.id === id);
}
