// 快捷键补注入和 document_idle 自动注入可能重叠，同一个环境只注册一次监听器。
(() => {
  if (globalThis.webBilingualTranslatorLoaded) return;

  const IS_X = /^(?:[\w-]+\.)?(?:x|twitter)\.com$/i.test(location.hostname);
  // X 的帖子正文在 div[lang][dir="auto"] 里，新版本也使用 data-testid="tweetText"。
  const X_TEXT_SELECTOR = IS_X ? '[data-testid="tweetText"], div[lang][dir="auto"]' : '';
  const BLOCK = ['p', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', X_TEXT_SELECTOR].filter(Boolean).join(',');
  const BASE_EXCLUDED = [
    'script', 'style', 'noscript', 'template', 'input', 'textarea', 'select', 'option', 'button',
    'form', 'nav', 'footer', 'aside', 'pre', 'code', '[hidden]', '[inert]', '[aria-hidden="true"]',
    '[role="button"]', '[role="textbox"]', '[contenteditable]:not([contenteditable="false"])',
    '[translate="no"]', '.sb2api-status', '.sb2api-translation', '.sb2api-selection-translation',
    '.sb2api-quick-trigger', '.sb2api-quick-overlay'
  ].join(',');
  const QUICK_TEXT_EXCLUDED = '.sb2api-status, .sb2api-selection-translation, .sb2api-translation, .sb2api-quick-trigger, .sb2api-quick-overlay';
  const settings = {
    autoTranslateOnScroll: false,
    preloadViewports: 1,
    skipShortParagraphs: 10,
    excludeSelectors: '',
    preserveFormatting: true,
    quickTranslateEnabled: true,
    quickTranslateLanguage: '中文',
    forceShortcutCapture: false,
    shortcuts: {
      translatePage: { primary: false, alt: false, shift: false, key: '' },
      toggleDisplayMode: { primary: false, alt: false, shift: false, key: '' }
    }
  };
  const translations = new WeakMap();
  const TEXT_STYLES = [
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'wordSpacing',
    'textAlign', 'textIndent', 'lineHeight', 'direction', 'color', 'backgroundColor'
  ];
  let styleTimer;
  let themeObserver;
  const MODE_ORDER = ['bilingual', 'translated', 'original'];
  const MODE_LABELS = { bilingual: '双语对照', translated: '仅译文', original: '仅原文' };
  const state = { displayMode: 'bilingual', batch: [], active: null, message: '', dismissed: 0 };
  const manual = { queue: [], paused: false, failed: [], error: '', completed: 0, skipped: 0, total: 0, lazy: false };
  const auto = { queue: [], paused: false, failed: [], error: '', retry: false };
  const AUTO_LIMIT = 64;
  const nearby = new Set();
  const workingElements = new Set();
  let intersectionObserver;
  let scanTimer;
  let selector = BASE_EXCLUDED;
  const mutations = new MutationObserver(handleMutations);
  let observedHeight = 0;
  let contentSettingsReady = false;
  let pendingShortcut = null;
  const statusBox = document.createElement('div');
  statusBox.className = 'sb2api-status';
  statusBox.setAttribute('role', 'group');
  statusBox.setAttribute('aria-label', '双语阅读工具');
  const selectionBox = document.createElement('div');
  selectionBox.className = 'sb2api-selection-translation';
  selectionBox.tabIndex = 0;
  selectionBox.setAttribute('role', 'region');
  selectionBox.setAttribute('aria-label', '选区译文');
  const toolbar = createToolbar();
  const quickButton = document.createElement('button');
  quickButton.type = 'button';
  quickButton.className = 'sb2api-quick-trigger';
  quickButton.hidden = true;
  quickButton.setAttribute('aria-label', '划词翻译');
  const quickUi = createQuickUi();
  const quick = {
    text: '',
    lastText: '',
    lastLanguage: '',
    lastTranslation: '',
    requestId: 0,
    previousFocus: null
  };
  quickButton.addEventListener('mousedown', event => event.preventDefault());
  quickButton.addEventListener('click', event => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopPropagation();
    const text = quick.text;
    if (!text) return;
    hideQuickButton();
    openQuickPopup(text);
  });
  document.addEventListener('mousedown', handleQuickMouseDown, true);
  document.addEventListener('mouseup', handleQuickMouseUp, true);
  window.addEventListener('scroll', hideQuickButton, { passive: true, capture: true });
  window.addEventListener('resize', hideQuickButton);

  const documentReady = document.readyState === 'loading'
    ? new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
    : Promise.resolve();
  const settingsReady = loadContentSettings().catch(error => console.warn('读取翻译设置失败', error));
  document.addEventListener('keydown', handlePageShortcut, true);

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === 'START_TRANSLATION' || message.type === 'TOGGLE_PAGE_TRANSLATION' || message.type === 'TOGGLE_DISPLAY_MODE') {
      Promise.all([documentReady, settingsReady]).then(() => handleMessage(message, respond));
      return true;
    }
    handleMessage(message, respond);
  });
  globalThis.webBilingualTranslatorLoaded = true;

  function handleMessage(message, respond) {
    try {
      switch (message.type) {
        case 'START_TRANSLATION':
          if (!contentSettingsReady) throw new Error('读取翻译设置失败，请刷新网页后重试');
          start(message.mode);
          break;
        case 'TOGGLE_PAGE_TRANSLATION':
          if (!contentSettingsReady) throw new Error('读取翻译设置失败，请刷新网页后重试');
          togglePageTranslation();
          break;
        case 'STOP_TRANSLATION':
          pause();
          break;
        case 'RESUME_TRANSLATION':
          resume();
          break;
        case 'RETRY_FAILED':
          retryFailed();
          break;
        case 'GET_DISPLAY_MODE':
          respond({ ok: true, mode: state.displayMode });
          return;
        case 'SET_DISPLAY_MODE':
          setDisplayMode(message.mode);
          break;
        case 'TOGGLE_DISPLAY_MODE':
          toggleDisplayMode();
          break;
        case 'CONTENT_SETTINGS_UPDATED':
          applyContentSettings(message.settings);
          break;
        default: return;
      }
      respond({ ok: true });
    } catch (error) {
      showStatus(`操作失败 · ${error.message}`);
      respond({ ok: false, error: error.message });
    }
  }

  function readText(root, range = null, snapshot = false) {
    // 每个文本节点只归属最近的段落，避免引用、嵌套列表重复发送正文。
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const pieces = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (range ? !range.intersectsNode(node) : parent.closest(BLOCK) !== root) continue;
      // 只比较当前段落自己的文字，忽略嵌套段落、扩展插入的译文及显示模式。
      if (snapshot) {
        if (!parent.closest('.sb2api-translation')) pieces.push(node.data);
        continue;
      }
      if (parent.closest(selector) || !parent.getClientRects().length) continue;
      const style = getComputedStyle(parent);
      if (style.visibility !== 'visible' || style.opacity === '0') continue;
      const from = node === range?.startContainer ? range.startOffset : 0;
      const to = node === range?.endContainer ? range.endOffset : node.length;
      pieces.push(node.data.slice(from, to));
    }
    const raw = pieces.join('');
    return raw.replace(/[ \t\f\v]+/g, ' ').replace(/\n[ \t]+/g, '\n').trim();
  }

  function paragraphItem(element) {
    if (!element?.isConnected || element.closest(selector) || !element.getClientRects().length) return null;
    if (element.checkVisibility && !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
    // 跳过包住 X 帖子正文的时间线卡片容器，只翻译正文本身。
    if (IS_X && !element.matches(X_TEXT_SELECTOR) && element.querySelector(X_TEXT_SELECTOR)) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;
    const previous = translations.get(element);
    if (previous?.node.isConnected) return null;
    const linkedNode = element.dataset.sb2apiTranslationId
      ? document.querySelector(`.sb2api-translation[data-sb2api-translation-for="${CSS.escape(element.dataset.sb2apiTranslationId)}"]`)
      : element.nextElementSibling?.matches('.sb2api-translation:not([data-sb2api-translation-for])') ? element.nextElementSibling : null;
    if (linkedNode?.isConnected) return null;
    const text = readText(element);
    if (!text || text.length < settings.skipShortParagraphs || text.length > 5000) return null;
    return { element, text };
  }

  function collectItems(mode) {
    const selection = window.getSelection();
    if (mode === 'selected') {
      if (!selection?.rangeCount || selection.isCollapsed || document.activeElement?.matches('input,textarea')) {
        throw new Error('请先在网页正文中选择文字');
      }
      const range = selection.getRangeAt(0).cloneRange();
      const common = range.commonAncestorContainer;
      const root = common.nodeType === Node.TEXT_NODE ? common.parentElement : common;
      const text = readText(root, range);
      if (!text || text.length > 5000) throw new Error('请选择 1 至 5000 个正文字符');
      return [{ text, range }];
    }
    if (mode === 'current') {
      const anchor = selection?.anchorNode;
      const focus = anchor instanceof Element ? anchor : anchor?.parentElement;
      const center = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      const block = focus?.closest(BLOCK) || document.activeElement?.closest(BLOCK) || center?.closest(BLOCK);
      return [paragraphItem(block)].filter(Boolean);
    }
    return [];
  }

  function pageTranslationVisible() {
    return selectionBox.isConnected || document.querySelector('.sb2api-translation, [data-sb2api-translation-id]');
  }

  // 同一个快捷键反复切换：开着就关，关着就重新整页翻译。
  function togglePageTranslation() {
    if (pageTranslationOpen()) closeReading();
    else start('page');
  }

  function pageTranslationOpen() {
    return pageTranslationVisible() || manual.lazy || manual.queue.length || manual.failed.length || state.active === manual;
  }

  function start(mode) {
    hideQuickButton();
    closeQuickPopup();
    if (manual.lazy) {
      if (mode !== 'page') throw new Error('请先关闭当前整页翻译');
      if (manual.failed.length) throw new Error('请先重试失败批次或关闭当前整页翻译');
      if (manual.paused) {
        resume();
        return;
      }
      scanViewport(true);
      return;
    }
    if (manual.queue.length || manual.failed.length || state.active === manual) throw new Error('请先完成当前手动翻译');
    if (mode === 'page') {
      startLazyPage();
      return;
    }
    const busy = new Set([...state.batch, ...auto.failed].map(item => item.element));
    const queue = collectItems(mode).filter(item => item.range || !busy.has(item.element));
    if (!queue.length) throw new Error('未找到可翻译的新段落，请在正文中选择文字后重试');
    // 手动任务优先，结束后再按最新视口重建自动队列。
    auto.queue = [];
    manual.queue = queue;
    manual.lazy = false;
    manual.paused = false;
    manual.failed = [];
    manual.error = '';
    manual.completed = 0;
    manual.skipped = 0;
    manual.total = queue.length;
    state.message = '';
    clearSelectionBox();
    if (mode === 'selected' && queue[0].range) showSelectionLoading(queue[0].range);
    showStatus();
    void processQueue();
  }

  // 整页翻译不再一次性收集全文，只翻译当前视口和预加载范围内的段落。
  function startLazyPage() {
    const initialCandidates = collectViewportCandidates(document.querySelectorAll(BLOCK), manual);
    const initialQueue = buildViewportQueue(initialCandidates);
    if (!initialQueue.length && !state.active) {
      const hasAny = Array.from(document.querySelectorAll(BLOCK)).some(element => paragraphItem(element));
      if (!hasAny) throw new Error('未找到可翻译的新段落');
    }
    auto.queue = [];
    auto.failed = [];
    auto.error = '';
    auto.retry = false;
    auto.paused = false;
    manual.lazy = true;
    manual.queue = initialQueue;
    manual.paused = false;
    manual.failed = [];
    manual.error = '';
    manual.completed = 0;
    manual.skipped = 0;
    manual.total = 0;
    state.message = '只翻译当前视口和预加载范围内的段落，滚动时继续按需翻译';
    clearSelectionBox();
    startWatching();
    showStatus();
    void processQueue();
  }

  function setDisplayMode(mode) {
    if (!MODE_ORDER.includes(mode)) throw new Error('未知的显示模式');
    state.displayMode = mode;
    const count = applyDisplayMode();
    showStatus(count ? `显示模式：${MODE_LABELS[mode]}` : '当前页面还没有可切换的整页译文');
  }

  function toggleDisplayMode() {
    const index = MODE_ORDER.indexOf(state.displayMode);
    setDisplayMode(MODE_ORDER[(index + 1) % MODE_ORDER.length]);
  }

  function applyDisplayMode() {
    const records = collectTranslationRecords();
    for (const { element, node } of records) displayPair(element, node);
    return records.length;
  }

  function displayPair(element, node) {
    const originalHidden = state.displayMode === 'translated';
    const translationHidden = state.displayMode === 'original';
    element.classList.toggle('sb2api-display-hidden', originalHidden);
    node.classList.toggle('sb2api-display-hidden', translationHidden);
    element.toggleAttribute('aria-hidden', originalHidden);
    node.toggleAttribute('aria-hidden', translationHidden);
  }

  function collectTranslationRecords() {
    const records = [];
    const originals = new Map();
    document.querySelectorAll('[data-sb2api-translation-id]').forEach(element => {
      originals.set(element.dataset.sb2apiTranslationId, element);
    });
    document.querySelectorAll('.sb2api-translation[data-sb2api-translation-for]').forEach(node => {
      const element = originals.get(node.dataset.sb2apiTranslationFor);
      if (element) records.push({ element, node });
    });
    // 兼容旧版本已经插入的译文节点，旧节点紧邻原段落。
    document.querySelectorAll('.sb2api-translation:not([data-sb2api-translation-for])').forEach(node => {
      const element = node.previousElementSibling;
      if (element && element.matches(BLOCK) && !element.closest(selector)) records.push({ element, node });
    });
    return records;
  }

  function pause() {
    if (manual.queue.length || state.active === manual || manual.lazy) manual.paused = true;
    if (settings.autoTranslateOnScroll) {
      auto.paused = true;
      stopWatching();
    }
    if (manual.lazy) {
      stopWatching();
      manual.queue = [];
    }
    clearWorkingElements();
    if (selectionBox.getAttribute('aria-busy') === 'true') clearSelectionBox();
    showStatus();
  }

  function resume() {
    manual.paused = false;
    if (auto.paused) auto.paused = false;
    if (manual.lazy) {
      startWatching();
      showStatus();
      scanViewport(true);
      return;
    }
    if (settings.autoTranslateOnScroll) startWatching();
    showStatus();
    void processQueue();
  }

  function retryFailed() {
    if (manual.failed.length) {
      manual.queue.unshift(...manual.failed);
      manual.failed = [];
      manual.error = '';
      if (manual.lazy && !manual.paused) startWatching();
    } else if (auto.failed.length && settings.autoTranslateOnScroll && !manual.lazy) {
      auto.retry = true;
    } else {
      throw new Error('当前没有失败的批次');
    }
    showStatus();
    void processQueue();
  }

  function takeBatch(source) {
    const batch = [];
    let length = 0;
    let consumed = 0;
    for (const item of source.queue) {
      if (batch.length === 8 || length + item.text.length > 6000) break;
      consumed++;
      if (!item.range && paragraphItem(item.element)?.text !== item.text) {
        if (source === manual) manual.skipped++;
        continue;
      }
      batch.push(item);
      length += item.text.length;
    }
    source.queue.splice(0, consumed);
    return batch;
  }

  // 所有入口共用一把锁。请求返回前即使用户切换任务，结果仍属于发起时的批次。
  async function processQueue() {
    if (state.active || manual.paused || manual.failed.length) return;
    const source = manual.queue.length ? manual : auto;
    if (source === auto) {
      if (!settings.autoTranslateOnScroll || auto.paused || document.hidden || manual.lazy) return;
      if (auto.failed.length && !auto.retry) return;
      if (auto.retry) {
        auto.queue = auto.failed;
        auto.failed = [];
        auto.error = '';
        auto.retry = false;
      }
    }
    if (!source.queue.length) return;
    const batch = takeBatch(source);
    const generation = state.dismissed;
    state.active = source;
    state.batch = batch;
    setWorkingElements(batch);
    showStatus();
    try {
      if (batch.length) {
        const response = await chrome.runtime.sendMessage({
          type: 'TRANSLATE_BATCH', automatic: source === auto, segments: batch.map(item => item.text)
        });
        if (generation !== state.dismissed) return;
        if (response?.cancelled) return;
        if (!response?.ok) throw new Error(response?.error || '翻译请求失败');
        for (const [offset, item] of batch.entries()) {
          if (generation !== state.dismissed) return;
          const inserted = insertTranslation(item, response.translations[offset]);
          if (source === manual) {
            if (inserted) manual.completed++;
            else manual.skipped++;
          }
        }
      }
      if (generation !== state.dismissed) return;
      if (source === manual && !manual.queue.length) {
        if (manual.lazy) {
          state.message = '只翻译当前视口和预加载范围内的段落，滚动时继续按需翻译';
        } else {
          manual.paused = false;
          const skipped = manual.skipped ? `，页面已变化，跳过 ${manual.skipped} 段` : '';
          state.message = `翻译完成 · 成功 ${manual.completed} 段${skipped}`;
        }
      }
    } catch (error) {
      if (generation !== state.dismissed) return;
      if (source === manual || settings.autoTranslateOnScroll) {
        source.failed = batch;
        source.error = error.message;
        if (source === manual && manual.lazy) manual.queue = [];
        if (batch.some(item => item.range)) clearSelectionBox();
      }
    } finally {
      if (state.batch === batch) {
        clearWorkingElements();
        state.active = null;
        state.batch = [];
        if (generation === state.dismissed) {
          showStatus();
          if (manual.queue.length || auto.retry) void processQueue();
          else scheduleViewportScan();
        } else if (manual.lazy || manual.queue.length || manual.failed.length) {
          // 关闭后立刻开始的新任务：旧请求收尾后继续处理新队列。
          showStatus();
          if (manual.queue.length || auto.retry) void processQueue();
          else if (manual.lazy) scheduleViewportScan();
        }
      }
    }
  }

  // 只取文字样式与正文内容框，不复制原节点的定位、交互和子节点。
  function translationStyle(element) {
    const source = getComputedStyle(element);
    const style = {};
    for (const key of TEXT_STYLES) style[key] = source[key];

    // 父列表提供层级缩进。透明边框占住原文边框的宽度，让引用的文字起点对齐。
    for (const side of ['Left', 'Right']) {
      const margin = parseFloat(source[`margin${side}`]) || 0;
      style[`margin${side}`] = `${Math.max(0, margin)}px`;
      style[`padding${side}`] = source[`padding${side}`];
      style[`border${side}Width`] = source[`border${side}Width`];
    }
    const width = element.offsetWidth;
    style.maxWidth = width ? `min(100%, ${width}px)` : '100%';
    const gap = Math.min(parseFloat(source.marginBottom), parseFloat(source.fontSize) * 1.5);
    return { style, gap: Math.max(0, gap) || 0 };
  }

  function applyTranslationStyle(node, { style, gap }) {
    Object.assign(node.style, style);
    node.style.setProperty('--sb2api-gap', `${gap}px`);
  }

  function scheduleStyleRefresh() {
    clearTimeout(styleTimer);
    styleTimer = setTimeout(() => {
      // 先集中读取，再更新译文，避免反复触发布局计算。
      const pairs = collectTranslationRecords().map(({ element, node }) => ({ node, layout: translationStyle(element) }));
      for (const { node, layout } of pairs) applyTranslationStyle(node, layout);
    }, 100);
  }

  function insertTranslation(item, translation) {
    if (item.range) {
      selectionBox.textContent = translation;
      selectionBox.removeAttribute('aria-busy');
      if (!selectionBox.isConnected) document.body.append(selectionBox);
      selectionBox.scrollTop = 0;
      positionSelectionBox(item.range);
      return true;
    }
    const { element, text } = item;
    if (paragraphItem(element)?.text !== text) return false;
    translations.get(element)?.node.remove();
    const node = document.createElement('div');
    node.className = 'sb2api-translation sb2api-translation-enter';
    applyTranslationStyle(node, translationStyle(element));
    node.textContent = translation;
    const id = `translation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    node.dataset.sb2apiTranslationFor = id;
    element.dataset.sb2apiTranslationId = id;
    element.after(node);
    workingElements.delete(element);
    element.removeAttribute('data-sb2api-active');
    translations.set(element, { original: readText(element, null, true), node });
    watchReadingStyles();
    displayPair(element, node);
    return true;
  }

  function showSelectionLoading(range) {
    selectionBox.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'sb2api-selection-loading';
    loading.setAttribute('role', 'status');
    const label = document.createElement('span');
    label.className = 'sb2api-selection-loading__label';
    label.textContent = '正在翻译选中文字…';
    loading.append(label);
    for (const short of [false, true, false]) {
      const line = document.createElement('span');
      line.className = short ? 'sb2api-skeleton-line is-short' : 'sb2api-skeleton-line';
      line.setAttribute('aria-hidden', 'true');
      loading.append(line);
    }
    selectionBox.append(loading);
    selectionBox.setAttribute('aria-busy', 'true');
    document.body.append(selectionBox);
    positionSelectionBox(range);
  }

  function positionSelectionBox(range) {
    const rect = range.getBoundingClientRect();
    const left = Math.min(rect.left, innerWidth - selectionBox.offsetWidth - 16);
    const top = Math.min(rect.bottom + 8, innerHeight - selectionBox.offsetHeight - 16);
    selectionBox.style.left = `${Math.max(16, left)}px`;
    selectionBox.style.top = `${Math.max(16, top)}px`;
  }

  function clearSelectionBox() {
    selectionBox.remove();
    selectionBox.removeAttribute('aria-busy');
    selectionBox.replaceChildren();
    selectionBox.textContent = '';
  }

  function setWorkingElements(items) {
    clearWorkingElements();
    for (const item of items) {
      if (item.range || !item.element?.isConnected) continue;
      item.element.setAttribute('data-sb2api-active', '');
      workingElements.add(item.element);
    }
  }

  function clearWorkingElements() {
    for (const element of workingElements) element.removeAttribute('data-sb2api-active');
    workingElements.clear();
  }

  function watchReadingStyles() {
    if (themeObserver) return;
    themeObserver = new MutationObserver(scheduleStyleRefresh);
    const attributes = { attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'] };
    themeObserver.observe(document.documentElement, attributes);
    themeObserver.observe(document.body, attributes);
    window.addEventListener('resize', scheduleStyleRefresh);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', scheduleStyleRefresh);
  }

  function clearTranslation(element) {
    translations.get(element)?.node.remove();
    translations.delete(element);
    element.removeAttribute('data-sb2api-translation-id');
    if (element.classList.contains('sb2api-display-hidden')) {
      element.classList.remove('sb2api-display-hidden');
      element.removeAttribute('aria-hidden');
    }
  }

  function closeReading() {
    state.dismissed += 1;
    hideQuickButton();
    closeQuickPopup();
    const wasLazy = manual.lazy;
    manual.lazy = false;
    manual.queue = [];
    manual.paused = false;
    manual.failed = [];
    manual.error = '';
    manual.completed = 0;
    manual.skipped = 0;
    manual.total = 0;
    auto.queue = [];
    auto.failed = [];
    auto.error = '';
    auto.retry = false;
    if (state.active) {
      state.active = null;
      state.batch = [];
    }
    clearWorkingElements();
    clearPageTranslations();
    statusBox.remove();
    if (wasLazy && !(settings.autoTranslateOnScroll && !auto.paused)) stopWatching();
  }

  // 关闭阅读层：丢掉本页译文和选区浮层，恢复被隐藏的原文，不保留可再显示的译文。
  function clearPageTranslations() {
    clearSelectionBox();
    clearWorkingElements();
    const seen = new Set();
    for (const { element, node } of collectTranslationRecords()) {
      node.remove();
      if (seen.has(element)) continue;
      seen.add(element);
      restoreOriginal(element);
    }
    document.querySelectorAll('.sb2api-translation').forEach(node => node.remove());
    document.querySelectorAll('[data-sb2api-translation-id]').forEach(restoreOriginal);
  }

  function restoreOriginal(element) {
    element.classList.remove('sb2api-display-hidden');
    element.removeAttribute('aria-hidden');
    element.removeAttribute('data-sb2api-translation-id');
  }

  async function loadContentSettings() {
    const response = await chrome.runtime.sendMessage({ type: 'GET_CONTENT_SETTINGS' });
    if (!response?.ok) return;
    if (!contentSettingsReady) applyContentSettings(response.settings);
    if (pendingShortcut) {
      const shortcut = pendingShortcut;
      pendingShortcut = null;
      activateShortcut(shortcut.current, shortcut.targetEditable);
    }
  }

  function applyContentSettings(value) {
    const wasEnabled = settings.autoTranslateOnScroll;
    settings.autoTranslateOnScroll = value?.autoTranslateOnScroll === true && /^https?:$/.test(location.protocol);
    settings.preloadViewports = normalizePreload(value?.preloadViewports);
    settings.skipShortParagraphs = normalizeShortParagraphs(value?.skipShortParagraphs);
    settings.excludeSelectors = String(value?.excludeSelectors || '');
    settings.preserveFormatting = value?.preserveFormatting !== false;
    settings.quickTranslateEnabled = value?.quickTranslateEnabled !== false;
    settings.quickTranslateLanguage = String(value?.quickTranslateLanguage || '').trim().slice(0, 40);
    settings.forceShortcutCapture = value?.forceShortcutCapture === true;
    settings.shortcuts = normalizeShortcuts(value?.shortcuts);
    selector = excludedSelector();
    contentSettingsReady = true;
    if (!settings.quickTranslateEnabled || !quickLanguage()) {
      hideQuickButton();
      closeQuickPopup();
    } else {
      updateQuickButtonLabel();
      if (quickPopupOpen() && quick.lastLanguage !== quickLanguage()) closeQuickPopup();
    }
    if (!wasEnabled && !settings.autoTranslateOnScroll && !manual.lazy) return;
    stopWatching();
    if (!settings.autoTranslateOnScroll) {
      auto.paused = false;
      auto.retry = false;
      auto.failed = [];
      auto.error = '';
    }
    documentReady.then(() => {
      if ((settings.autoTranslateOnScroll && !auto.paused) || (manual.lazy && !manual.paused)) startWatching();
      if (manual.lazy && !manual.paused && !manual.failed.length) scanViewport(true);
      showStatus();
    });
  }

  function excludedSelector() {
    const custom = String(settings.excludeSelectors || '').split(/[\n,]/)
      .map(selector => selector.trim()).filter(Boolean).filter(isValidSelector);
    return custom.length ? `${BASE_EXCLUDED},${custom.join(',')}` : BASE_EXCLUDED;
  }

  function isValidSelector(selector) {
    try { document.createDocumentFragment().querySelector(selector); return true; } catch { return false; }
  }

  function watchingNeeded() {
    return (manual.lazy && !manual.paused) || (settings.autoTranslateOnScroll && !auto.paused);
  }

  function startWatching() {
    if (intersectionObserver || !watchingNeeded()) return;
    observedHeight = innerHeight;
    intersectionObserver = new IntersectionObserver((entries, observer) => {
      if (observer !== intersectionObserver) return;
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting && target.isConnected) nearby.add(target);
        else nearby.delete(target);
      }
      scheduleViewportScan();
    }, { rootMargin: `${observedHeight * settings.preloadViewports}px 0px` });
    document.querySelectorAll(BLOCK).forEach(element => intersectionObserver.observe(element));
    mutations.observe(document.documentElement, {
      childList: true, subtree: true, characterData: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'inert', 'translate']
    });
    window.addEventListener('scroll', scheduleViewportScan, { passive: true, capture: true });
    window.addEventListener('resize', scheduleViewportScan);
    document.addEventListener('visibilitychange', scheduleViewportScan);
  }

  function stopWatching() {
    clearTimeout(scanTimer);
    scanTimer = null;
    auto.queue = [];
    nearby.clear();
    intersectionObserver?.disconnect();
    intersectionObserver = null;
    mutations.disconnect();
    window.removeEventListener('scroll', scheduleViewportScan, true);
    window.removeEventListener('resize', scheduleViewportScan);
    document.removeEventListener('visibilitychange', scheduleViewportScan);
  }

  function trackBlock(element) {
    if (element.isConnected) {
      intersectionObserver.observe(element);
    } else {
      nearby.delete(element);
      intersectionObserver?.unobserve(element);
      translations.get(element)?.node.remove();
    }
  }

  function handleMutations(records) {
    let changed = false;
    for (const record of records) {
      if (statusBox.contains(record.target) || selectionBox.contains(record.target) ||
          quickButton.contains(record.target) || quickUi.overlay.contains(record.target)) continue;
      changed = true;
      if (record.type === 'attributes') continue;
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      const block = target?.closest(BLOCK);
      if (block && translations.has(block)) {
        const previous = translations.get(block);
        if (previous.original !== readText(block, null, true)) clearTranslation(block);
      }
      for (const node of [...record.removedNodes, ...record.addedNodes]) {
        if (!(node instanceof Element)) continue;
        if (node.matches(BLOCK)) trackBlock(node);
        node.querySelectorAll(BLOCK).forEach(trackBlock);
      }
    }
    if (changed) scheduleViewportScan();
  }

  function scheduleViewportScan() {
    if (intersectionObserver && !scanTimer) scanTimer = setTimeout(scanViewport, 120);
  }

  function collectViewportCandidates(sourceElements, source) {
    const margin = innerHeight * settings.preloadViewports;
    const busy = new Set([...state.batch, ...source.failed].map(item => item.element));
    const candidates = [];
    for (const element of sourceElements) {
      if (!element.isConnected || busy.has(element)) continue;
      const previous = translations.get(element);
      if (previous) {
        if (previous.original === readText(element, null, true)) {
          if (!previous.node.isConnected) {
            element.after(previous.node);
            displayPair(element, previous.node);
          }
          continue;
        }
        clearTranslation(element);
      }
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.right <= 0 || rect.left >= innerWidth) continue;
      if (rect.bottom <= -margin || rect.top >= innerHeight + margin) continue;
      const distance = Math.max(0, -rect.bottom, rect.top - innerHeight);
      candidates.push({ element, distance, top: rect.top });
    }
    // 每次以最新视口排序，避免快速跳转后继续翻译旧位置。
    candidates.sort((a, b) => a.distance - b.distance || a.top - b.top);
    return candidates;
  }

  function buildViewportQueue(candidates) {
    const queue = [];
    for (const { element } of candidates) {
      const item = paragraphItem(element);
      if (item) queue.push(item);
      if (queue.length === AUTO_LIMIT) break;
    }
    return queue;
  }

  function scanViewport(forceGeometry = false) {
    scanTimer = null;
    if (!chrome.runtime?.id || observedHeight !== innerHeight) {
      stopWatching();
      if (chrome.runtime?.id) {
        startWatching();
        if (manual.lazy && !manual.paused) scanViewport(true);
        else scheduleViewportScan();
      }
      return;
    }
    if (!intersectionObserver || document.hidden) return;
    if (manual.lazy) {
      if (manual.paused || manual.failed.length) return;
    } else {
      if (!settings.autoTranslateOnScroll || auto.paused) return;
      if (manual.queue.length || state.active === manual) return;
    }
    const source = manual.lazy ? manual : auto;
    const sourceElements = forceGeometry ? document.querySelectorAll(BLOCK) : nearby;
    const candidates = collectViewportCandidates(sourceElements, source);
    source.queue = buildViewportQueue(candidates);
    showStatus();
    void processQueue();
  }

  function createQuickUi() {
    const overlay = document.createElement('div');
    overlay.className = 'sb2api-quick-overlay';
    overlay.hidden = true;
    const dialog = document.createElement('div');
    dialog.className = 'sb2api-quick-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'sb2api-quick-title');
    const head = document.createElement('div');
    head.className = 'sb2api-quick-head';
    const title = document.createElement('div');
    title.className = 'sb2api-quick-title';
    title.id = 'sb2api-quick-title';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'sb2api-quick-close';
    close.setAttribute('aria-label', '关闭划词翻译');
    close.textContent = '×';
    head.append(title, close);
    const sourceWrap = document.createElement('div');
    sourceWrap.className = 'sb2api-quick-source-wrap';
    const sourceLabel = document.createElement('span');
    sourceLabel.className = 'sb2api-quick-label';
    sourceLabel.textContent = '原文';
    const source = document.createElement('div');
    source.className = 'sb2api-quick-source';
    sourceWrap.append(sourceLabel, source);
    const output = document.createElement('div');
    output.className = 'sb2api-quick-output';
    const outputLabel = document.createElement('span');
    outputLabel.className = 'sb2api-quick-label';
    outputLabel.textContent = '译文';
    const body = document.createElement('div');
    body.className = 'sb2api-quick-body';
    const loading = document.createElement('div');
    loading.className = 'sb2api-quick-loading';
    loading.setAttribute('role', 'status');
    const loadingHead = document.createElement('div');
    loadingHead.className = 'sb2api-quick-loading-head';
    const spinner = document.createElement('span');
    spinner.className = 'sb2api-quick-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const loadingText = document.createElement('span');
    loadingText.textContent = '正在翻译…';
    loadingHead.append(spinner, loadingText);
    loading.append(loadingHead);
    for (const short of [false, true, false]) {
      const line = document.createElement('span');
      line.className = short ? 'sb2api-skeleton-line is-short' : 'sb2api-skeleton-line';
      line.setAttribute('aria-hidden', 'true');
      loading.append(line);
    }
    const translation = document.createElement('div');
    translation.className = 'sb2api-quick-translation';
    translation.hidden = true;
    const error = document.createElement('div');
    error.className = 'sb2api-quick-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    body.append(loading, translation, error);
    output.append(outputLabel, body);
    const actions = document.createElement('div');
    actions.className = 'sb2api-quick-actions';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'sb2api-quick-retry';
    retry.textContent = '重试';
    retry.hidden = true;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'sb2api-quick-copy';
    copy.textContent = '复制译文';
    copy.hidden = true;
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'sb2api-quick-done';
    done.textContent = '关闭';
    actions.append(retry, copy, done);
    dialog.append(head, sourceWrap, output, actions);
    overlay.append(dialog);
    overlay.addEventListener('click', event => {
      if (event.isTrusted && event.target === overlay) closeQuickPopup();
    });
    close.addEventListener('click', event => {
      if (event.isTrusted) closeQuickPopup();
    });
    done.addEventListener('click', event => {
      if (event.isTrusted) closeQuickPopup();
    });
    retry.addEventListener('click', event => {
      if (event.isTrusted) retryQuickTranslation();
    });
    copy.addEventListener('click', event => {
      if (event.isTrusted) void copyQuickTranslation(copy);
    });
    return { overlay, dialog, title, source, loading, translation, error, retry, copy, done, close };
  }

  function quickLanguage() {
    return String(settings.quickTranslateLanguage || '').trim();
  }

  function updateQuickButtonLabel() {
    const language = quickLanguage();
    quickButton.textContent = language ? `译成${language}` : '划词翻译';
    quickButton.title = language ? `框选文字翻译成${language}` : '划词翻译';
    quickButton.setAttribute('aria-label', quickButton.title);
  }

  function hideQuickButton() {
    quickButton.hidden = true;
    quickButton.style.visibility = '';
    quick.text = '';
  }

  function handleQuickMouseDown(event) {
    const target = event.target;
    if (target instanceof Node && (quickButton.contains(target) || quickUi.overlay.contains(target))) return;
    hideQuickButton();
  }

  function handleQuickMouseUp(event) {
    if (!event.isTrusted) return;
    const target = event.target;
    if (target instanceof Node && (quickButton.contains(target) || quickUi.overlay.contains(target))) return;
    if (target instanceof Node && (statusBox.contains(target) || selectionBox.contains(target))) {
      hideQuickButton();
      return;
    }
    if (quickPopupOpen()) return;
    if (event.button !== 0) {
      hideQuickButton();
      return;
    }
    setTimeout(maybeShowQuickButton, 0);
  }

  function maybeShowQuickButton() {
    if (!contentSettingsReady || !chrome.runtime?.id || !settings.quickTranslateEnabled) {
      hideQuickButton();
      return;
    }
    const language = quickLanguage();
    if (!language) {
      hideQuickButton();
      return;
    }
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount || selection.isCollapsed) {
      hideQuickButton();
      return;
    }
    const range = selection.getRangeAt(0).cloneRange();
    if (range.collapsed) {
      hideQuickButton();
      return;
    }
    const common = range.commonAncestorContainer;
    const root = common.nodeType === Node.TEXT_NODE ? common.parentElement : common;
    if (!(root instanceof Element) || root.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .sb2api-status, .sb2api-selection-translation, .sb2api-quick-trigger, .sb2api-quick-overlay')) {
      hideQuickButton();
      return;
    }
    const text = readQuickSelection(range);
    if (!text || text.length > 5000) {
      hideQuickButton();
      return;
    }
    const rect = quickSelectionRect(range);
    if (!rect) {
      hideQuickButton();
      return;
    }
    quick.text = text;
    positionQuickButton(rect);
  }

  function readQuickSelection(range) {
    const common = range.commonAncestorContainer;
    const root = common.nodeType === Node.TEXT_NODE ? common.parentElement : common;
    if (!root) return '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const pieces = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!parent || !range.intersectsNode(node) || parent.closest(QUICK_TEXT_EXCLUDED)) continue;
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : node.length;
      if (to > from) pieces.push(node.data.slice(from, to));
    }
    return pieces.join('').replace(/[ \t\f\v]+/g, ' ').replace(/\n[ \t]+/g, '\n').trim();
  }

  function quickSelectionRect(range) {
    const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
    const rect = rects[rects.length - 1] || range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return null;
    return rect;
  }

  function positionQuickButton(rect) {
    if (!document.body) {
      hideQuickButton();
      return;
    }
    updateQuickButtonLabel();
    if (!quickButton.isConnected) document.body.append(quickButton);
    quickButton.hidden = false;
    quickButton.style.visibility = 'hidden';
    quickButton.style.left = '0px';
    quickButton.style.top = '0px';
    const width = quickButton.offsetWidth;
    const height = quickButton.offsetHeight;
    const left = Math.min(Math.max(8, rect.right + 6), Math.max(8, innerWidth - width - 8));
    const top = Math.min(Math.max(8, rect.bottom + 6), Math.max(8, innerHeight - height - 8));
    quickButton.style.left = `${left}px`;
    quickButton.style.top = `${top}px`;
    quickButton.style.visibility = '';
  }

  function quickPopupOpen() {
    return quickUi.overlay.isConnected && !quickUi.overlay.hidden;
  }

  function openQuickPopup(text) {
    const language = quickLanguage();
    if (!settings.quickTranslateEnabled || !language || !text || !document.body) return;
    quick.requestId += 1;
    const requestId = quick.requestId;
    quick.lastText = text;
    quick.lastLanguage = language;
    quick.lastTranslation = '';
    quick.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    quickUi.title.textContent = `划词翻译 · 译成${language}`;
    quickUi.source.textContent = text;
    quickUi.copy.textContent = '复制译文';
    showQuickLoading();
    quickUi.overlay.hidden = false;
    document.body.append(quickUi.overlay);
    quickUi.close.focus({ preventScroll: true });
    void requestQuickTranslation(requestId);
  }

  function showQuickLoading() {
    quickUi.loading.hidden = false;
    quickUi.translation.hidden = true;
    quickUi.translation.textContent = '';
    quickUi.error.hidden = true;
    quickUi.error.textContent = '';
    quickUi.retry.hidden = true;
    quickUi.copy.hidden = true;
    quickUi.dialog.dataset.state = 'loading';
    quickUi.dialog.setAttribute('aria-busy', 'true');
  }

  function showQuickTranslation(translation) {
    quick.lastTranslation = translation;
    quickUi.loading.hidden = true;
    quickUi.error.hidden = true;
    quickUi.error.textContent = '';
    quickUi.translation.textContent = translation;
    quickUi.translation.hidden = false;
    quickUi.retry.hidden = true;
    quickUi.copy.hidden = false;
    quickUi.copy.textContent = '复制译文';
    quickUi.dialog.dataset.state = 'done';
    quickUi.dialog.setAttribute('aria-busy', 'false');
  }

  function showQuickError(message) {
    quick.lastTranslation = '';
    quickUi.loading.hidden = true;
    quickUi.translation.hidden = true;
    quickUi.translation.textContent = '';
    quickUi.error.textContent = message;
    quickUi.error.hidden = false;
    quickUi.copy.hidden = true;
    quickUi.retry.hidden = false;
    quickUi.dialog.dataset.state = 'error';
    quickUi.dialog.setAttribute('aria-busy', 'false');
  }

  async function requestQuickTranslation(requestId) {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'QUICK_TRANSLATE', text: quick.lastText });
      if (requestId !== quick.requestId || !quickPopupOpen()) return;
      if (!response?.ok) throw new Error(response?.error || '翻译请求失败，请重试');
      const translation = typeof response.translation === 'string' ? response.translation.trim() : '';
      if (!translation) throw new Error('模型没有返回有效译文');
      showQuickTranslation(translation);
    } catch (error) {
      if (requestId !== quick.requestId || !quickPopupOpen()) return;
      showQuickError(error?.message || '翻译失败，请重试');
    }
  }

  function retryQuickTranslation() {
    if (!quickPopupOpen() || !quick.lastText) return;
    quick.requestId += 1;
    const requestId = quick.requestId;
    quick.lastTranslation = '';
    showQuickLoading();
    void requestQuickTranslation(requestId);
  }

  function closeQuickPopup() {
    if (!quickUi.overlay.isConnected && quickUi.overlay.hidden) return;
    quick.requestId += 1;
    quick.lastText = '';
    quick.lastTranslation = '';
    quickUi.overlay.hidden = true;
    quickUi.overlay.remove();
    quickUi.source.textContent = '';
    quickUi.translation.textContent = '';
    quickUi.error.textContent = '';
    quickUi.loading.hidden = false;
    quickUi.translation.hidden = true;
    quickUi.error.hidden = true;
    quickUi.retry.hidden = true;
    quickUi.copy.hidden = true;
    quickUi.copy.textContent = '复制译文';
    quickUi.dialog.removeAttribute('aria-busy');
    delete quickUi.dialog.dataset.state;
    const previousFocus = quick.previousFocus;
    quick.previousFocus = null;
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected && previousFocus !== document.body) {
      previousFocus.focus({ preventScroll: true });
    }
  }

  async function copyQuickTranslation(button) {
    const text = quick.lastTranslation;
    if (!text) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {}
    if (!copied) {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.append(area);
        area.select();
        copied = document.execCommand('copy');
        area.remove();
      } catch {
        copied = false;
      }
    }
    button.textContent = copied ? '已复制' : '复制失败';
    setTimeout(() => {
      if (button.isConnected) button.textContent = '复制译文';
    }, 1500);
  }

  function handlePageShortcut(event) {
    if (!chrome.runtime?.id) {
      document.removeEventListener('keydown', handlePageShortcut, true);
      return;
    }
    if (quickPopupOpen()) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeQuickPopup();
      }
      return;
    }
    const current = { primary: event.ctrlKey || event.metaKey, alt: event.altKey, shift: event.shiftKey, key: normalizeKey(event.key) };
    if (event.isComposing) return;
    if (!contentSettingsReady) {
      pendingShortcut = { current, targetEditable: isEditableTarget(event.target) };
      return;
    }
    activateShortcut(current, event.target, event);
  }

  function activateShortcut(current, target, event = null) {
    if (!settings.forceShortcutCapture && (target === true || isEditableTarget(target))) return;
    const shortcuts = settings.shortcuts || {};
    if (matchesShortcut(current, shortcuts.translatePage)) {
      if (event) consumeShortcut(event);
      handleMessage({ type: 'TOGGLE_PAGE_TRANSLATION' }, () => {});
      return;
    }
    if (matchesShortcut(current, shortcuts.toggleDisplayMode)) {
      if (event) consumeShortcut(event);
      toggleDisplayMode();
    }
  }

  function isEditableTarget(target) {
    return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target?.isContentEditable;
  }

  function consumeShortcut(event) {
    event.preventDefault();
    if (settings.forceShortcutCapture) event.stopImmediatePropagation();
    else event.stopPropagation();
  }

  function matchesShortcut(current, shortcut) {
    return shortcut?.key && current.primary === !!shortcut.primary && current.alt === !!shortcut.alt && current.shift === !!shortcut.shift && current.key === normalizeKey(shortcut.key);
  }

  function normalizeShortcuts(value) {
    const defaults = { translatePage: { primary: false, alt: false, shift: false, key: '' }, toggleDisplayMode: { primary: false, alt: false, shift: false, key: '' } };
    return ['translatePage', 'toggleDisplayMode'].reduce((result, key) => {
      const source = value?.[key];
      if (source && typeof source === 'object' && source.key) result[key] = { primary: !!source.primary, alt: !!source.alt, shift: !!source.shift, key: normalizeKey(source.key) };
      else result[key] = defaults[key];
      return result;
    }, {});
  }

  function normalizeKey(key) {
    if (key === ' ') return 'SPACE';
    if (String(key).startsWith('Arrow')) return String(key).slice(5).toUpperCase();
    return String(key || '').toUpperCase();
  }

  function normalizeShortParagraphs(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(500, Math.round(number))) : 10;
  }

  // Content scripts are standalone classic scripts and cannot import src/settings.js.
  function normalizePreload(value) {
    if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return 1;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(3, Math.round(number))) : 1;
  }

  function createToolbar() {
    const progress = document.createElement('div');
    progress.className = 'sb2api-progress';
    progress.setAttribute('role', 'progressbar');
    progress.setAttribute('aria-label', '翻译进度');
    progress.hidden = true;
    const progressBar = document.createElement('span');
    progress.append(progressBar);
    statusBox.append(progress);
    function control(label, action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', event => {
        if (event.isTrusted) action();
      });
      statusBox.append(button);
      return button;
    }
    const details = document.createElement('div');
    details.className = 'sb2api-status__text';
    details.hidden = true;
    const summary = control('', () => {
      details.hidden = !details.hidden;
      summary.setAttribute('aria-expanded', String(!details.hidden));
    });
    summary.className = 'sb2api-summary';
    summary.setAttribute('aria-expanded', 'false');
    summary.setAttribute('aria-live', 'polite');
    summary.title = '查看翻译进度和队列';
    const mode = control('', toggleDisplayMode);
    mode.className = 'sb2api-mode';
    mode.title = '切换双语对照、仅译文和仅原文';
    const playback = control('', () => auto.paused || manual.paused ? resume() : pause());
    const retry = control('重试失败', retryFailed);
    const close = control('关闭', closeReading);
    close.title = '关闭译文，页面只保留原文';
    const dismiss = control('关闭选区译文', () => {
      clearSelectionBox();
      dismiss.hidden = true;
    });
    statusBox.append(details);
    return { summary, mode, playback, retry, close, dismiss, details, progress, progressBar };
  }

  function showStatus(message = state.message) {
    if (!document.body) return;
    const enabled = settings.autoTranslateOnScroll;
    const lazy = manual.lazy;
    const paused = auto.paused || manual.paused;
    const failed = manual.failed.length + auto.failed.length;
    const queued = manual.queue.length + auto.queue.length;
    const finished = manual.completed + manual.skipped;
    const manualInProgress = !lazy && manual.total > 0 && finished < manual.total &&
      (state.active === manual || manual.queue.length > 0 || manual.failed.length > 0);
    const working = !paused && !failed && Boolean(state.active || queued) && !message.startsWith('操作失败');
    const summary = lazy ? '整页按需翻译（只处理可见范围）'
      : enabled ? '自动翻译已开启' : '自动翻译已关闭';
    const progress = lazy
      ? `队列 ${queued} · 处理中 ${state.batch.length} · 失败 ${failed} · 已译 ${manual.completed} 段`
      : `队列 ${queued} · 处理中 ${state.batch.length} · 失败 ${failed}` +
        (manual.total ? ` · 已完成 ${Math.min(finished, manual.total)}/${manual.total}` : '');
    const detail = manual.error || auto.error || message;
    let label = enabled ? '自动翻译' : '自动翻译已关闭';
    if (lazy) label = manual.completed ? `按需翻译 · 已译 ${manual.completed} 段` : '按需翻译';
    if (message.startsWith('翻译完成') && !lazy) label = '翻译完成';
    if (state.active || queued) {
      if (manualInProgress) label = `翻译中 ${Math.min(finished, manual.total)}/${manual.total}`;
      else if (lazy) label = `按需翻译中${manual.completed ? ` · 已译 ${manual.completed} 段` : ''}`;
      else label = `翻译中 ${state.batch.length || queued}`;
    }
    if (paused) label = '已暂停';
    if (failed) label = `失败 ${failed}`;
    if (message.startsWith('操作失败')) label = '操作失败';
    if (toolbar.summary.textContent !== label) toolbar.summary.textContent = label;
    toolbar.summary.dataset.tone = failed ? 'error' : paused ? 'paused' : working ? 'busy' : 'normal';
    statusBox.dataset.busy = working ? 'true' : 'false';
    statusBox.setAttribute('aria-busy', String(working));
    toolbar.progress.hidden = !working;
    if (working && manualInProgress) {
      const percent = Math.round((Math.min(finished, manual.total) / manual.total) * 100);
      toolbar.progress.dataset.mode = 'determinate';
      toolbar.progress.setAttribute('aria-valuemin', '0');
      toolbar.progress.setAttribute('aria-valuemax', '100');
      toolbar.progress.setAttribute('aria-valuenow', String(percent));
      toolbar.progressBar.style.width = `${percent}%`;
    } else if (working) {
      toolbar.progress.dataset.mode = 'indeterminate';
      toolbar.progress.removeAttribute('aria-valuemin');
      toolbar.progress.removeAttribute('aria-valuemax');
      toolbar.progress.removeAttribute('aria-valuenow');
      toolbar.progressBar.style.width = '';
    }
    toolbar.mode.textContent = MODE_LABELS[state.displayMode];
    toolbar.mode.setAttribute('aria-label', `模式：${toolbar.mode.textContent}`);
    toolbar.playback.hidden = !paused && !enabled && !state.active && !queued && !lazy;
    toolbar.playback.textContent = paused ? '恢复' : enabled || lazy ? '暂停' : '停止';
    toolbar.retry.hidden = !failed || paused;
    toolbar.close.hidden = !lazy && Boolean(enabled || state.active || queued || failed);
    toolbar.dismiss.hidden = !selectionBox.isConnected || !toolbar.close.hidden ||
      selectionBox.getAttribute('aria-busy') === 'true';
    toolbar.details.textContent = [summary, progress, detail].filter(Boolean).join('\n');
    if (message.startsWith('操作失败')) {
      toolbar.details.hidden = false;
      toolbar.summary.setAttribute('aria-expanded', 'true');
    }
    if (!statusBox.isConnected) {
      // 扩展重载后旧状态条仍在 DOM 中，但它的操作按钮已失效。
      document.querySelector('body > .sb2api-status[role]')?.remove();
      document.body.append(statusBox);
    }
  }
})();
