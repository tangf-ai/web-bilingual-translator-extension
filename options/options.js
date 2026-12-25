import { defaults, apiAddress, serviceSource, DEFAULT_SYSTEM_PROMPT, normalizePreload } from '../src/settings.js';

const form = document.querySelector('#settings-form');
const status = document.querySelector('#status');
const shortcutHint = document.querySelector('#shortcut-hint');
const shortcutKeys = ['translatePage', 'toggleDisplayMode'];
const modifierKeys = ['CONTROL', 'META', 'ALT', 'SHIFT'];
const textFields = ['baseUrl', 'model', 'sourceLanguage', 'targetLanguage', 'quickTranslateLanguage', 'systemPrompt', 'translationStyle', 'glossary', 'excludeSelectors'];
const modelStatus = document.querySelector('#model-test-status');
const modelList = document.querySelector('#model-list');
const modelButtons = [...document.querySelectorAll('.model-actions button')];
const consentCheckbox = form.elements.consentGiven;
const revokeConsentButton = document.querySelector('#revoke-consent');
const apiKeyHint = document.querySelector('#api-key-storage-hint');
let confirmedSource = '';
let shortcutState = cloneShortcuts(defaults.shortcuts);
let recordingKey = null;
let shortcutDraftChanged = false;
let formRevision = 0;
let savedKeySource = '';

