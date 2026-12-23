import test from 'node:test';
import assert from 'node:assert/strict';
import { splitHistory } from '../src/core/jobHistory.js';

test('splitHistory never offers running or unsaved downloads for clearing, and separates resumable ones', () => {
  const jobs = [
    { jobId: 'run', status: 'downloading' },
    { jobId: 'paused', status: 'paused' },
    { jobId: 'unsaved', status: 'ready', canSaveAgain: true },
    { jobId: 'done', status: 'complete', canRetry: true },
    { jobId: 'failed', status: 'error' },
    { jobId: 'failedResumable', status: 'error', canRetry: true },
    { jobId: 'cancelledResumable', status: 'cancelled', canRetry: true },
  ];
  assert.deepEqual(splitHistory(jobs), {
    finished: ['done', 'failed'],
    resumable: ['failedResumable', 'cancelledResumable'],
  });
  assert.deepEqual(splitHistory([]), { finished: [], resumable: [] });
});
