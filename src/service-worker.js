import { defaults, apiAddress, DEFAULT_SYSTEM_PROMPT, normalizePreload } from './settings.js';

// 仅向内容脚本发送提取、滚动和快捷键配置。
const contentDefaults = {
  autoTranslateOnScroll: defaults.autoTranslateOnScroll,
  preloadViewports: defaults.preloadViewports,
  skipShortParagraphs: defaults.skipShortParagraphs,
  excludeSelectors: defaults.excludeSelectors,
  preserveFormatting: defaults.preserveFormatting,
  forceShortcutCapture: defaults.forceShortcutCapture,
  shortcuts: defaults.shortcuts
};

chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'GET_CONTENT_SETTINGS' && sender.tab) {
    getContentSettings().then(settings => sendResponse({ ok: true, settings }));
    return true;
  }
  if (message?.type === 'LIST_MODELS' || message?.type === 'TEST_TRANSLATION') {
    runModelTest(message)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type !== 'TRANSLATE_BATCH' || !sender.tab) return;
  translateBatch(message.segments, message.automatic)
    .then(translations => sendResponse(translations ? { ok: true, translations } : { cancelled: true }))
    .catch(error => sendResponse({ ok: false, error: error.message }));
  return true;
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !Object.keys(contentDefaults).some(key => changes[key])) return;
  const settings = await getContentSettings();
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter(tab => tab.id && /^https?:\/\//.test(tab.url || '')).map(tab =>
    chrome.tabs.sendMessage(tab.id, { type: 'CONTENT_SETTINGS_UPDATED', settings }).catch(() => undefined)));
});

async function getContentSettings() {
  const values = await chrome.storage.local.get(contentDefaults);
  values.preloadViewports = normalizePreload(values.preloadViewports);
  return values;
}

chrome.commands.onCommand.addListener((command, tab) => {
  const message = command === 'translate-page'
    ? { type: 'START_TRANSLATION', mode: 'page' }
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
  // 设置广播到达标签页前，挡住刚关闭开关时排出的下一批。
  if (automatic && settings.autoTranslateOnScroll !== true) return null;
  const { endpoint, permission } = apiAddress(settings.baseUrl);
  if (!settings.model || !settings.apiKey) throw new Error('请先在设置中填写模型名和 API Key');
  if (!await chrome.permissions.contains({ origins: [permission] })) {
    throw new Error('请重新保存设置并允许访问 自定义大模型 主机');
  }

  const instructions = buildSystemPrompt(settings);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 28000);
  let payload;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`
      },
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({
        model: settings.model,
        stream: false,
        messages: [
          { role: 'system', content: instructions },
          { role: 'user', content: JSON.stringify(segments) }
        ]
      })
    });
    if (!response.ok) throw new Error(`自定义大模型 返回 HTTP ${response.status}`);
    payload = await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error('请求超过 28 秒，请重试');
    if (error instanceof TypeError) throw new Error('无法连接 自定义大模型，请检查地址、网络和证书');
    if (error instanceof SyntaxError) throw new Error('自定义大模型 响应需要为 JSON');
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  let content = payload?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(part => part?.text || '').join('');
  if (typeof content !== 'string') throw new Error('自定义大模型 响应缺少 choices[0].message.content');
  return parseTranslations(content, segments.length);
}

async function runModelTest(message) {
  const settings = await chrome.storage.local.get(defaults);
  const input = message.settings || {};
  const baseUrl = String(input.baseUrl ?? settings.baseUrl ?? '').trim();
  const apiKey = String(input.apiKey ?? settings.apiKey ?? '').trim();
  const model = String(input.model ?? settings.model ?? '').trim();
  const { endpoint, modelsEndpoint, permission } = apiAddress(baseUrl);
  if (!apiKey) throw new Error('请填写 API Key');
  if (!model && message.type === 'TEST_TRANSLATION') throw new Error('请填写模型名');
  if (!await chrome.permissions.contains({ origins: [permission] })) {
    throw new Error('请先保存设置并允许访问自定义大模型主机');
  }
  if (message.type === 'LIST_MODELS') {
    const payload = await fetchModelJson(modelsEndpoint, apiKey);
    const models = Array.isArray(payload?.data)
      ? payload.data.map(item => item?.id).filter(id => typeof id === 'string' && id.trim())
      : [];
    if (!Array.isArray(payload?.data)) throw new Error('模型列表响应格式无效');
    return { models };
  }
  const payload = await fetchModelJson(endpoint, apiKey, {
    method: 'POST',
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        { role: 'system', content: 'Return only a JSON string array with one item.' },
        { role: 'user', content: '["这是一个连接测试。"]' }
      ]
    })
  });
  let content = payload?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(part => part?.text || '').join('');
  if (typeof content !== 'string') throw new Error('测试翻译响应缺少模型内容');
  const translations = parseTranslations(content, 1);
  return { translations };
}

async function fetchModelJson(url, apiKey, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      ...options,
      headers: { ...(options.headers || {}), Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）`);
    try {
      return await response.json();
    } catch {
      throw new Error('服务响应不是有效 JSON');
    }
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
