/**
 * What "Clear history" may remove. Running downloads and finished files that still have to be
 * saved are never part of the history.
 */
export function splitHistory(jobs) {
  const finished = [];
  const resumable = [];
  for (const j of jobs) {
    if (j.status !== 'complete' && j.status !== 'error' && j.status !== 'cancelled') continue;
    // The companion keeps partial files of these on disk, and removing the entry deletes them
    if (j.canRetry && j.status !== 'complete') resumable.push(j.jobId);
    else finished.push(j.jobId);
  }
  return { finished, resumable };
}