const sectionLinks = [...document.querySelectorAll('nav a')];
const sections = sectionLinks.map(link => document.querySelector(link.hash));
function updateNavigation() {
  const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
  const current = sections.filter(section => section.getBoundingClientRect().top <= 130).pop() || sections[0];
  for (const link of sectionLinks) {
    const active = atEnd ? link === sectionLinks[sectionLinks.length - 1] : link.hash === `#${current.id}`;
    if (active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('scroll', updateNavigation, { passive: true });
window.addEventListener('resize', updateNavigation);
updateNavigation();

loadSettings().catch(() => setStatus('读取设置失败，请重新加载扩展', 'error'));
void showCommandBindings();
window.addEventListener('focus', showCommandBindings);
document.querySelector('#manage-commands').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

async function showCommandBindings() {
  const output = document.querySelector('#command-bindings');
  try {
    const commands = await chrome.commands.getAll();
    const shortcut = name => commands.find(command => command.name === name)?.shortcut || '未绑定';
    output.textContent = `翻译或关闭当前网页：${shortcut('translate-page')}　切换显示模式：${shortcut('toggle-display-mode')}`;
  } catch {
    output.textContent = '无法读取快捷键，请在 Chrome 中查看。';
  }
}

async function send(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.error || '操作失败，请重新加载扩展');
  return result;
}

function updateKeyHint() {
  apiKeyHint.textContent = savedKeySource && savedKeySource === serviceSource(form.elements.baseUrl.value)
    ? '当前地址已保存加密密钥，留空沿用。重启浏览器或重载扩展后仍会保留。'
    : '请为当前地址输入密钥。密钥会加密保存在本机，重启浏览器或重载扩展后无需重新输入。';
}

async function loadSettings() {
  const { settings, hasKey } = await send({ type: 'GET_SETTINGS' });
  for (const field of textFields) form.elements[field].value = settings[field] ?? defaults[field];
  form.elements.apiKey.value = '';
  const source = serviceSource(settings.baseUrl);
  savedKeySource = hasKey ? source : '';
  updateKeyHint();
  confirmedSource = '';
  consentCheckbox.checked = !!source && settings.consentGiven === true && settings.consentBaseUrl === source;
  form.elements.preserveFormatting.checked = settings.preserveFormatting !== false;
  form.elements.quickTranslateEnabled.checked = settings.quickTranslateEnabled !== false;
  form.elements.autoTranslateOnScroll.checked = settings.autoTranslateOnScroll === true;
  form.elements.preloadViewports.value = normalizePreload(settings.preloadViewports);
  form.elements.forceShortcutCapture.checked = settings.forceShortcutCapture === true;
  form.elements.skipShortParagraphs.value = normalizeShortParagraphs(settings.skipShortParagraphs);
  shortcutState = normalizeShortcuts(settings.shortcuts);
  shortcutDraftChanged = false;
  renderShortcuts();
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (recordingKey) {
    setStatus('请先完成快捷键录制，或按 Esc 取消录制后再保存', 'error');
    return;
  }
  clearStatus();
  const revision = formRevision;
  try {
    const settings = readFormValues();
    validateSettings(settings);
    const source = serviceSource(settings.baseUrl);
    const apiKey = form.elements.apiKey.value.trim();
    await send({ type: 'SAVE_SETTINGS', settings, apiKey, confirmed: confirmedSource === source });
    if (apiKey === form.elements.apiKey.value.trim()) form.elements.apiKey.value = '';
    if (apiKey) savedKeySource = source;
    else if (savedKeySource !== source) savedKeySource = '';
    updateKeyHint();
    if (revision !== formRevision) return;
    confirmedSource = '';
    shortcutDraftChanged = false;
    setStatus('已保存', 'success');
  } catch (error) {
    if (revision !== formRevision) return;
    setStatus(`保存失败：${error.message}`, 'error');
  }
});

form.addEventListener('input', clearStatus);
form.addEventListener('change', clearStatus);
form.addEventListener('invalid', clearStatus, true);

document.querySelector('#reset').addEventListener('click', async () => {
  if (!confirm('恢复所有翻译设置和网页内快捷键的默认值？')) return;
  clearStatus();
  shortcutDraftChanged = false;
  finishRecording('');
  try {
    await send({ type: 'RESET_SETTINGS' });
    clearModelResults();
    await loadSettings();
    setStatus('已恢复默认设置', 'success');
  } catch {
    setStatus('恢复失败，请重试', 'error');
  }
});

async function revokeConsent() {
  consentCheckbox.checked = false;
  confirmedSource = '';
  clearModelResults();
  try {
    await send({ type: 'REVOKE_CONSENT' });
    setStatus('已撤回同意，停止新请求', 'success');
  } catch {
    setStatus('撤回失败，请重试', 'error');
  }
}

revokeConsentButton.addEventListener('click', revokeConsent);
consentCheckbox.addEventListener('change', () => {
  if (!consentCheckbox.checked) return revokeConsent();
  confirmedSource = serviceSource(form.elements.baseUrl.value);
  if (!confirmedSource) {
    consentCheckbox.checked = false;
    modelStatus.textContent = '请先填写有效的服务地址';
    modelStatus.className = 'hint error';
  }
});

function clearModelResults() {
  modelList.replaceChildren(new Option('请先拉取模型列表', ''));
  modelList.disabled = true;
  modelStatus.textContent = '';
}

form.elements.baseUrl.addEventListener('input', () => {
  // 编辑地址会取消勾选，同时停止已打开网页对旧地址的请求。
  if (consentCheckbox.checked) void revokeConsent();
  form.elements.apiKey.value = '';
  updateKeyHint();
  clearModelResults();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (confirmedSource) return;
  if (changes.consentGiven?.newValue === false ||
      (changes.consentBaseUrl && changes.consentBaseUrl.newValue !== serviceSource(form.elements.baseUrl.value))) {
    consentCheckbox.checked = false;
    confirmedSource = '';
    clearModelResults();
  }
});

document.querySelectorAll('.shortcut-recorder').forEach(button => {
  button.addEventListener('click', () => beginRecording(button.dataset.shortcut, button));
});

document.addEventListener('keydown', event => {
  if (!recordingKey) return;
  event.preventDefault();
  event.stopPropagation();
  clearStatus();
  if (event.key === 'Escape') {
    finishRecording('已取消录制，快捷键未修改');
    return;
  }
  const shortcut = shortcutFromEvent(event);
  if (modifierKeys.includes(shortcut.key)) {
    shortcutHint.textContent = '请按住 Ctrl/Command 或 Alt，再按主键。按 Esc 取消。';
    shortcutHint.className = 'hint';
    return;
  }
  const error = validateShortcut(shortcut, recordingKey, shortcutState);
  if (error) {
    shortcutHint.textContent = error;
    shortcutHint.className = 'hint error';
    return;
  }
  shortcutState[recordingKey] = shortcut;
  shortcutDraftChanged = true;
  finishRecording(`已录制 ${formatShortcut(shortcut)}`);
});

function beginRecording(key, button) {
  clearStatus();
  renderShortcuts();
  recordingKey = key;
  // 录制期间提交时优先提示完成或取消，避免必填项提示遮住录制状态。
  form.noValidate = true;
  button.classList.add('recording');
  button.textContent = '请按组合键（Esc 取消）';
  shortcutHint.textContent = '正在录制。先按 Ctrl/Command 或 Alt，再按主键完成。按 Esc 取消。';
  shortcutHint.className = 'hint';
}

function finishRecording(message) {
  recordingKey = null;
  form.noValidate = false;
  renderShortcuts();
  shortcutHint.textContent = message;
  shortcutHint.className = 'hint';
  if (shortcutDraftChanged) setStatus('尚未保存，请点击「保存设置」');
}

function renderShortcuts() {
  shortcutKeys.forEach(key => {
    const output = document.querySelector(`[data-shortcut-output="${key}"]`);
    const button = document.querySelector(`[data-shortcut="${key}"]`);
    button.classList.remove('recording');
    output.textContent = formatShortcut(shortcutState[key]);
    button.textContent = shortcutState[key].key ? '重新录制' : '点击录制';
  });
}

function setStatus(text = '', className = '') {
  status.textContent = text;
  status.className = className;
}

function clearStatus() {
  // 保存回调只应更新提交时的那一版表单。
  formRevision++;
  setStatus();
}

function readFormValues() {
  return {
    baseUrl: form.elements.baseUrl.value.trim(),
    consentGiven: consentCheckbox.checked,
    model: form.elements.model.value.trim(),
    sourceLanguage: form.elements.sourceLanguage.value.trim() || defaults.sourceLanguage,
    targetLanguage: form.elements.targetLanguage.value.trim(),
    systemPrompt: form.elements.systemPrompt.value.trim() || DEFAULT_SYSTEM_PROMPT,
    translationStyle: form.elements.translationStyle.value,
    preserveFormatting: form.elements.preserveFormatting.checked,
    quickTranslateEnabled: form.elements.quickTranslateEnabled.checked,
    quickTranslateLanguage: form.elements.quickTranslateLanguage.value.trim(),
    autoTranslateOnScroll: form.elements.autoTranslateOnScroll.checked,
    preloadViewports: normalizePreload(form.elements.preloadViewports.valueAsNumber),
    skipShortParagraphs: normalizeShortParagraphs(form.elements.skipShortParagraphs.value),
    excludeSelectors: form.elements.excludeSelectors.value.trim(),
    glossary: form.elements.glossary.value.trim(),
    forceShortcutCapture: form.elements.forceShortcutCapture.checked,
    shortcuts: cloneShortcuts(shortcutState)
  };
}

document.querySelector('#list-models').addEventListener('click', () => runModelAction('LIST_MODELS'));
document.querySelector('#test-connection').addEventListener('click', () => runModelAction('LIST_MODELS', true));
document.querySelector('#test-translation').addEventListener('click', () => runModelAction('TEST_TRANSLATION'));
modelList.addEventListener('change', () => {
  if (modelList.value) form.elements.model.value = modelList.value;
});

async function runModelAction(type, connectionOnly = false) {
  if (modelButtons.some(button => button.disabled)) return;
  modelButtons.forEach(button => { button.disabled = true; });
  if (type === 'LIST_MODELS') modelList.disabled = true;
  modelStatus.textContent = type === 'LIST_MODELS' && !connectionOnly ? '正在拉取模型列表…' : '正在测试…';
  modelStatus.className = 'hint';
  try {
    const values = readFormValues();
    if (!values.baseUrl) throw new Error('请填写 Base URL');
    if (!values.consentGiven) throw new Error('请先勾选并保存发送同意');
    if (form.elements.apiKey.value || confirmedSource) throw new Error('请先保存密钥和发送同意');
    const response = await send({ type, settings: { baseUrl: values.baseUrl, model: values.model } });
    if (!consentCheckbox.checked || form.elements.baseUrl.value.trim() !== values.baseUrl) return;
    if (type === 'LIST_MODELS') {
      const models = response.models || [];
      modelList.replaceChildren(new Option(models.length ? '请选择模型' : '未找到模型', ''));
      models.forEach(id => modelList.append(new Option(id, id)));
      modelList.disabled = models.length === 0;
      modelStatus.textContent = connectionOnly ? `连接成功，模型数量：${models.length}` : `拉取成功，共 ${models.length} 个模型`;
    } else {
      modelStatus.textContent = '测试翻译成功，响应符合 JSON 字符串数组格式（1 项）';
    }
    modelStatus.className = 'hint success';
  } catch (error) {
    if (type === 'LIST_MODELS') modelList.disabled = modelList.options.length <= 1;
    modelStatus.textContent = `失败：${error.message}`;
    modelStatus.className = 'hint error';
  } finally {
    modelButtons.forEach(button => { button.disabled = false; });
  }
}

function validateSettings(values) {
  if (!values.targetLanguage) throw new Error('请填写目标语言');
  if (values.quickTranslateEnabled && !values.quickTranslateLanguage) throw new Error('请填写划词翻译目标语言');
  if (values.quickTranslateLanguage.length > 40) throw new Error('划词翻译目标语言不能超过 40 个字符');
  apiAddress(values.baseUrl);
  if (!['faithful', 'natural', 'concise'].includes(values.translationStyle)) throw new Error('翻译风格无效');
  shortcutKeys.forEach(key => {
    const error = validateShortcut(values.shortcuts[key], key, values.shortcuts);
    if (error) throw new Error(error);
  });
}

function shortcutFromEvent(event) {
  return {
    primary: event.ctrlKey || event.metaKey,
    alt: event.altKey,
    shift: event.shiftKey,
    key: normalizeKey(event.key)
  };
}

function validateShortcut(shortcut, key, all) {
  if (!shortcut.key && !shortcut.primary && !shortcut.alt && !shortcut.shift) return '';
  if (!shortcut.key || modifierKeys.includes(shortcut.key)) return '快捷键需要一个字母、数字、功能键或方向键';
  if (!shortcut.primary && !shortcut.alt) return '必须包含 Ctrl/Command 或 Alt 修饰键，避免占用普通输入';
  if (shortcut.key.length === 1 && !/^[A-Z0-9]$/.test(shortcut.key)) return '只支持字母和数字作为普通按键';
  const canonical = canonicalShortcut(shortcut);
  const conflict = shortcutKeys.find(other => other !== key && canonicalShortcut(all[other]) === canonical);
  if (conflict) return `快捷键与“${conflict === 'translatePage' ? '翻译或关闭当前网页' : '切换显示模式'}”冲突`;
  return '';
}

function canonicalShortcut(shortcut) {
  return `${shortcut.primary ? 'CTRL+' : ''}${shortcut.alt ? 'ALT+' : ''}${shortcut.shift ? 'SHIFT+' : ''}${shortcut.key}`;
}

function formatShortcut(shortcut) {
  if (!shortcut?.key) return '未设置';
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const primary = isMac ? '⌘' : 'Ctrl';
  const parts = [];
  if (shortcut.primary) parts.push(primary);
  if (shortcut.alt) parts.push(isMac ? '⌥' : 'Alt');
  if (shortcut.shift) parts.push(isMac ? '⇧' : 'Shift');
  parts.push(shortcut.key);
  return parts.join(isMac ? '' : '+');
}

function normalizeKey(key) {
  if (key === ' ') return 'SPACE';
  if (key.startsWith('Arrow')) return key.slice(5).toUpperCase();
  if (/^F\d{1,2}$/.test(key)) return key.toUpperCase();
  return key.length === 1 ? key.toUpperCase() : key.toUpperCase();
}

function normalizeShortcuts(value) {
  const result = cloneShortcuts(defaults.shortcuts);
  shortcutKeys.forEach(key => {
    const source = value?.[key];
    if (source && typeof source === 'object' && source.key) result[key] = { primary: !!source.primary, alt: !!source.alt, shift: !!source.shift, key: normalizeKey(source.key) };
    else if (typeof source === 'string') result[key] = parseLegacyShortcut(source) || result[key];
  });
  return result;
}

function parseLegacyShortcut(value) {
  const parts = value.split('+').map(part => part.trim().toUpperCase());
  const key = parts.pop();
  return key ? { primary: parts.includes('CTRL') || parts.includes('COMMAND') || parts.includes('CMD'), alt: parts.includes('ALT'), shift: parts.includes('SHIFT'), key: normalizeKey(key) } : null;
}

function normalizeShortParagraphs(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(500, Math.round(number))) : defaults.skipShortParagraphs;
}

function cloneShortcuts(value) {
  return JSON.parse(JSON.stringify(value));
}
