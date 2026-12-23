/** The "Companion found - Connect" banner. Returns a function to call after every health check. */
export function setupConnectCompanion({ box, text, button, onConnected, showToast }) {
  const idleText = text.textContent;
  let waiting = false;

  const finish = (result) => {
    if (!waiting) return;
    waiting = false;
    button.disabled = false;
    text.textContent = result?.ok ? idleText : result?.error || idleText;
    if (result?.ok) {
      showToast('Companion connected');
      onConnected();
    }
  };

  button.addEventListener('click', () => {
    waiting = true;
    button.disabled = true;
    text.textContent = 'Choose Yes in the window that just opened.';
    chrome.runtime.sendMessage({ type: 'UI_PAIR_COMPANION' }).then(finish, () => finish(null));
  });

  return function refresh(health) {
    box.classList.toggle('hidden', Boolean(health?.online) || !health?.authRequired);
  };
}
