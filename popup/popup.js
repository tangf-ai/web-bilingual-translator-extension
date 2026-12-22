const status = document.querySelector('#status');
const displayMode = document.querySelector('#display-mode');
let modeChanged = false;

async function readDisplayMode() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:\/\//.test(tab.url)) return;
  const result = await chrome.tabs.sendMessage(tab.id, { type: 'GET_DISPLAY_MODE' });
  const selected = [...displayMode.querySelectorAll('input')].find(input => input.value === result?.mode);
  if (selected && !modeChanged) selected.checked = true;
}

// 捕获旧页面尚未加载内容脚本的情况，首次操作仍走下方补注入路径。
readDisplayMode().catch(() => {});

document.querySelectorAll('[data-mode]').forEach((button) => {
  button.addEventListener('click', () => sendToActiveTab({ type: 'START_TRANSLATION', mode: button.dataset.mode }));
});
document.querySelector('#stop').addEventListener('click', () => sendToActiveTab({ type: 'STOP_TRANSLATION' }));
document.querySelector('#resume').addEventListener('click', () => sendToActiveTab({ type: 'RESUME_TRANSLATION' }));
document.querySelector('#retry').addEventListener('click', () => sendToActiveTab({ type: 'RETRY_FAILED' }));
displayMode.addEventListener('change', event => {
  modeChanged = true;
  sendToActiveTab({ type: 'SET_DISPLAY_MODE', mode: event.target.value });
});
document.querySelector('#options').addEventListener('click', (event) => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});

async function sendToActiveTab(message) {
  status.className = '';
  status.textContent = '处理中…';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:\/\//.test(tab.url)) throw new Error('请打开普通 HTTP 或 HTTPS 网页');
    const target = { tabId: tab.id };
    const [{ result: loaded }] = await chrome.scripting.executeScript({
      target,
      func: () => Boolean(globalThis.webBilingualTranslatorLoaded)
    });
    if (!loaded) {
      await chrome.scripting.insertCSS({ target, files: ['src/content.css'] });
      await chrome.scripting.executeScript({ target, files: ['src/content.js'] });
    }
    const response = await chrome.tabs.sendMessage(tab.id, message);
    if (!response?.ok) throw new Error(response?.error || '网页没有响应');
    status.textContent = message.type === 'SET_DISPLAY_MODE' ? '' : '请查看网页右上角的翻译进度';
  } catch (error) {
    status.className = 'error';
    status.textContent = error.message;
  }
}
