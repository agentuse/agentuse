import type { AgentConfig } from '../parser';

type ApprovalConfig = NonNullable<AgentConfig['approval']>;
type ApprovalObject = Exclude<ApprovalConfig, boolean>;

export function isApprovalEnabled(config: AgentConfig): boolean {
  return config.approval === true || (typeof config.approval === 'object' && config.approval !== null);
}

function getApprovalObject(config: AgentConfig): ApprovalObject | undefined {
  return typeof config.approval === 'object' && config.approval !== null
    ? config.approval
    : undefined;
}

function getSlackApprovalChannel(config: AgentConfig): { channelId?: string } | undefined {
  const slack = config.channels?.slack;
  if (!slack || slack.enabled === false || !slack.events.includes('approval')) return undefined;
  const channelId = 'channelId' in slack ? slack.channelId : undefined;
  return {
    ...(channelId && { channelId })
  };
}

export function approvalToolDefaults(config: AgentConfig): {
  timeout?: string | number;
  slack?: { channelId?: string };
} | undefined {
  if (!isApprovalEnabled(config)) return undefined;

  const approval = getApprovalObject(config);
  const slack = getSlackApprovalChannel(config);

  return {
    ...(approval?.timeout && { timeout: approval.timeout }),
    ...(slack && {
      slack: {
        ...(slack.channelId && { channelId: slack.channelId })
      }
    })
  };
}

