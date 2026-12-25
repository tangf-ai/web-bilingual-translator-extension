import { defaults, apiAddress, serviceSource, DEFAULT_SYSTEM_PROMPT, normalizePreload } from './settings.js';
import { sealApiKey, openApiKey, isVaultBoundTo, clearKeyVault } from './key-vault.js';

const VAULT_KEY = 'apiKeyVault';

// 仅向内容脚本发送提取、滚动和快捷键配置。
const contentDefaults = {
  autoTranslateOnScroll: defaults.autoTranslateOnScroll,
  preloadViewports: defaults.preloadViewports,
  skipShortParagraphs: defaults.skipShortParagraphs,
  excludeSelectors: defaults.excludeSelectors,
  preserveFormatting: defaults.preserveFormatting,
  quickTranslateEnabled: defaults.quickTranslateEnabled,
  quickTranslateLanguage: defaults.quickTranslateLanguage,
  forceShortcutCapture: defaults.forceShortcutCapture,
  shortcuts: defaults.shortcuts
};

// 只有设置页能保存连接，所有写操作（包括旧版本升级）按顺序执行。
const optionsUrl = chrome.runtime.getURL('options/options.html');
let writes = initializeStorage();

async function initializeStorage() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await migrateLegacyApiKey();
}

// 把旧版本 storage.local / storage.session 中的明文密钥迁入加密存储。
async function migrateLegacyApiKey() {
  const [local, session] = await Promise.all([
    chrome.storage.local.get(['apiKey', 'baseUrl', VAULT_KEY]),
    chrome.storage.session.get(['apiKey', 'apiKeyBaseUrl'])
  ]);
  const hasLegacyPlaintext = 'apiKey' in local || 'apiKey' in session || 'apiKeyBaseUrl' in session;
  if (!hasLegacyPlaintext) return;
  const source = serviceSource(local.baseUrl);
  let existingUsable = false;
  if (isVaultBoundTo(local[VAULT_KEY], source)) {
    try {
      await openApiKey(local[VAULT_KEY], source);
      existingUsable = true;
    } catch {
      existingUsable = false;
    }
  }
  const legacyKey = session.apiKey && session.apiKeyBaseUrl === source && source
    ? session.apiKey
    : (local.apiKey && source ? local.apiKey : '');
  if (!existingUsable && legacyKey) {
    try {
      await chrome.storage.local.set({ [VAULT_KEY]: await sealApiKey(legacyKey, source) });
    } catch (error) {
      // 保留旧数据以便下次重试，避免迁移失败直接丢密钥。
      console.warn('无法迁移旧版 API Key', error);
      return;
    }
  }
  if ('apiKey' in local) await chrome.storage.local.remove('apiKey');
  await chrome.storage.session.remove(['apiKey', 'apiKeyBaseUrl']);
}

function hasConsent(settings) {
  return settings.consentGiven === true && !!settings.consentBaseUrl &&
    settings.consentBaseUrl === serviceSource(settings.baseUrl);
}

async function updateSettings(message) {
  if (message.type === 'REVOKE_CONSENT') {
    await chrome.storage.local.set({ consentGiven: false, consentBaseUrl: '' });
    return;
  }
  if (message.type === 'RESET_SETTINGS') {
    await chrome.storage.local.set({ ...defaults, [VAULT_KEY]: null });
    await chrome.storage.local.remove('apiKey');
    await chrome.storage.session.remove(['apiKey', 'apiKeyBaseUrl']);
    await clearKeyVault();
    return;
  }
  const { settings, apiKey } = message;
  const { source } = apiAddress(settings.baseUrl);
  const current = await chrome.storage.local.get({ ...defaults, [VAULT_KEY]: null });
  const currentVault = current[VAULT_KEY];
  if (settings.consentGiven && !message.confirmed &&
      (!hasConsent(current) || current.consentBaseUrl !== source)) {
    throw new Error('请重新勾选发送同意并保存');
  }
  const values = Object.fromEntries(Object.entries(settings).filter(([key]) => Object.hasOwn(defaults, key)));
  const update = { ...values, consentBaseUrl: settings.consentGiven ? source : '' };
  let resetKeyMaterial = false;
  if (apiKey) {
    // 密钥密文与设置同批写入 storage.local，并通过 source 绑定当前服务地址。
    update[VAULT_KEY] = await sealApiKey(apiKey, source);
  } else if (source !== serviceSource(current.baseUrl)) {
    update[VAULT_KEY] = null;
    resetKeyMaterial = isVaultBoundTo(currentVault, serviceSource(current.baseUrl));
  }
  await chrome.storage.local.set(update);
  await chrome.storage.local.remove('apiKey');
  await chrome.storage.session.remove(['apiKey', 'apiKeyBaseUrl']);
  if (resetKeyMaterial) await clearKeyVault();
}

async function readSettings() {
  await writes;
  const [settings, vaultResult] = await Promise.all([
    chrome.storage.local.get(defaults), chrome.storage.local.get(VAULT_KEY)
  ]);
  const hasKey = await hasAvailableKey(vaultResult[VAULT_KEY], serviceSource(settings.baseUrl));
  return { settings, hasKey };
}

