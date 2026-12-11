interface DecidedLogEntry {
  status?: string;
  details?: { decisionStatus?: string };
}

/** A step the person approved has already run, so redoing the run could repeat it (send the email twice). */
export function approvedStepRan(logs: readonly DecidedLogEntry[]): boolean {
  return logs.some((entry) => entry.status === 'completed' && /^approve/i.test(entry.details?.decisionStatus ?? ''));
}