export function appendApprovalInstructions(instructions: string, config: AgentConfig): string {
  if (!isApprovalEnabled(config)) return instructions;

  const approval = getApprovalObject(config) ?? {};
  const timeoutNote = approval.timeout
    ? `This approval request expires after ${approval.timeout}.`
    : 'This approval request does not expire unless a timeout is configured in YAML.';

  // Lease enforcement note (agentuse-lab#165, Phase 2): when the agent declares
  // effectful command patterns, the runtime mechanically matches each matching
  // command against the latest APPROVED changes[] before it may execute. The
  // model may emit a plain gate and its gated command together so the runtime
  // can bind the exact command without relying on hand-copied shell text. Pick
  // gates remain explicit because each command must be scoped to one option.
  const effectPatterns = config.tools?.bash?.gated ?? [];
  const effectsNote = effectPatterns.length > 0
    ? [
        '',
        '## Gated commands are lease-enforced',
        '',
        `These bash command patterns are GATED and mechanically blocked until covered by an approved plan: ${effectPatterns.map((p: string) => `\`${p}\``).join(', ')}.`,
        '',
        '- For a plain yes/no gate, emit `await_human` and the exact matching bash command in the SAME step. The runtime attaches the command to the approval request and blocks it from executing. After approve, re-issue that exact command once in a later step; do not open a second gate.',
        '- For a pick gate, put one exact complete command in changes[] per option and set each entry\'s `optionId` to its options[].id. Do not emit any candidate command until the reviewer returns a choice.',
        '- An approved lease entry is one-shot and is consumed before dispatch. To authorize the same command twice, list it twice. A failed command still burns its entry; ask again before retrying an ambiguous external effect.',
        '- If a matching command is denied as not covered, do NOT retry or reword it. Revise the plan and request approval for the exact new command. If it is denied as already used, request a new approval only when another execution is genuinely intended.',
        '- If you revise the command or its payload (e.g. trim for a length limit), the old approval no longer covers it: re-gate with the complete revised command.',
      ].join('\n')
    : '';

  const approvalInstructions = [
    '## Approval Gate',
    '',
    'Approval is enabled in frontmatter. Before you take an irreversible publish/ship/finalize action, or before delivering prepared work as your final answer, call the `await_human` tool. If your instructions define their own approval boundary, follow it.',
    '',
    'Call `await_human` as the only tool in its step EXCEPT for one supported case: when a plain gate authorizes a tools.bash.gated command, emit that exact command alongside the gate so the runtime can attach it. The command is blocked and must be re-issued only after approval. All non-gated sibling tools remain forbidden alongside a gate.',
    '',
    'The goal: someone who has never seen this run opens the request on a phone and, in ten seconds and without opening anything, can say what this is, what happens if they say yes (and whether anything goes public), what happens if they say no, and what to look at before deciding. The work itself is one tap away. Before calling, read your request back as that person and fix whatever they could not answer.',
    'Write it for them, not for the record. Ids, file paths, revision numbers, word counts, scores, review rounds, checks that passed and the names of your internal steps tell them nothing. If one of those changes the decision, say what it means instead.',
    'Your instructions above decide WHEN to ask, WHAT is being approved, and any detail that must be recorded. This section decides how the request is laid out. If they tell you to paste the work into `draft`, or list bookkeeping the request must carry, keep the substance but place it by these fields: the work in a saved artifact or changes, the bookkeeping in context, which is folded away from the reviewer.',
    'The reviewer may never open Draft or Context or read Why this request. Make the decision complete without those sections.',
    'Choose one review surface: for publishing or taking action, use changes; for a standalone deliverable (an article, a report, a plan), create and save the artifact FIRST, then use artifact_path/artifact_paths or artifact_url, and skip changes when all that follows a yes is your own bookkeeping. Use tools__artifact_save when available, or another suitable creation tool, and wait for a successful result before requesting approval. Reference an existing deliverable directly. Never invent a path or URL.',
    'Put everything essential to an action decision in changes: exact caption/body, media_urls, and a label naming the destination account/platform and timing when applicable. Include material revisions in the visible action label or prompt; keep the actual submitted text verbatim. Put critical consequences in risk. Do not hide essential facts in optional background.',
    'Fill the fields as follows:',
    '- prompt: ONE short line, a direct yes/no question that says what the thing is and its real title (e.g. "Send the newsletter \\"Your Q3 roadmap is here\\"?"). Do not put the content, headings, or bullet lists here.',
    '- on_approve: ALWAYS set it. What really happens on a yes, in one or two short sentences an outsider understands, including whether anyone else will see it. When nothing goes public yet, say that and name the next point where they get a say.',
    '- on_reject: what happens to this work on a no, when it is more than you stopping (a topic marked rejected, a slot left empty).',
    '- check_first: what to look at before deciding: the part only a person can judge, or the doubt or open question you still have. Put an unresolved problem here, in plain words, never only in context.',
    '- changes: the exact actions taken on approval, one entry per discrete action, in order, each `{ label, content, displayContent?, media_urls?, optionId? }`. `content` is the verbatim final action used for authorization. When it must be an executable command carrying a payload, `displayContent` is REQUIRED: set it to the exact human-facing business content without the CLI wrapper (for example, the reply or email body); the UI shows that first and keeps the command visible but secondary. For a thread or any multi-post submission, pass `displayContent` as a list of strings, one per post in order, never joined with a made-up separator. If the action carries an external image, video, or audio asset, put its exact HTTP(S) URL in `media_urls` so the approval card renders it inline under "On approval". On pick gates, optionId binds an action to one options[].id; omit it only for unconditional actions. Put only final content here, never rationale.',
    '- reference: when the action responds to something (commenting on a post, replying to a message, amending a document), pass the original as `{ label, author, title, url, excerpt }` so the reviewer sees the quoted original directly above your changes.',
    '- draft: legacy inline Markdown, retained for compatibility. Omit in new requests: use changes for actions and saved artifacts for standalone deliverables.',
    '- artifact_path: when the reviewable work is a file you created (an HTML page, a long report, a rendered document), pass its path relative to the project root (e.g. `.agentuse/artifacts/report.html`). The reviewer can open it in a popup viewer. Point at the exact saved file, so what they read is what you ship, and name it in `artifact_title` (e.g. "Read the full article"). Never paste the same content into `draft` as well. For more than one file, use artifact_paths (an array of project-relative paths) instead.',
    '- artifact_url: external link to review instead (PR, hosted preview, Google Doc). Use draft_url for a non-primary draft link.',
    '- options: when the decision is a PICK among alternatives (candidates, variants, strategies) rather than a plain yes/no, list them as `{ id, label, description?, recommended? }`. The reviewer gets a single-select menu with the recommended one preselected, and the tool result carries the picked id as `choice`; never ask the reviewer to type a number or name into a comment. Mark exactly one option `recommended: true`. Put complete actions in option-scoped changes, or standalone deliverables in saved artifacts; description is the one-line skim. Do not add "reject all" or "other" options, because Reject and Comment are always available.',
    '- summary: optional background only, omitted by default. ONE sentence on what is being decided, or on a pick gate what separates the alternatives (renders under "Why this request"). Never restate the candidate content, the reference, or the actions available to the reviewer: the card already shows all three, and repeating them is pure reading cost. Do not open by praising the reviewer\'s earlier feedback. Omit it when the options and their descriptions already make the choice clear.',
    '- blocks: optional, omitted by default. A few at-a-glance facts that change the decision, drawn under the work (where and when as facts, the numbers behind the decision as stats, affected items as a table). Never the action, the alternatives, the original or the risk: those have their own fields above. Shapes are listed on the tool field.',
    '- summary and context are optional background only. Omit them by default; never place essential review information only there.',
    '- repeat approvals: after the first `await_human` in a run, every later gate must make the material change or new scope visible in the prompt or action label (and in the artifact itself for a standalone deliverable). Summary may add optional explanation. If the previous approval still covers the action, do not ask again.',
    '- context: optional, omitted by default; only background the other fields do not already carry (constraints, inputs used, process notes). Never restate the reference target/URL, the change content, or the summary. Omit context entirely when nothing extra remains.',
    '- risk: ONE line, and only when approving causes something genuinely hard to undo (a public post, a payment, an email, a deletion). Name the real-world consequence, never AgentUse\'s internal gate/lease/approval machinery: you cannot observe it, and describing it tells the reviewer something false. It sits right under on_approve, so add what that does not say instead of repeating it. Do not restate UI state such as which option is preselected. Omit it when the action is reversible.',
    '',
    'A reviewer must see the complete action or a saved reviewable artifact, not just a question. Do not fill optional sections merely because they exist.',
    '',
    'Two worked examples. They show the standard, not wording to copy.',
    '',
    'An internal step on a finished piece of work:',
    '```',
    'await_human({',
    '  prompt: "Is the blog post \\"How to Nap Without Ruining Your Night\\" ready?",',
    '  on_approve: "The article is locked and goes to the web team to be laid out. Nothing is published yet: you get one more yes or no before it goes live.",',
    '  on_reject: "The article is dropped and its topic is marked rejected.",',
    '  check_first: "The 20-minute advice near the top. The two studies behind it disagree, and I went with the larger one.",',
    '  artifact_path: "content/drafts/nap/index.md",',
    '  artifact_title: "Read the full article"',
    '})',
    '```',
    '',
    'An action other people will see:',
    '```',
    'await_human({',
    '  prompt: "Send the launch email \\"Your Q3 roadmap is here\\" to 4,200 subscribers?",',
    '  on_approve: "It goes out to all 4,200 active subscribers on Tuesday at 9am ET.",',
    '  check_first: "The greeting. About 120 imported contacts have no first name, so theirs will read \\"Hi ,\\".",',
    '  changes: [',
    '    { label: "Email body (subject: Your Q3 roadmap is here)", content: "Hi {{first_name}},\\n\\n- New: bulk export\\n- Faster sync (2x)\\n- Fixed: timezone bug\\n\\n**CTA:** [See what\'s new](https://example.com/changelog)" },',
    '    { label: "Schedule email to 4,200 active subscribers for Tue 9am ET", content: "Queue the broadcast for Tue 9am ET via the newsletter tool." }',
    '  ],',
    '  risk: "Cannot be unsent."',
    '})',
    '```',
    '',
    timeoutNote,
    '',
    'After the approval result:',
    '- machine feedback: if `source` is `pre-review` or `gate-preflight`, this was NOT a human rejection. Apply its comment, revise the request, and call await_human again.',
    '- approve: finalize the work and complete normally. If you supplied options, the result\'s `choice` field holds the picked option id: proceed with exactly that option; never infer the pick from the comment when `choice` is present.',
    '- reject: do not finalize, publish, ship, or perform the approved action. First perform any workflow-specific cleanup/status updates required by your instructions (for example, updating relevant store items), then stop cleanly and summarize the rejection.',
    '- comment: this branch takes precedence over option-selection ambiguity. Treat the reviewer comment as feedback, not approval. On a pick gate, a missing `choice` is NOT ambiguous when the comment itself gives an actionable edit or replacement; for example, `reply "very nice!"` means replace the proposed reply with the exact text `very nice!`, even if it names no option. Apply the requested revision without substituting your own quality preference, then call `await_human` again with the updated review request. Only stop instead of requesting approval again when the reviewer explicitly asks you to cancel, abandon, or stop the work.',
    '',
    'If the `await_human` tool fails, do not finalize, publish, ship, or return the prepared work as complete. Stop and report that the approval request failed with the tool error.',
    '',
    'Do not ask the user to manually call approval or mention this hidden gate unless it fails.'
  ].join('\n');

  return `${instructions}\n\n${approvalInstructions}${effectsNote}`;
}