async function hasAvailableKey(vault, source) {
  if (!isVaultBoundTo(vault, source)) return false;
  try {
    await openApiKey(vault, source);
    return true;
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  let operation;
  if (type === 'GET_CONTENT_SETTINGS' && sender.tab) {
    operation = getContentSettings().then(settings => ({ settings }));
  } else if (type === 'TRANSLATE_BATCH' && sender.tab) {
    operation = translateBatch(message.segments, message.automatic)
      .then(translations => translations ? { translations } : { cancelled: true });
  } else if (type === 'QUICK_TRANSLATE' && sender.tab) {
    operation = quickTranslate(message.text)
      .then(translation => ({ translation }));
  } else if (sender.url?.split('#')[0] === optionsUrl && sender.id === chrome.runtime.id) {
    if (type === 'GET_SETTINGS') operation = readSettings();
    if (['SAVE_SETTINGS', 'REVOKE_CONSENT', 'RESET_SETTINGS'].includes(type)) {
      operation = writes.then(() => updateSettings(message));
      writes = operation.catch(() => undefined);
    }
    if (type === 'LIST_MODELS' || type === 'TEST_TRANSLATION') operation = runModelTest(message);
  }
  if (!operation) return;
  operation.then(result => sendResponse({ ok: true, ...result }))
    .catch(error => sendResponse({ ok: false, error: error.message }));
  return true;
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  const relevant = area === 'local' &&
    [...Object.keys(contentDefaults), 'consentGiven', 'consentBaseUrl', 'baseUrl', 'model', VAULT_KEY].some(key => changes[key]);
  if (!relevant) return;
  const settings = await getContentSettings();
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter(tab => tab.id && /^https?:\/\//.test(tab.url || '')).map(tab =>
    chrome.tabs.sendMessage(tab.id, { type: 'CONTENT_SETTINGS_UPDATED', settings }).catch(() => undefined)));
});

async function getContentSettings() {
  const { settings, hasKey } = await readSettings();
  const values = Object.fromEntries(Object.keys(contentDefaults).map(key => [key, settings[key]]));
  values.autoTranslateOnScroll = settings.autoTranslateOnScroll === true && hasConsent(settings) && hasKey && !!settings.model;
  values.preloadViewports = normalizePreload(values.preloadViewports);
  return values;
}

chrome.commands.onCommand.addListener((command, tab) => {
  const message = command === 'translate-page'
    ? { type: 'TOGGLE_PAGE_TRANSLATION' }
    : command === 'toggle-display-mode'
      ? { type: 'TOGGLE_DISPLAY_MODE' }
      : null;
  if (!message) return;
  dispatchCommand(message, tab).catch(error => console.warn('无法在当前标签页执行翻译命令', error));
});

async function dispatchCommand(message, tab) {
  // 优先使用按键发生时的标签页，避免后台唤醒期间用户切换窗口。
  if (tab?.id == null) {
    [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  } else if (!tab.url) {
    tab = await chrome.tabs.get(tab.id);
  }
  if (tab?.id == null || !/^https?:\/\//.test(tab.url || '')) {
    throw new Error('请在允许扩展访问的 HTTP/HTTPS 网页使用快捷键');
  }
  const target = { tabId: tab.id };
  const send = () => chrome.tabs.sendMessage(tab.id, message, { frameId: 0 });
  try {
    await send();
  } catch (error) {
    // 已经送达的命令可能因页面跳转而丢失响应，不能在新页面重复执行。
    if (!error.message.includes('Receiving end does not exist')) throw error;
    await chrome.scripting.insertCSS({ target, files: ['src/content.css'] });
    await chrome.scripting.executeScript({ target, files: ['src/content.js'] });
    await send();
  }
}

async function translateBatch(segments, automatic) {
  if (!Array.isArray(segments) || !segments.length || segments.length > 8 ||
      segments.some(text => typeof text !== 'string' || !text.trim() || text.length > 5000)) {
    throw new Error('每批支持 1 至 8 段，每段最多 5000 字符');
  }
  const settings = await chrome.storage.local.get(defaults);
  if (automatic && settings.autoTranslateOnScroll !== true) return null;
  if (!hasConsent(settings)) throw new Error('请在设置页勾选发送同意并保存');
  if (!settings.model) throw new Error('请在设置页填写模型名并保存');
  const address = apiAddress(settings.baseUrl);
  const payload = await fetchModelJson(address, {
    model: settings.model,
    stream: false,
    messages: [
      { role: 'system', content: buildSystemPrompt(settings) },
      { role: 'user', content: JSON.stringify(segments) }
    ]
  }, automatic, 28000);
  if (payload === null && automatic) return null;
  let content = payload?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(part => part?.text || '').join('');
  if (typeof content !== 'string') throw new Error('自定义大模型 响应缺少 choices[0].message.content');
  return parseTranslations(content, segments.length);
}

async function quickTranslate(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 5000) {
    throw new Error('划词翻译支持 1 至 5000 个字符');
  }
  const settings = await chrome.storage.local.get(defaults);
  if (settings.quickTranslateEnabled === false) throw new Error('划词翻译已在设置中关闭');
  if (!hasConsent(settings)) throw new Error('请在设置页勾选发送同意并保存');
  if (!settings.model) throw new Error('请在设置页填写模型名并保存');
  const targetLanguage = String(settings.quickTranslateLanguage || '').trim() ||
    settings.targetLanguage || defaults.targetLanguage;
  const address = apiAddress(settings.baseUrl);
  const payload = await fetchModelJson(address, {
    model: settings.model,
    stream: false,
    messages: [
      { role: 'system', content: buildSystemPrompt({ ...settings, targetLanguage }) },
      { role: 'user', content: JSON.stringify([text.trim()]) }
    ]
  }, false, 28000);
  let content = payload?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(part => part?.text || '').join('');
  if (typeof content !== 'string') throw new Error('自定义大模型 响应缺少 choices[0].message.content');
  return parseTranslations(content, 1)[0];
}

