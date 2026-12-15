interface DecidedLogEntry {
  status?: string;
  details?: { decisionStatus?: string };
}

/** A step the person approved has already run, so redoing the run could repeat it (send the email twice).
 *  One that ended in an error counts too: it may have gone out before it failed. */
export function approvedStepRan(logs: readonly DecidedLogEntry[]): boolean {
  return logs.some((entry) => (entry.status === 'completed' || entry.status === 'error') && /^approve/i.test(entry.details?.decisionStatus ?? ''));
}
