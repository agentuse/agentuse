import type { AgentVersionChoice } from '../../../../runner/agent-version';

/** The comment a waiting gate gets when the reviewer picks the new version. */
export const USE_NEW_VERSION_COMMENT = 'The agent was updated. Redo this with the new version.';

export function agentChangeList(changes: string[]): string {
  if (changes.length <= 1) return changes[0] ?? 'the agent';
  return `${changes.slice(0, -1).join(', ')} and ${changes[changes.length - 1]}`;
}

/**
 * Shown when the agent file changed after this run started. A run keeps the
 * version it started with until the reviewer says otherwise.
 *
 * Waiting run: "Use new version" redoes the work with it, as a comment. A gate
 * that can't be sent back that way only says which version the run finishes on.
 * Ended run: picks which version a follow-up uses.
 */
export function AgentUpdateNotice(props: {
  changes: string[];
  mode: 'waiting' | 'ended';
  /** Waiting runs: whether the run can be sent back to redo its work with the new version. */
  canSwitch?: boolean;
  /** Ended runs: the version the next follow-up will use. */
  followUpVersion?: AgentVersionChoice;
  busy?: boolean;
  onUseNew: () => void;
  onKeepOld: () => void;
}) {
  const what = agentChangeList(props.changes);
  const staysOnOld = props.mode === 'waiting' && props.canSwitch === false;
  const usingNew = props.mode === 'ended' && props.followUpVersion === 'latest';
  return (
    <div class="approval-failure is-info agent-update-notice" role="status">
      <div class="approval-failure-copy">
        <span class="approval-failure-title">This agent was updated</span>
        <span>
          Changed: {what}.{' '}
          {staysOnOld
            ? 'This run finishes on the version it started with. The next run uses the new one.'
            : props.mode === 'waiting'
            ? 'This run still uses the version it started with.'
            : usingNew
              ? 'A follow-up here will use the new version. The next scheduled run uses it too.'
              : 'The next run uses the new version. A follow-up here keeps the old one.'}
        </span>
      </div>
      <div class="approval-failure-actions">
        {staysOnOld ? (
          <button type="button" onClick={props.onKeepOld}>OK</button>
        ) : props.mode === 'waiting' ? (
          <>
            <button type="button" disabled={props.busy} onClick={props.onKeepOld}>Keep old</button>
            <button type="button" disabled={props.busy} onClick={props.onUseNew}>Use new version</button>
          </>
        ) : usingNew ? (
          <button type="button" disabled={props.busy} onClick={props.onKeepOld}>Keep old for follow-ups</button>
        ) : (
          <button type="button" disabled={props.busy} onClick={props.onUseNew}>Use new version for follow-ups</button>
        )}
      </div>
    </div>
  );
}