async function runModelTest(message) {
  const address = apiAddress(message.settings.baseUrl);
  const model = message.settings.model;
  if (message.type === 'LIST_MODELS') {
    const payload = await fetchModelJson(address);
    const models = Array.isArray(payload?.data)
      ? payload.data.map(item => item?.id).filter(id => typeof id === 'string' && id.trim())
      : [];
    if (!Array.isArray(payload?.data)) throw new Error('模型列表响应格式无效');
    return { models };
  }
  if (!model) throw new Error('请填写模型名');
  const payload = await fetchModelJson(address, {
    model,
    stream: false,
    messages: [
      { role: 'system', content: 'Return only a JSON string array with one item.' },
      { role: 'user', content: JSON.stringify(['这是一个连接测试。']) }
    ]
  });
  let content = payload?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(part => part?.text || '').join('');
  if (typeof content !== 'string') throw new Error('测试翻译响应缺少模型内容');
  const translations = parseTranslations(content, 1);
  return { translations };
}

async function fetchModelJson(address, body, automatic = false, timeoutMs = 15000) {
  if (!await chrome.permissions.contains({ origins: [address.permission] })) {
    throw new Error('请允许扩展访问模型服务主机');
  }
  // 在唯一的网络入口复核已保存的同意和密钥，不能用消息里的参数授权。
  await writes;
  const current = await chrome.storage.local.get({ ...defaults, [VAULT_KEY]: null });
  if (automatic && current.autoTranslateOnScroll !== true) return null;
  if (!hasConsent(current) || current.consentBaseUrl !== address.source) {
    throw new Error('请确认当前服务地址，勾选发送同意并保存');
  }
  if (!isVaultBoundTo(current[VAULT_KEY], address.source)) {
    throw new Error('请为当前地址重新输入 API Key 并保存');
  }
  let apiKey;
  try {
    apiKey = await openApiKey(current[VAULT_KEY], address.source);
  } catch {
    throw new Error('无法读取已保存的 API Key，请重新输入并保存');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(body ? address.endpoint : address.modelsEndpoint, {
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）`);
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error('服务响应不是有效 JSON');
    }
    // 避免异常网关把认证头回显到模型列表或网页译文。
    if (apiKey.length >= 8 && JSON.stringify(payload).includes(apiKey)) {
      throw new Error('服务响应包含认证信息，已停止显示');
    }
    return payload;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('请求超时，请重试');
    if (error instanceof TypeError) throw new Error('无法连接模型服务，请检查地址、网络和证书');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function buildSystemPrompt(settings) {
  const styleLabels = { faithful: '忠实', natural: '自然', concise: '简洁' };
  const style = styleLabels[settings.translationStyle] || styleLabels.faithful;
  const preserveFormatting = settings.preserveFormatting === false
    ? 'Formatting may be normalized when needed.'
    : 'Preserve paragraph formatting, line breaks, and punctuation.';
  const glossaryLines = String(settings.glossary || '').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && line.includes('='))
    .map(line => line.split('=').map(part => part.trim()).slice(0, 2).join(' => '));
  const glossary = glossaryLines.length ? `Terminology glossary:\n${glossaryLines.join('\n')}` : 'No terminology glossary is provided.';
  const template = settings.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT;
  const prompt = template
    .replaceAll('{{sourceLanguage}}', settings.sourceLanguage || 'auto')
    .replaceAll('{{targetLanguage}}', settings.targetLanguage || '中文')
    .replaceAll('{{style}}', style)
    .replaceAll('{{preserveFormatting}}', preserveFormatting)
    .replaceAll('{{glossary}}', glossary)
    .replaceAll('{{count}}', 'the input item count');
  return `${prompt}\nOnly return a JSON string array with the same number and order as the input items. Do not return Markdown or explanations.`;
}

function parseTranslations(content, expectedCount) {
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('模型返回内容无法解析为 JSON 数组');
  }
  const translations = Array.isArray(parsed) ? parsed : parsed?.translations;
  if (!Array.isArray(translations) || translations.length !== expectedCount ||
      translations.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`需要 ${expectedCount} 项有效译文，请检查模型输出`);
  }
  return translations.map(text => text.trim());
}
