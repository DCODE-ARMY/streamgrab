import { splitHistory } from '../core/jobHistory.js';

/**
 * Wires a "Clear history" button. Asks first only when unfinished downloads would lose their
 * partial files.
 */
export function setupClearHistory({ button, confirmBox, getJobs, onCleared, showToast }) {
  const hideConfirm = () => {
    confirmBox.classList.add('hidden');
    confirmBox.replaceChildren();
  };

  const clear = async (includeResumable) => {
    hideConfirm();
    const res = await chrome.runtime
      .sendMessage({ type: 'UI_CLEAR_HISTORY', includeResumable })
      .catch(() => null);
    if (!res?.ok) return showToast('Could not clear the history');
    onCleared(res.jobs);
    showToast('History cleared. Your saved videos were not touched.');
  };

  const addButton = (row, label, className, onClick) => {
    const b = document.createElement('button');
    b.className = `btn btn-sm ${className}`.trim();
    b.textContent = label;
    b.addEventListener('click', onClick);
    row.appendChild(b);
  };

  button.addEventListener('click', () => {
    const { finished, resumable } = splitHistory(getJobs());
    if (resumable.length === 0) return clear(false);

    const text = document.createElement('div');
    text.textContent = resumable.length === 1
      ? '1 unfinished download can still be resumed. Clearing it deletes its partial file.'
      : `${resumable.length} unfinished downloads can still be resumed. Clearing them deletes their partial files.`;
    const row = document.createElement('div');
    row.className = 'confirm-actions';
    if (finished.length > 0) addButton(row, 'Keep unfinished', 'btn-primary', () => clear(false));
    addButton(row, 'Clear everything', 'btn-danger', () => clear(true));
    addButton(row, 'Cancel', '', hideConfirm);
    confirmBox.replaceChildren(text, row);
    confirmBox.classList.remove('hidden');
  });

  /** Call after every job list change. */
  return function refresh() {
    const { finished, resumable } = splitHistory(getJobs());
    button.disabled = finished.length + resumable.length === 0;
    if (resumable.length === 0) hideConfirm();
  };
}
