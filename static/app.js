const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = {
  channels: [], channelId: readLocal('channelpilot-channel') || '',
  posts: [], analyses: [], feedback: {}, activeView: 'overview', lastResult: null,
  drafts: new Map(), draftChannelId: null, channelVersion: 0, workspaceRequest: 0,
  analyzing: false, visibleAnalysis: null,
};

// Render the final UI state immediately; motion never delays navigation or data.
const motion = {
  preference: matchMedia('(prefers-reduced-motion: reduce)'),
  running: new Map(),
  quick: 140, standard: 260, page: 360,
  ease: 'cubic-bezier(0.2, 0, 0, 1)', exit: 'cubic-bezier(0.3, 0, 1, 1)',
  cancel(element) {
    this.running.get(element)?.cancel();
    this.running.delete(element);
  },
  stopWithin(root) {
    for (const element of this.running.keys()) {
      if (root === element || root.contains(element)) this.cancel(element);
    }
  },
  play(element, keyframes, options = {}) {
    this.cancel(element);
    if (!element?.animate || this.preference.matches || !element.getClientRects().length) return null;
    const animation = element.animate(keyframes, {
      duration: this.standard, easing: this.ease, fill: 'backwards', ...options,
    });
    this.running.set(element, animation);
    const release = () => { if (this.running.get(element) === animation) this.running.delete(element); };
    animation.finished.then(release, release);
    return animation;
  },
  enter(element, {x = 0, y = 8, ...options} = {}) {
    const current = this.running.has(element) ? getComputedStyle(element) : null;
    return this.play(element, [
      current ? {opacity:current.opacity, transform:current.transform}
        : {opacity:0, transform:`translate3d(${x}px, ${y}px, 0)`},
      {opacity:1, transform:'none'},
    ], options);
  },
};

function updateTabIndicator(animate = false) {
  const tabs = $('.analysis-tabs');
  const selected = $('[aria-selected="true"]', tabs);
  const indicator = $('.tab-indicator', tabs);
  if (!indicator || !tabs.getClientRects().length) return;
  const before = getComputedStyle(indicator).transform;
  const after = `translateX(${selected.offsetLeft}px) scaleX(${selected.offsetWidth})`;
  indicator.style.transform = after;
  tabs.classList.add('has-motion-indicator');
  if (animate && before !== 'none') motion.play(indicator, [
    {transform:before}, {transform:after},
  ], {duration:motion.standard});
  else motion.cancel(indicator);
}
function animateOverviewChart() {
  $$('#trend-chart .bar').forEach((bar, index) => motion.play(bar, [
    {opacity:.4, transform:'scaleY(0.12)'}, {opacity:1, transform:'scaleY(1)'},
  ], {duration:motion.standard, delay:45 + index * 12}));
}
function setupMotion() {
  const styles = getComputedStyle(document.documentElement);
  for (const [key, token] of [['quick','quick'], ['standard','standard'], ['page','page']]) {
    motion[key] = parseFloat(styles.getPropertyValue(`--motion-${token}`)) || motion[key];
  }
  motion.ease = styles.getPropertyValue('--motion-ease').trim() || motion.ease;
  motion.exit = styles.getPropertyValue('--motion-exit').trim() || motion.exit;
  const indicator = document.createElement('span');
  indicator.className = 'tab-indicator'; indicator.setAttribute('aria-hidden', 'true');
  $('.analysis-tabs').append(indicator);
  motion.preference.addEventListener('change', () => {
    if (motion.preference.matches) {
      for (const element of motion.running.keys()) motion.cancel(element);
    }
    updateTabIndicator(false);
  });
  window.addEventListener('resize', () => { setHistoryOpen(false, false); updateTabIndicator(false); });
  document.fonts.ready.then(() => updateTabIndicator(false));
  $('#draft-attachments').addEventListener('toggle', event => {
    if (event.target.open) motion.enter($('.attachment-content'), {y:5, duration:motion.standard});
  });
  setHistoryOpen(false, false);
}

let editorPanels;
function setupEditorPanels() {
  const layout = $('.studio-layout');
  const handles = $$('[data-resize-panel]');
  const storageKey = 'channelpilot-editor-widths';
  const ranges = {history:{min:160, max:400}, results:{min:260, max:640}};
  let preferred = {history:null, results:null};
  try {
    const saved = JSON.parse(readLocal(storageKey) || '{}');
    for (const side of Object.keys(ranges)) {
      if (typeof saved?.[side] === 'number' && Number.isFinite(saved[side])) {
        preferred[side] = Math.max(ranges[side].min, Math.min(ranges[side].max, saved[side]));
      }
    }
  } catch (_) { /* Invalid saved settings fall back to the responsive defaults. */ }
  let effective = {}, bounds = {}, drag = null, frame = 0;
  const clamp = (value, min, max) => Math.round(Math.max(min, Math.min(max, value)));
  const sideBySide = () => matchMedia('(min-width: 851px)').matches;

  function sync() {
    if (!sideBySide() || !layout.getClientRects().length) return;
    const wide = matchMedia('(min-width: 1181px)').matches;
    const styles = getComputedStyle(layout);
    const budget = layout.clientWidth - 400 - (wide ? 16 : 8);
    let history = clamp(preferred.history ?? parseFloat(styles.getPropertyValue('--studio-history-default')), 160, 400);
    let results = clamp(preferred.results ?? parseFloat(styles.getPropertyValue('--studio-results-default')), 260, 640);
    if (wide && history + results > budget) {
      const ratio = Math.max(0, (budget - 160 - 260) / (history - 160 + results - 260));
      history = Math.floor(160 + (history - 160) * ratio);
      results = Math.floor(260 + (results - 260) * ratio);
    } else if (!wide) results = clamp(results, 260, Math.min(640, budget));
    effective = {history, results};
    bounds = {
      history:{min:160, max:wide ? Math.min(400, budget - results) : 400},
      results:{min:260, max:Math.min(640, budget - (wide ? history : 0))},
    };
    for (const handle of handles) {
      const side = handle.dataset.resizePanel;
      layout.style.setProperty(`--studio-${side}-width`, `${effective[side]}px`);
      handle.setAttribute('aria-valuemin', bounds[side].min);
      handle.setAttribute('aria-valuemax', bounds[side].max);
      handle.setAttribute('aria-valuenow', effective[side]);
      handle.setAttribute('aria-valuetext', `${effective[side]} пикселей`);
    }
    fitDocumentFields();
    updateTabIndicator(false);
  }
  function persist() {
    if (!writeLocal(storageKey, JSON.stringify(preferred))) toast('Ширина изменена, но сохранить её в браузере не удалось.', true);
  }
  function reset(side) { preferred[side] = null; sync(); persist(); }
  function setWidth(side, value) {
    preferred[side] = clamp(value, bounds[side].min, bounds[side].max);
    sync();
  }
  function move() {
    frame = 0;
    if (!drag) return;
    const direction = drag.side === 'history' ? 1 : -1;
    setWidth(drag.side, drag.startWidth + (drag.lastX - drag.startX) * direction);
  }
  function finish(commit = false) {
    if (!drag) return;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    if (commit) move();
    const previous = drag;
    drag = null;
    document.body.classList.remove('is-resizing-panels');
    previous.handle.classList.remove('is-resizing');
    if (previous.handle.hasPointerCapture(previous.pointerId)) previous.handle.releasePointerCapture(previous.pointerId);
    if (commit && effective[previous.side] !== previous.startWidth) persist();
    else { preferred = previous.original; sync(); }
  }
  for (const handle of handles) {
    const side = handle.dataset.resizePanel;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary || !sideBySide()) return;
      finish(false); sync();
      event.preventDefault();
      motion.cancel($('#view-studio'));
      handle.focus({preventScroll:true});
      drag = {side, handle, pointerId:event.pointerId, startX:event.clientX, lastX:event.clientX,
        startWidth:effective[side], original:{...preferred}};
      preferred = {...effective};
      handle.setPointerCapture(event.pointerId);
      handle.classList.add('is-resizing');
      document.body.classList.add('is-resizing-panels');
    });
    handle.addEventListener('pointermove', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      drag.lastX = event.clientX;
      if (!frame) frame = requestAnimationFrame(move);
    });
    handle.addEventListener('pointerup', event => {
      if (drag?.pointerId !== event.pointerId) return;
      drag.lastX = event.clientX;
      finish(true);
    });
    handle.addEventListener('pointercancel', () => finish(false));
    handle.addEventListener('lostpointercapture', () => finish(false));
    handle.addEventListener('dblclick', () => reset(side));
    handle.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey || event.altKey || !['ArrowLeft','ArrowRight','Home','End','Enter'].includes(event.key)) return;
      event.preventDefault();
      finish(false); sync();
      if (event.key === 'Enter') { reset(side); return; }
      preferred = {...effective};
      const direction = (event.key === 'ArrowRight' ? 1 : -1) * (side === 'history' ? 1 : -1);
      const value = event.key === 'Home' ? bounds[side].min : event.key === 'End' ? bounds[side].max
        : effective[side] + direction * (event.shiftKey ? 32 : 8);
      setWidth(side, value); persist();
    });
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drag) { event.preventDefault(); finish(false); }
  });
  window.addEventListener('blur', () => finish(false));
  window.addEventListener('resize', () => { finish(false); sync(); });
  sync();
  return {sync, cancel:() => finish(false)};
}

function readLocal(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}
function writeLocal(key, value) {
  try { localStorage.setItem(key, value); return true; } catch (_) { return false; }
}
function channelDraft(channelId = state.channelId) {
  if (!state.drafts.has(channelId)) {
    const stored = readLocal(`channelpilot-draft:${channelId}`);
    const example = stored === null ? state.channels.find(channel => channel.id === channelId)?.demo?.draft : null;
    let saved;
    try { saved = JSON.parse(stored || '{}'); } catch (_) { saved = {}; }
    const string = key => typeof saved?.[key] === 'string' ? saved[key] : '';
    state.drafts.set(channelId, {
      text: example?.text ?? string('text'), topic: example?.topic ?? string('topic'), description: example?.description ?? string('description'),
      hasImage: !!example?.image_url || saved?.hasImage === true, imageFile: undefined, imageRevision: 0,
      demoImageUrl: example?.image_url || '', isDemo: !!example || saved?.isDemo === true,
    });
  }
  return state.drafts.get(channelId);
}
function renderDraftStatus() {
  const draft = channelDraft();
  fitDocumentFields();
  $('#draft-index-title').textContent = draft.topic || draft.text.trim().split('\n')[0] || 'Без темы';
  const status = $('#draft-save-status');
  status.classList.toggle('save-error', !!(draft.textError || draft.imageError));
  status.textContent = draft.textError ? 'Не удалось сохранить текст. Не закрывайте страницу.'
    : draft.imagePending ? 'Сохраняем изображение…'
    : draft.imageLoading ? 'Восстанавливаем изображение…'
    : draft.imageError ? 'Текст сохранён. Не удалось сохранить или восстановить изображение.'
    : draft.text || draft.topic || draft.description || draft.hasImage ? 'Сохранено в этом браузере'
    : 'Черновик сохраняется автоматически';
}
function saveCurrentDraft() {
  if (!state.channelId || state.draftChannelId !== state.channelId) return;
  const draft = channelDraft();
  draft.text = $('#draft-text').value;
  draft.topic = $('#draft-topic').value;
  draft.description = $('#image-description').value;
  draft.textError = !writeLocal(`channelpilot-draft:${state.channelId}`, JSON.stringify({
    text: draft.text, topic: draft.topic, description: draft.description, hasImage: draft.hasImage,
    isDemo: draft.isDemo,
  }));
  $('#draft-count').textContent = `${number(draft.text.length)} символов`;
  renderDraftStatus();
}
let imageDatabase;
function draftImageStore(channelId, file, write = false) {
  if (!imageDatabase) imageDatabase = new Promise((resolve, reject) => {
    const opening = indexedDB.open('channelpilot-drafts', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('images');
    opening.onsuccess = () => {
      const db = opening.result;
      db.onversionchange = () => { db.close(); imageDatabase = undefined; };
      resolve(db);
    };
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => reject(new Error('Хранилище изображений занято другой вкладкой.'));
  });
  return imageDatabase.then(db => new Promise((resolve, reject) => {
    const transaction = db.transaction('images', write ? 'readwrite' : 'readonly');
    const store = transaction.objectStore('images');
    const operation = write ? (file ? store.put(file, channelId) : store.delete(channelId)) : store.get(channelId);
    transaction.oncomplete = () => resolve(operation.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Сохранение прервано.'));
  }));
}
async function saveDraftImage(file) {
  const channelId = state.channelId;
  const draft = channelDraft(channelId);
  draft.isDemo = false;
  draft.demoImageUrl = '';
  const revision = ++draft.imageRevision;
  draft.imageFile = file;
  draft.imageLoading = false;
  draft.hasImage = !!file;
  draft.imagePending = true;
  draft.imageError = false;
  saveCurrentDraft();
  try { await draftImageStore(channelId, file, true); }
  catch (_) { if (draft.imageRevision === revision) draft.imageError = true; }
  finally {
    if (draft.imageRevision === revision) draft.imagePending = false;
    if (state.channelId === channelId) renderDraftStatus();
  }
}
async function restoreDraft() {
  const channelId = state.channelId, version = state.channelVersion;
  state.draftChannelId = channelId;
  const draft = channelDraft(channelId);
  $('#draft-text').value = draft.text;
  $('#draft-topic').value = draft.topic;
  $('#image-description').value = draft.description;
  $('#draft-attachments').open = !!(draft.description || draft.hasImage);
  $('#draft-count').textContent = `${number(draft.text.length)} символов`;
  clearImage(false);
  renderDraftStatus();
  if (draft.hasImage && draft.imageFile === undefined) {
    const revision = draft.imageRevision;
    draft.imageLoading = true;
    renderDraftStatus();
    try {
      let file;
      if (draft.demoImageUrl) {
        const response = await fetch(draft.demoImageUrl);
        if (!response.ok) throw new Error('Не удалось загрузить демо-изображение.');
        file = new File([await response.blob()], draft.demoImageUrl.split('/').pop(), {type:'image/png'});
        if (revision !== draft.imageRevision) return;
        await draftImageStore(channelId, file, true);
      } else file = await draftImageStore(channelId);
      if (revision !== draft.imageRevision) return;
      draft.imageFile = file instanceof Blob ? file : null;
      draft.imageError = !draft.imageFile;
    } catch (_) { if (revision === draft.imageRevision) draft.imageError = true; }
    finally { if (revision === draft.imageRevision) draft.imageLoading = false; }
  }
  if (state.channelId !== channelId || state.channelVersion !== version) return;
  if (draft.imageFile) showDraftImage(draft.imageFile);
  if (draft.isDemo && !draft.imageError) saveCurrentDraft();
  renderDraftStatus();
}
function resetResults() {
  state.visibleAnalysis = null;
  $('#results-content').replaceChildren();
  $('#results-content').classList.add('hidden');
  $('#results-empty').classList.remove('hidden');
  selectAnalysisTab('suggestions');
  renderHistorySelection();
}
async function activateChannel(channelId) {
  setHistoryOpen(false, false);
  if (channelId !== state.channelId || state.draftChannelId === null) {
    saveCurrentDraft();
    state.channelId = channelId;
    state.channelVersion += 1;
    state.lastResult = null;
    state.posts = []; state.analyses = []; state.feedback = {};
    resetResults();
    $('#post-search').value = '';
    $('#history-file').value = '';
    $('#import-file-label').textContent = 'Выберите файл или перетащите сюда';
    $('#import-report').classList.remove('hidden');
    $('#quality-details').replaceChildren();
    $('#quality-details').classList.add('hidden');
    $('#quality-status').className = 'quality-status';
    $('#quality-status').textContent = 'ожидает';
    $('#settings-feedback').textContent = '';
    renderOverview(); renderPosts(); renderRecentAnalyses(); renderSettings();
    if (channelId) void restoreDraft();
  }
  renderChannelSwitcher();
  updateExportLinks();
  showEmpty();
  if (channelId) await loadWorkspaceData();
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}
function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="/assets/icons.svg#${escapeHtml(name)}"></use></svg>`;
}
function number(value, decimals = 0) {
  if (value === null || value === undefined || value === '') return '—';
  return new Intl.NumberFormat('ru-RU', {maximumFractionDigits: decimals}).format(value);
}
function percent(value) { return value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`; }
function date(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value).slice(0, 16).replace('T', ' ') : new Intl.DateTimeFormat('ru-RU', {day:'2-digit', month:'short', year:'numeric'}).format(parsed);
}
function timeAgo(value) {
  if (!value) return 'Дата не указана';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value).slice(0, 16).replace('T', ' ') : new Intl.DateTimeFormat('ru-RU', {day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit'}).format(parsed);
}
function toast(message, error = false) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.toggle('error', error);
  element.classList.add('visible');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove('visible'), 3200);
}
async function request(url, options = {}) {
  const response = await fetch(url, options);
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(payload?.error || `Ошибка запроса (${response.status})`);
  return payload;
}
function currentChannel() { return state.channels.find(channel => channel.id === state.channelId) || null; }
function showEmpty() {
  const empty = state.channels.length === 0;
  $('#empty-state').classList.toggle('hidden', !empty);
  $('#workspace').classList.toggle('hidden', empty);
  $('#add-channel-button').classList.toggle('has-channel', !empty);
}
function renderChannelSwitcher() {
  if (!state.channels.some(channel => channel.id === state.channelId)) state.channelId = state.channels[0]?.id || '';
  writeLocal('channelpilot-channel', state.channelId);
  const channel = currentChannel();
  $('#channel-avatar').innerHTML = channelAvatar(channel);
  $('#channel-avatar').classList.toggle('channel-avatar-stone', channel?.demo?.tone === 'stone');
  $('#current-channel-name').textContent = channel?.name || 'Выберите канал';
  $('#current-channel-demo').classList.toggle('hidden', !channel?.demo);
  $('#workspace-mode-label').textContent = state.channels.some(item => item.demo) ? 'Демо-пространство' : 'Локальное пространство';
  $('#channel-menu-count').textContent = number(state.channels.length);
  $('#channel-options').innerHTML = state.channels.length ? state.channels.map(item => `<button type="button" class="channel-option" role="menuitemradio" aria-checked="${item.id === state.channelId}" tabindex="-1" data-channel-id="${escapeHtml(item.id)}"><span class="channel-avatar ${item.demo?.tone === 'stone' ? 'channel-avatar-stone' : ''}" aria-hidden="true">${channelAvatar(item)}</span><span class="channel-option-copy"><strong>${escapeHtml(item.name)}${item.demo ? '<span class="demo-tag">Демо</span>' : ''}</strong><span>${escapeHtml(item.demo?.subtitle || 'Локальный канал')}</span><small>${number(item.post_count || 0)} публикаций${item.audience_size ? ` · ${number(item.audience_size)} подписчиков` : ''}</small></span><span class="channel-option-check" aria-hidden="true">${item.id === state.channelId ? icon('check') : ''}</span></button>`).join('') : '<p class="channel-menu-empty" role="presentation">Создайте канал, чтобы начать работу.</p>';
}
function channelAvatar(channel) {
  const mark = channel?.demo?.mark || (channel?.name || 'C').trim().charAt(0).toUpperCase();
  return `<span>${escapeHtml(mark)}</span>`;
}
function setChannelMenu(open, focus = false) {
  const menu = $('#channel-menu');
  $('#channel-switcher').setAttribute('aria-expanded', String(open));
  if (!open) { motion.stopWithin(menu); menu.classList.add('hidden'); return; }
  menu.classList.remove('hidden');
  motion.enter(menu, {y:-6});
  if (focus) ($('[aria-checked="true"]', menu) || $('[role="menuitemradio"], [role="menuitem"]', menu))?.focus();
}
async function loadChannels(preferredChannelId) {
  const payload = await request('/api/channels');
  state.channels = payload.channels || [];
  const requested = preferredChannelId ?? state.channelId;
  const channelId = state.channels.some(channel => channel.id === requested) ? requested : state.channels[0]?.id || '';
  await activateChannel(channelId);
}
async function loadWorkspaceData() {
  if (!state.channelId) return;
  const selectedChannel = state.channelId;
  const requestId = ++state.workspaceRequest;
  const channelId = encodeURIComponent(selectedChannel);
  const [postsPayload, analysisPayload] = await Promise.all([
    request(`/api/posts?channel_id=${channelId}`),
    request(`/api/analyses?channel_id=${channelId}`),
  ]);
  if (state.channelId !== selectedChannel || state.workspaceRequest !== requestId) return;
  state.posts = postsPayload.posts || [];
  state.analyses = analysisPayload.analyses || [];
  state.feedback = analysisPayload.feedback || {};
  renderOverview();
  renderPosts();
  renderRecentAnalyses();
  renderSettings();
  updateExportLinks();
  if (currentChannel()?.demo) {
    renderDemoQuality();
    const draft = channelDraft();
    const example = state.analyses.find(item => item.draft_text === draft.text && item.topic === draft.topic);
    if (draft.isDemo && example && !state.visibleAnalysis) {
      state.lastResult = {analysisId:example.id, channelId:selectedChannel, draftText:example.draft_text, topic:example.topic, result:example.result};
      renderAnalysis(state.lastResult);
    }
  }
}
function renderDemoQuality() {
  if (!$('#quality-details').classList.contains('hidden')) return;
  const withMetrics = state.posts.filter(post => post.views != null && post.observation_window_hours != null).length;
  const withImages = state.posts.filter(post => post.media_path).length;
  const complete = state.posts.length > 0 && withMetrics === state.posts.length && state.posts.every(post => post.text && post.published_at && post.metrics_at);
  $('#quality-status').textContent = complete ? 'готово' : 'есть пропуски';
  $('#quality-status').className = `quality-status ${complete ? 'good' : 'warn'}`;
  $('#import-report').classList.add('hidden');
  $('#quality-details').classList.remove('hidden');
  $('#quality-details').innerHTML = `<div class="quality-stats"><div class="quality-stat"><strong>${number(state.posts.length)}</strong><span>публикаций</span></div><div class="quality-stat"><strong>${number(withMetrics)}</strong><span>с метриками</span></div><div class="quality-stat"><strong>${number(withImages)}</strong><span>с изображениями</span></div></div><div class="quality-note ${complete ? 'success' : ''}">${icon(complete ? 'check' : 'warning-circle')} ${complete ? 'История готова для сравнения и разбора.' : 'Проверьте полноту текстов и метрик.'}</div><div class="quality-note">Демо-канал с синтетической исходной историей.</div>`;
}
function navigate(view) {
  const changed = state.activeView !== view;
  if (changed) editorPanels?.cancel();
  const previous = $(`[data-view-panel="${state.activeView}"]`);
  if (changed) motion.stopWithin(previous);
  setHistoryOpen(false, false);
  state.activeView = view;
  $$('.view').forEach(panel => panel.classList.toggle('active', panel.dataset.viewPanel === view));
  $$('.nav-item').forEach(button => {
    const active = button.dataset.view === view;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const titles = {overview:'Обзор', studio:'Редактор', library:'Библиотека постов', settings:'Профиль канала'};
  $('#topbar-section').textContent = titles[view] || 'Обзор';
  if (view === 'studio') { editorPanels?.sync(); fitDocumentFields(); }
  updateTabIndicator(false);
  window.scrollTo({top: 0, behavior: motion.preference.matches ? 'instant' : 'smooth'});
  if (changed) {
    motion.enter($(`[data-view-panel="${view}"]`), {y:8, duration:motion.page});
    if (view === 'overview') animateOverviewChart();
  }
}
function matchingPosts() {
  const channel = currentChannel();
  const windowHours = channel?.observation_window_hours;
  return state.posts.filter(post => post.views !== null && post.views !== undefined && windowHours && post.observation_window_hours !== null && Math.abs(Number(post.observation_window_hours) - Number(windowHours)) < 0.01);
}
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a,b) => a-b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function renderOverview() {
  const channel = currentChannel();
  if (!channel) return;
  $('#overview-channel-name').textContent = channel.name;
  const comparable = matchingPosts();
  const baseline = median(comparable.map(post => Number(post.views)));
  $('#metric-posts').textContent = number(channel.post_count || state.posts.length);
  $('#metric-posts-note').textContent = state.posts.length ? `${state.posts.filter(post => post.views !== null).length} записей с просмотрами` : 'Загрузите историю канала';
  $('#metric-baseline').textContent = baseline === null ? '—' : number(baseline);
  $('#metric-baseline-note').textContent = baseline === null ? 'Нужны просмотры за выбранное окно' : `Медиана · ${comparable.length} публикаций`;
  $('#metric-window').textContent = channel.observation_window_hours ? `${number(channel.observation_window_hours, 1)} ч` : '—';
  $('#metric-window-note').textContent = channel.observation_window_hours ? 'Единое окно для сравнения' : 'Задайте в настройках канала';
  $('#summary-channel-name').textContent = channel.name;
  $('#summary-audience').textContent = channel.audience_size ? `${number(channel.audience_size)} подписчиков` : 'Не указана';
  $('#summary-style').textContent = channel.style_notes || 'Не задан';
  $('#summary-feedback').textContent = state.feedback?.total ? `${state.feedback.helpful} полезно · ${state.feedback.not_helpful} нет` : 'Пока нет';
  const coverage = state.posts.length ? Math.round(state.posts.filter(post => post.views !== null && post.observation_window_hours !== null).length / state.posts.length * 100) : 0;
  $('#summary-quality-title').textContent = !state.posts.length ? 'Добавьте контекст' : coverage >= 70 ? 'Данные готовы к разбору' : 'Есть пропуски в истории';
  $('#summary-quality-copy').textContent = !state.posts.length ? 'Импортируйте публикации и метрики.' : `${coverage}% записей имеют просмотры и окно измерения.`;
  $('#trend-tag').textContent = comparable.length ? `${comparable.length} записей` : 'нет данных';
  $('#trend-window-legend').textContent = channel.observation_window_hours ? `Окно ${number(channel.observation_window_hours, 1)} ч` : 'Окно не задано';
  renderTrend(comparable);
}
function renderTrend(posts) {
  const chart = $('#trend-chart');
  const values = [...posts].sort((a,b) => String(a.published_at).localeCompare(String(b.published_at))).slice(-12);
  if (!values.length) {
    chart.className = 'trend-chart empty-chart';
    chart.innerHTML = '<span>Импортируйте публикации с просмотрами и единым окном измерения.</span>';
    return;
  }
  chart.className = 'trend-chart';
  const max = Math.max(...values.map(post => Number(post.views) || 0), 1);
  chart.innerHTML = values.map(post => {
    const value = Number(post.views) || 0;
    const height = Math.max(6, Math.round(value / max * 86));
    const label = `${date(post.published_at)}: ${number(value)} просмотров`;
    return `<div class="bar-wrap" tabindex="0" role="img" aria-label="${escapeHtml(label)}"><span class="bar-tooltip" aria-hidden="true">${number(value)} просмотров</span><div class="bar" style="height:${height}%"></div><span class="bar-label" aria-hidden="true">${escapeHtml(String(post.published_at || '').slice(8, 10))}.${escapeHtml(String(post.published_at || '').slice(5, 7))}</span></div>`;
  }).join('');
}
function renderRecentAnalyses() {
  const target = $('#recent-analyses');
  $('#overview-analysis-count').textContent = number(state.analyses.length);
  $('#studio-history-count').textContent = number(state.analyses.length);
  $('#studio-history').innerHTML = state.analyses.length ? state.analyses.map(item =>
    `<button type="button" class="studio-history-item" data-analysis-id="${Number(item.id)}" aria-pressed="false"><strong>${escapeHtml(item.topic || item.draft_text || 'Без темы')}</strong><small>${escapeHtml(timeAgo(item.created_at))}</small></button>`
  ).join('') : '<div class="empty-inline">Сохранённых разборов пока нет.</div>';
  renderHistorySelection();
  if (!state.analyses.length) {
    target.innerHTML = '<div class="empty-inline">Ваши разборы появятся здесь.</div>';
    return;
  }
  target.innerHTML = state.analyses.map(item => {
    const forecast = item.result?.forecast || {};
    return `<button type="button" class="recent-item" data-analysis-id="${Number(item.id)}"><span class="recent-item-main"><span class="recent-symbol">${icon('note-pencil')}</span><span class="recent-item-copy"><strong>${escapeHtml(item.topic || item.draft_text || 'Черновик без заголовка')}</strong><small>${escapeHtml(timeAgo(item.created_at))} · ${escapeHtml(forecast.mode === 'cold_start' ? 'межканальный ориентир' : forecast.mode === 'channel_history' ? 'история канала' : 'без прогноза')}</small></span></span><span class="recent-score">${forecast.expected_reach == null ? '—' : number(forecast.expected_reach)}<small>Открыть разбор</small></span></button>`;
  }).join('');
}
function openSavedAnalysis(analysisId) {
  const item = state.analyses.find(analysis => Number(analysis.id) === analysisId);
  if (!item) return;
  renderAnalysis({analysisId:item.id, channelId:item.channel_id, draftText:item.draft_text,
    topic:item.topic, createdAt:item.created_at, result:item.result, archived:true});
  navigate('studio');
  const heading = $('#analysis-heading');
  heading.focus({preventScroll:true});
  if (matchMedia('(max-width: 850px)').matches) $('#results-column').scrollIntoView({block:'start', behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
}
function renderHistorySelection() {
  const archivedId = state.visibleAnalysis?.archived ? Number(state.visibleAnalysis.analysisId) : null;
  const draftButton = $('#current-draft-button');
  draftButton.classList.toggle('active', archivedId === null);
  draftButton.setAttribute('aria-pressed', String(archivedId === null));
  $$('#studio-history [data-analysis-id]').forEach(button => {
    const active = Number(button.dataset.analysisId) === archivedId;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}
function selectAnalysisTab(key, animate = true) {
  const root = state.visibleAnalysis ? $('#results-content') : $('#results-empty');
  const changed = $('[data-analysis-tab][aria-selected="true"]').dataset.analysisTab !== key;
  $$('[data-analysis-tab]').forEach(button => {
    const active = button.dataset.analysisTab === key;
    const panel = $(`[data-analysis-panel="${button.dataset.analysisTab}"]`, root);
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    button.setAttribute('aria-controls', panel.id);
    panel.classList.toggle('hidden', !active);
  });
  updateTabIndicator(animate && changed);
  if (animate && changed) motion.enter($(`[data-analysis-panel="${key}"]`, root), {y:5});
}
function setHistoryOpen(open, animate = true) {
  const panel = $('#document-index'), button = $('#toggle-history-button');
  const wasOpen = button.getAttribute('aria-expanded') === 'true';
  if (animate && wasOpen === open) return;
  const compact = matchMedia('(max-width: 1180px)').matches;
  button.setAttribute('aria-expanded', String(open));
  panel.inert = compact && !open;
  if (open) {
    motion.cancel($('#view-studio'));
    panel.classList.remove('is-closing');
    panel.classList.add('history-open');
    if (compact && animate) motion.enter(panel, {x:-12, y:0});
    return;
  }
  const finish = () => {
    if (button.getAttribute('aria-expanded') !== 'false') return;
    panel.classList.remove('history-open', 'is-closing');
  };
  if (!animate || !wasOpen || !compact) { motion.cancel(panel); finish(); return; }
  panel.classList.add('is-closing');
  const current = getComputedStyle(panel);
  const animation = motion.play(panel, [
    {opacity:current.opacity, transform:current.transform}, {opacity:0, transform:'translateX(-8px)'},
  ], {duration:motion.quick, easing:motion.exit});
  if (animation) animation.finished.then(finish, finish);
  else finish();
}
function returnToDraft() {
  if (state.lastResult) renderAnalysis(state.lastResult);
  else resetResults();
  setHistoryOpen(false);
  $('#draft-text').focus();
}
function fitDocumentFields() {
  if (!$('#view-studio').classList.contains('active')) return;
  for (const selector of ['#draft-topic', '#draft-text']) {
    const field = $(selector);
    field.style.height = 'auto';
    field.style.height = `${field.scrollHeight}px`;
  }
}
function renderSettings() {
  const channel = currentChannel();
  if (!channel) return;
  $('#settings-name').value = channel.name || '';
  $('#settings-id').value = channel.id || '';
  $('#settings-audience').value = channel.audience_size || '';
  $('#settings-window').value = channel.observation_window_hours || '';
  $('#settings-style').value = channel.style_notes || '';
}
function renderPosts() {
  const query = ($('#post-search').value || '').trim().toLowerCase();
  const posts = state.posts.filter(post => !query || [post.text, post.topic, post.media_description].some(value => String(value || '').toLowerCase().includes(query)));
  $('#library-count').textContent = number(state.posts.length);
  $('#table-pagination').textContent = `${posts.length} показано`;
  const channel = currentChannel();
  $('#table-period').textContent = channel?.observation_window_hours ? `Окно ${number(channel.observation_window_hours, 1)} ч` : 'Все импортированные записи';
  updateImageProcessingButton();
  if (!posts.length) {
    $('#posts-table').innerHTML = `<tr><td colspan="6" class="table-empty">${state.posts.length ? 'По запросу ничего не найдено.' : 'История канала пока не загружена.'}</td></tr>`;
    return;
  }
  $('#posts-table').innerHTML = posts.slice(0, 100).map(post => {
    const text = post.text || post.media_description || 'Текст отсутствует';
    const subtitle = post.media_name ? `Медиа: ${post.media_name}` : (post.media_description || post.external_id || '');
    const reactions = [post.reactions, post.comments, post.forwards].filter(value => value !== null && value !== undefined).map(number).join(' · ') || '—';
    const thumb = post.media_path ? `<img class="post-thumb" src="/media/${encodeURIComponent(post.media_path)}" alt="" loading="lazy">` : '';
    return `<tr><td class="post-cell"><div class="post-cell-wrap">${thumb}<div class="post-cell-copy"><strong title="${escapeHtml(text)}">${escapeHtml(text.slice(0, 110))}</strong><small>${escapeHtml(subtitle)}</small></div></div></td><td>${escapeHtml(date(post.published_at))}</td><td class="view-cell" title="${post.metrics_at ? `Снимок метрик: ${escapeHtml(date(post.metrics_at))}` : 'Время снимка метрик не указано'}">${post.views == null ? '—' : number(post.views)}</td><td>${post.observation_window_hours == null ? '<span class="quality-status warn">не задано</span>' : `${number(post.observation_window_hours, 1)} ч`}</td><td>${reactions}</td><td>${escapeHtml(post.topic || '—')}</td></tr>`;
  }).join('');
}
function updateExportLinks() {
  const href = state.channelId ? `/api/export?channel_id=${encodeURIComponent(state.channelId)}` : '#';
  $('#export-button').href = href;
  $('#settings-export').onclick = () => { if (state.channelId) window.location.href = href; };
}
function setViewAndRefresh(view) {
  navigate(view);
  if (view === 'settings') renderSettings();
}
function initDate() {
  $('#today-label').textContent = new Intl.DateTimeFormat('ru-RU', {weekday:'long', day:'numeric', month:'long'}).format(new Date());
}
function setupNavigation() {
  $$('.nav-item').forEach(button => button.addEventListener('click', () => setViewAndRefresh(button.dataset.view)));
  $$('[data-view-link]').forEach(button => button.addEventListener('click', event => { event.preventDefault(); setViewAndRefresh(button.dataset.viewLink); }));
}
function openDialog(dialog) {
  dialog.classList.remove('is-closing');
  if (!dialog.open) {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }
  motion.enter(dialog, {y:12, duration:motion.page});
}
function closeDialog(dialog) {
  if (!dialog.open || dialog.classList.contains('is-closing')) return;
  dialog.classList.add('is-closing');
  const finish = () => {
    if (!dialog.classList.contains('is-closing')) return;
    dialog.classList.remove('is-closing');
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  };
  const current = getComputedStyle(dialog);
  const animation = motion.play(dialog, [
    {opacity:current.opacity, transform:current.transform}, {opacity:0, transform:'translateY(8px)'},
  ], {duration:motion.quick, easing:motion.exit});
  if (animation) animation.finished.then(finish, finish);
  else finish();
}
function setupDialogs() {
  $('#add-channel-button').addEventListener('click', () => { setChannelMenu(false); $('#channel-switcher').focus(); $('#channel-form').reset(); openDialog($('#channel-dialog')); });
  $('#empty-create-channel').addEventListener('click', () => { $('#channel-form').reset(); openDialog($('#channel-dialog')); });
  $('#help-button').addEventListener('click', () => openDialog($('#help-dialog')));
  $('#format-toggle').addEventListener('click', event => { event.preventDefault(); openDialog($('#format-dialog')); });
  $$('.close-dialog').forEach(button => button.addEventListener('click', () => closeDialog(button.closest('dialog'))));
  $$('.channel-dialog').forEach(dialog => {
    dialog.addEventListener('click', event => { if (event.target === dialog) closeDialog(dialog); });
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeDialog(dialog); });
  });
  $('#channel-form').addEventListener('submit', async event => {
    event.preventDefault();
    const name = $('#new-channel-name').value.trim();
    const audience = $('#new-channel-audience').value;
    try {
      const payload = await request('/api/channels', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name, audience_size:audience || null})});
      closeDialog($('#channel-dialog'));
      await loadChannels(payload.channel.id);
      toast('Канал создан. Можно импортировать историю.');
      setViewAndRefresh('library');
    } catch (error) { toast(error.message, true); }
  });
}
function setupChannelPicker() {
  const trigger = $('#channel-switcher'), menu = $('#channel-menu');
  trigger.addEventListener('click', event => setChannelMenu(trigger.getAttribute('aria-expanded') !== 'true', event.detail === 0));
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setChannelMenu(true, true); }
  });
  menu.addEventListener('click', async event => {
    const option = event.target.closest('[data-channel-id]');
    if (!option) return;
    setChannelMenu(false); trigger.focus({preventScroll:true});
    try { await activateChannel(option.dataset.channelId); }
    catch (error) { toast(`Не удалось загрузить канал: ${error.message}`, true); }
  });
  menu.addEventListener('keydown', event => {
    const items = $$('[role="menuitemradio"], [role="menuitem"]', menu);
    const index = items.indexOf(document.activeElement);
    let next;
    if (event.key === 'ArrowDown') next = (index + 1) % items.length;
    if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = items.length - 1;
    if (next !== undefined) { event.preventDefault(); items[next].focus(); }
    if (event.key === 'Escape') { event.preventDefault(); setChannelMenu(false); trigger.focus(); }
    if (event.key === 'Tab') { setChannelMenu(false); trigger.focus(); }
  });
  $('#add-channel-button').addEventListener('click', () => setChannelMenu(false));
  document.addEventListener('click', event => { if (!event.target.closest('.channel-block')) setChannelMenu(false); });
  document.addEventListener('focusin', event => { if (!event.target.closest('.channel-block')) setChannelMenu(false); });
  window.addEventListener('resize', () => setChannelMenu(false));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && trigger.getAttribute('aria-expanded') === 'true') { setChannelMenu(false); trigger.focus(); }
  });
}
function setupSettings() {
  $('#settings-form').addEventListener('submit', async event => {
    event.preventDefault();
    const channel = currentChannel();
    if (!channel) return;
    const payload = {
      id: channel.id,
      name: $('#settings-name').value.trim(),
      audience_size: $('#settings-audience').value || null,
      observation_window_hours: $('#settings-window').value || null,
      style_notes: $('#settings-style').value.trim(),
    };
    try {
      const result = await request('/api/channels', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)});
      state.channels = state.channels.map(item => item.id === channel.id ? {...result.channel, demo:channel.demo, post_count:channel.post_count, posts_with_views:channel.posts_with_views} : item);
      renderChannelSwitcher();
      if (state.channelId === channel.id) {
        renderSettings(); renderOverview();
        $('#settings-feedback').textContent = 'Профиль сохранен';
        motion.enter($('#settings-feedback'), {y:3, duration:motion.standard});
        setTimeout(() => $('#settings-feedback').textContent = '', 2400);
      }
      toast('Настройки канала сохранены.');
    } catch (error) { toast(error.message, true); }
  });
}
function setupHistoryImport() {
  const input = $('#history-file');
  input.addEventListener('change', () => { $('#import-file-label').textContent = input.files[0]?.name || 'Выберите файл или перетащите сюда'; });
  const drop = $('#import-drop');
  for (const eventName of ['dragenter','dragover']) drop.addEventListener(eventName, event => { event.preventDefault(); drop.classList.add('dragging'); });
  for (const eventName of ['dragleave','drop']) drop.addEventListener(eventName, event => { event.preventDefault(); drop.classList.remove('dragging'); });
  drop.addEventListener('drop', event => {
    const file = event.dataTransfer.files[0];
    if (file) { input.files = event.dataTransfer.files; $('#import-file-label').textContent = file.name; }
  });
  $('#import-form').addEventListener('submit', async event => {
    event.preventDefault();
    const file = input.files[0];
    if (!file) return toast('Сначала выберите CSV или JSON файл.', true);
    const form = new FormData();
    const channelId = state.channelId, version = state.channelVersion;
    form.append('file', file);
    form.append('channel_id', state.channelId);
    const button = $('#import-button');
    button.disabled = true; button.innerHTML = '<span class="spinner"></span> Импортируем…';
    try {
      const response = await request('/api/import', {method:'POST', body:form});
      if (state.channelId === channelId && state.channelVersion === version) renderImportReport(response.report);
      await loadChannels();
      toast(`Импорт завершен: ${response.report.inserted} новых записей, ${response.report.updated} обновлено.`);
      if (state.channelId === channelId && state.channelVersion === version) {
        input.value = ''; $('#import-file-label').textContent = 'Выберите файл или перетащите сюда';
      }
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; button.innerHTML = `Импортировать историю ${icon('arrow-right')}`; }
  });
  $('#process-images-button').addEventListener('click', processHistoricalImages);
}
function renderImportReport(report) {
  const warnings = [];
  if (report.missing_text) warnings.push(`${number(report.missing_text)} без текста`);
  if (report.missing_published_at) warnings.push(`${number(report.missing_published_at)} без даты`);
  if (report.missing_views) warnings.push(`${number(report.missing_views)} без просмотров`);
  if (report.missing_metrics_at) warnings.push(`${number(report.missing_metrics_at)} без времени снимка метрик`);
  if (report.missing_observation_window) warnings.push(`${number(report.missing_observation_window)} без окна измерения`);
  if (report.missing_media_file) warnings.push(`${number(report.missing_media_file)} без файла медиа`);
  if (report.invalid) warnings.push(`${number(report.invalid)} пропущено`);
  const warningCount = report.missing_text + report.missing_published_at + report.missing_views + report.missing_metrics_at + report.missing_observation_window + report.missing_media_file + report.invalid;
  $('#quality-status').textContent = warningCount ? 'есть пропуски' : 'готово';
  $('#quality-status').className = `quality-status ${warningCount ? 'warn' : 'good'}`;
  $('#import-report').classList.add('hidden');
  const details = $('#quality-details'); details.classList.remove('hidden');
  details.innerHTML = `<div class="quality-stats"><div class="quality-stat"><strong>${number(report.rows_total)}</strong><span>строк в файле</span></div><div class="quality-stat"><strong>${number(report.inserted)}</strong><span>добавлено</span></div><div class="quality-stat"><strong>${number(report.updated)}</strong><span>обновлено</span></div></div>${warnings.length ? `<div class="quality-note-list">${warnings.map(item => `<div class="quality-note"><i>•</i>${escapeHtml(item)}</div>`).join('')}</div>` : `<div class="quality-note success">${icon('check')} Обязательных пропусков в метриках не обнаружено.</div>`}${report.channels?.length ? `<div class="quality-note">Каналы: ${escapeHtml(report.channels.join(', '))}</div>` : ''}`;
  if (report.issues?.length) {
    const issueMarkup = report.issues.slice(0, 4).map(issue => `<div class="quality-note"><i>!</i>${escapeHtml(issue.message)}</div>`).join('');
    details.insertAdjacentHTML('beforeend', `<div class="quality-note-list">${issueMarkup}</div>`);
  }
}
function computeImageFeatures(file) {
  return new Promise(resolve => {
    const finish = (image, cleanup = () => {}) => {
      try {
        const width = image.width || image.naturalWidth;
        const height = image.height || image.naturalHeight;
        if (!width || !height) { cleanup(); return resolve(null); }
        const side = 56;
        const canvas = document.createElement('canvas'); canvas.width = side; canvas.height = side;
        const context = canvas.getContext('2d', {willReadFrequently:true});
        context.drawImage(image, 0, 0, side, side);
        const pixels = context.getImageData(0, 0, side, side).data;
        const histogram = Array(64).fill(0); let brightness = 0; let saturation = 0; let visible = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const alpha = pixels[i + 3] / 255; if (!alpha) continue;
          const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
          const bin = Math.min(3, r >> 6) * 16 + Math.min(3, g >> 6) * 4 + Math.min(3, b >> 6);
          histogram[bin] += alpha; visible += alpha;
          brightness += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 * alpha;
          const max = Math.max(r,g,b), min = Math.min(r,g,b);
          saturation += (max ? (max-min)/max : 0) * alpha;
        }
        const total = visible || 1; histogram.forEach((value, index) => histogram[index] = Number((value / total).toFixed(5)));
        const richness = histogram.filter(value => value > 0.012).length / 64;
        cleanup();
        resolve({histogram, brightness:Number((brightness/total).toFixed(4)), saturation:Number((saturation/total).toFixed(4)), aspect_ratio:Number((width/height).toFixed(5)), color_richness:Number(richness.toFixed(4)), width, height});
      } catch (_) { cleanup(); resolve(null); }
    };
    if (window.createImageBitmap) {
      createImageBitmap(file).then(bitmap => finish(bitmap, () => bitmap.close())).catch(() => resolve(null));
    } else {
      const url = URL.createObjectURL(file); const image = new Image();
      image.onload = () => finish(image, () => URL.revokeObjectURL(url)); image.onerror = () => { URL.revokeObjectURL(url); resolve(null); }; image.src = url;
    }
  });
}
function setupDraftForm() {
  const text = $('#draft-text');
  for (const selector of ['#draft-text', '#draft-topic', '#image-description']) {
    $(selector).addEventListener('input', () => { channelDraft().isDemo = false; saveCurrentDraft(); });
  }
  const imageInput = $('#draft-image');
  imageInput.addEventListener('change', () => {
    const file = imageInput.files[0];
    if (!file) { clearImage(); return; }
    if (file.size > 12 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      toast(file.size > 12 * 1024 * 1024 ? 'Изображение больше 12 МБ.' : 'Выберите PNG, JPEG или WebP.', true);
      const previous = channelDraft().imageFile;
      clearImage(false);
      if (previous) showDraftImage(previous);
      return;
    }
    showDraftImage(file);
    void saveDraftImage(file);
  });
  $('#remove-image').addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); clearImage(); });
  const drop = $('#image-drop');
  for (const eventName of ['dragenter','dragover']) drop.addEventListener(eventName, event => { event.preventDefault(); drop.classList.add('dragging'); });
  for (const eventName of ['dragleave','drop']) drop.addEventListener(eventName, event => { event.preventDefault(); drop.classList.remove('dragging'); });
  drop.addEventListener('drop', event => {
    const file = event.dataTransfer.files[0]; if (!file || !file.type.startsWith('image/')) return;
    const transfer = new DataTransfer(); transfer.items.add(file); imageInput.files = transfer.files; imageInput.dispatchEvent(new Event('change'));
  });
  $('#draft-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (state.analyzing) return;
    if (!state.channelId) return toast('Сначала создайте или выберите канал.', true);
    const draftText = text.value.trim();
    if (!draftText) return toast('Введите текст черновика.', true);
    saveCurrentDraft();
    const channel = currentChannel(), version = state.channelVersion;
    const draft = channelDraft();
    if (draft.hasImage && !draft.imageFile) return toast('Изображение не восстановлено. Выберите его заново или удалите.', true);
    const file = draft.imageFile;
    const topic = $('#draft-topic').value.trim(), description = $('#image-description').value.trim();
    state.analyzing = true;
    const button = $('#analyze-button'); button.disabled = true; button.innerHTML = '<span class="spinner"></span> Анализируем…';
    button.setAttribute('aria-busy', 'true');
    try {
      const form = new FormData();
      form.append('channel_id', channel.id);
      form.append('text', draftText);
      form.append('topic', topic);
      form.append('media_description', description);
      if (channel.observation_window_hours) form.append('observation_window_hours', channel.observation_window_hours);
      if (file) {
        form.append('image', file, file.name);
        const features = await computeImageFeatures(file);
        form.append('image_features', JSON.stringify(features || {}));
      }
      const response = await request('/api/analyze', {method:'POST', body:form});
      if (state.channelId === channel.id && state.channelVersion === version) {
        state.lastResult = {analysisId:response.analysis_id, channelId:channel.id, draftText, topic, result:response.result};
        renderAnalysis(state.lastResult);
      }
      if (state.channelId === channel.id) await loadWorkspaceData();
      toast(`Разбор сохранён для канала «${channel.name}».`);
    } catch (error) { toast(error.message, true); }
    finally { state.analyzing = false; button.disabled = false; button.removeAttribute('aria-busy'); button.innerHTML = `Разобрать ${icon('arrow-right')}`; }
  });
}
function showDraftImage(file) {
  $('#draft-attachments').open = true;
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = URL.createObjectURL(file);
  const preview = $('#image-preview');
  preview.src = state.previewUrl;
  preview.classList.remove('hidden');
  $('#remove-image').classList.remove('hidden');
  $('#image-drop').classList.add('has-image');
  const transfer = new DataTransfer();
  transfer.items.add(file instanceof File ? file : new File([file], 'draft-image', {type:file.type}));
  $('#draft-image').files = transfer.files;
  $('.upload-copy').innerHTML = `<strong>${escapeHtml(file.name || 'Изображение черновика')}</strong><small>${number(file.size/1024)} КБ · изображение готово</small>`;
  motion.enter(preview, {y:4});
}
function clearImage(persist = true) {
  const input = $('#draft-image'); if (input) input.value = '';
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = '';
  const preview = $('#image-preview'); if (preview) { preview.src = ''; preview.classList.add('hidden'); }
  const remove = $('#remove-image'); if (remove) remove.classList.add('hidden');
  const drop = $('#image-drop'); if (drop) drop.classList.remove('has-image');
  const copy = $('.upload-copy'); if (copy) copy.innerHTML = '<strong>Перетащите изображение или <em>выберите файл</em></strong><small>PNG, JPG или WebP</small>';
  if (persist && state.channelId) void saveDraftImage(null);
}
function forecastHtml(forecast, windowHours) {
  const mode = forecast.mode === 'channel_history' ? 'История канала' : forecast.mode === 'cold_start' ? 'Межканальный ориентир' : 'Пока без прогноза';
  const expected = forecast.expected_reach == null ? '—' : number(forecast.expected_reach);
  const baseline = forecast.baseline_reach == null ? '—' : number(forecast.baseline_reach);
  const chance = percent(forecast.probability_above_baseline);
  const chanceText = forecast.probability_above_baseline == null ? 'Нет сопоставимой выборки' : 'выше указанного ориентира';
  const low = forecast.uncertainty_low == null ? '—' : number(forecast.uncertainty_low);
  const high = forecast.uncertainty_high == null ? '—' : number(forecast.uncertainty_high);
  const sampleSize = forecast.forecast_sample_size ?? forecast.sample_size ?? 0;
  const probabilityWidth = forecast.probability_above_baseline == null ? 0 : Math.round(Math.max(0, Math.min(1, forecast.probability_above_baseline)) * 100);
  const windowLabel = windowHours ? `${number(windowHours, 1)} ч` : 'не задано';
  const caveat = forecast.caveat || 'Оценка отражает только доступную историю и не гарантирует результат публикации.';
  return `<article class="panel forecast-card"><div class="forecast-heading"><div><div class="eyebrow">ПРЕДВАРИТЕЛЬНЫЙ ПРОГНОЗ</div><h2>Ожидаемый отклик</h2></div><span class="forecast-mode">${mode}</span></div><div class="forecast-figures"><div class="forecast-figure"><span>Ожидаемый охват</span><strong>${expected}</strong><small>${escapeHtml(forecast.reference || 'Прогноз недоступен')}</small></div><div class="forecast-figure"><span>Вероятность результата выше базы</span><strong>${chance}</strong><div class="probability-track"><i style="width:${probabilityWidth}%"></i></div><small>${escapeHtml(chanceText)}</small></div></div><div class="forecast-baseline"><span>Базовый охват · ${escapeHtml(windowLabel)}</span><strong>${baseline}</strong></div><div class="forecast-baseline"><span>Центральный диапазон</span><strong>${low} – ${high}</strong></div><div class="forecast-baseline"><span>Примеров, использованных в оценке</span><strong>${number(sampleSize)}</strong></div><p class="forecast-caveat">${escapeHtml(caveat)}${forecast.method ? ` Метод: ${escapeHtml(forecast.method)}.` : ''}</p></article>`;
}
function similarityCards(posts) {
  if (!posts?.length) return '<div class="empty-inline">В истории пока нет подходящих текстов для сравнения.</div>';
  return posts.map(post => {
    const title = post.topic || post.published_at || 'Публикация из истории';
    const clean = String(post.text || post.media_description || '').replace(/\s+/g,' ').trim();
    const imageScore = post.image_color_similarity == null ? '' : ` · цвета ${percent(post.image_color_similarity)}`;
    const metrics = post.views == null ? 'Метрики не указаны' : `${number(post.views)} просмотров${post.observation_window_hours == null ? '' : ` за ${number(post.observation_window_hours,1)} ч`}`;
    const thumb = post.media_path ? `<img class="similar-thumb" src="/media/${encodeURIComponent(post.media_path)}" alt="" loading="lazy">` : '';
    return `<article class="similar-post">${thumb}<div class="similar-post-content"><div class="similar-meta"><strong>${escapeHtml(title)}</strong><span class="similar-score">${percent(post.text_similarity)} текст${imageScore}</span></div><p>${escapeHtml(clean.slice(0,240) || 'Содержимое публикации не указано.')}${clean.length > 240 ? '…' : ''}</p><div class="similar-post-foot"><span>${escapeHtml(date(post.published_at))}</span><span>${escapeHtml(metrics)}</span><span>${number(post.reactions || 0)} реакций</span>${post.metrics_at ? `<span>срез ${escapeHtml(date(post.metrics_at))}</span>` : ''}</div></div></article>`;
  }).join('');
}
function recSymbol(type) { return icon(({visual:'image', topic:'stack-simple', style:'note-pencil', clarity:'text-align-left', tone:'users', text:'text-align-left', note:'compass'})[type] || 'note-pencil'); }
function recommendationCards(recommendations, analysisId) {
  return (recommendations || []).map((rec, index) => `<article class="recommendation" data-type="${escapeHtml(rec.type)}"><div class="rec-title-row"><span class="rec-icon">${recSymbol(rec.type)}</span><div><div class="rec-title">${escapeHtml(rec.title)}</div><p class="rec-detail">${escapeHtml(rec.detail)}</p><div class="rec-basis">Основание: ${escapeHtml(rec.basis || 'эвристика')}</div></div></div><div class="rec-feedback"><span>Полезно?</span><button class="feedback-button" data-feedback="1" data-analysis="${analysisId}" data-index="${index}" title="Полезная рекомендация">Да</button><button class="feedback-button negative" data-feedback="-1" data-analysis="${analysisId}" data-index="${index}" title="Неполезная рекомендация">Нет</button><span class="feedback-saved" id="feedback-${analysisId}-${index}"></span></div></article>`).join('');
}
function renderAnalysis(payload) {
  const result = payload.result;
  state.visibleAnalysis = payload;
  $('#results-empty').classList.add('hidden');
  const container = $('#results-content');
  motion.stopWithin(container);
  container.classList.remove('hidden');
  container.innerHTML = `
    <article class="panel analysis-source">
      <div class="eyebrow">${payload.archived ? 'СОХРАНЁННЫЙ РАЗБОР' : 'РЕЗУЛЬТАТ РАЗБОРА'}${payload.createdAt ? ` · ${escapeHtml(timeAgo(payload.createdAt))}` : ''}</div>
      <h2 id="analysis-heading" tabindex="-1">${escapeHtml(payload.topic || 'Разбор публикации')}</h2>
      <p class="analysis-context">${payload.archived ? 'Разбор из истории. Текущий черновик сохранён отдельно.' : 'После изменения текста запустите разбор заново.'}</p>
      <details><summary>Текст, который анализировали</summary><p class="analysis-original">${escapeHtml(payload.draftText)}</p>${result.draft_media_url ? `<img class="analysis-original-image" src="${escapeHtml(result.draft_media_url)}" alt="Изображение проанализированной публикации">` : ''}</details>
      ${payload.archived ? '<button type="button" class="subtle-link" id="return-to-draft">Вернуться к текущему черновику →</button>' : ''}
    </article>
    <div id="analysis-suggestions" data-analysis-panel="suggestions" role="tabpanel" aria-labelledby="tab-suggestions" tabindex="0"><article class="result-panel recommendations-panel"><h3 class="sr-only">Подсказки к черновику</h3><div class="recommendations-list">${recommendationCards(result.recommendations, payload.analysisId) || '<p class="empty-inline">Для этого разбора нет редакторских подсказок.</p>'}</div></article></div>
    <div id="analysis-reach" data-analysis-panel="reach" role="tabpanel" aria-labelledby="tab-reach" tabindex="0" class="hidden">${forecastHtml(result.forecast || {}, result.window_hours)}</div>
    <div id="analysis-similar" data-analysis-panel="similar" role="tabpanel" aria-labelledby="tab-similar" tabindex="0" class="hidden"><article class="result-panel"><div class="panel-heading"><h2>Похожие публикации</h2><span class="panel-tag">${number(result.similar_posts?.length || 0)} примеров</span></div><div class="similar-list">${similarityCards(result.similar_posts)}</div></article></div>
    <div class="model-footnote">Разбор опирается на доступную историю канала. Оценка полезности подсказок сохраняется отдельно от прогноза.</div>`;
  selectAnalysisTab('suggestions', false);
  renderHistorySelection();
  $('#results-column').scrollTop = 0;
  motion.enter(container, {y:8, duration:motion.page});
  $('#return-to-draft')?.addEventListener('click', returnToDraft);
  container.querySelectorAll('[data-feedback]').forEach(button => button.addEventListener('click', async () => {
    const analysisId = Number(button.dataset.analysis), index = Number(button.dataset.index), rating = Number(button.dataset.feedback);
    const channelId = state.channelId, version = state.channelVersion;
    const siblings = [...container.querySelectorAll(`[data-analysis="${analysisId}"][data-index="${index}"]`)];
    siblings.forEach(item => item.disabled = true);
    try {
      await request('/api/feedback', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({analysis_id:analysisId, recommendation_index:index, rating})});
      if (state.visibleAnalysis === payload) {
        siblings.forEach(item => { item.classList.toggle('selected', item === button); item.setAttribute('aria-pressed', String(item === button)); });
        $(`#feedback-${analysisId}-${index}`, container).textContent = 'Сохранено';
        motion.enter($(`#feedback-${analysisId}-${index}`, container), {y:3, duration:motion.standard});
      }
      const summary = await request(`/api/analyses?channel_id=${encodeURIComponent(channelId)}`);
      if (state.channelId !== channelId || state.channelVersion !== version) return;
      state.feedback = summary.feedback || {};
      renderOverview();
      toast('Оценка рекомендации сохранена локально.');
    } catch (error) { toast(error.message, true); }
    finally { siblings.forEach(item => item.disabled = false); }
  }));
}
function setupSearch() { $('#post-search').addEventListener('input', renderPosts); }
function updateImageProcessingButton() {
  const button = $('#process-images-button');
  if (!button) return;
  const pending = state.posts.filter(post => post.media_path && !post.image_features?.histogram).length;
  button.classList.toggle('hidden', pending === 0);
  button.textContent = `Подготовить визуальные признаки (${pending})`;
}
async function processHistoricalImages() {
  const channelId = state.channelId;
  const pending = state.posts.filter(post => post.media_path && !post.image_features?.histogram);
  if (!pending.length) return;
  const button = $('#process-images-button'); button.disabled = true;
  let processed = 0;
  try {
    for (const post of pending) {
      button.innerHTML = `<span class="spinner"></span> Обработка ${processed + 1} / ${pending.length}`;
      const response = await fetch(`/media/${encodeURIComponent(post.media_path)}`);
      if (!response.ok) continue;
      const blob = await response.blob();
      const extension = post.media_path.split('.').pop() || 'jpg';
      const file = new File([blob], post.media_name || `history-image.${extension}`, {type:blob.type || 'image/jpeg'});
      const features = await computeImageFeatures(file);
      if (!features) continue;
      await request('/api/posts/features', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({channel_id:channelId, post_id:post.id, image_features:features})});
      processed += 1;
    }
    await loadWorkspaceData();
    toast(`Готово: обработано изображений ${processed} из ${pending.length}.`);
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; updateImageProcessingButton(); }
}
function setupMisc() {
  window.addEventListener('resize', fitDocumentFields);
  document.fonts.ready.then(fitDocumentFields);
  for (const root of [$('#recent-analyses'), $('#studio-history')]) root.addEventListener('click', event => {
    const button = event.target.closest('[data-analysis-id]');
    if (button) openSavedAnalysis(Number(button.dataset.analysisId));
  });
  $('#current-draft-button').addEventListener('click', returnToDraft);
  $('#toggle-history-button').addEventListener('click', () => {
    const open = $('#toggle-history-button').getAttribute('aria-expanded') !== 'true';
    setHistoryOpen(open);
    if (open) $('#current-draft-button').focus();
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('#document-index, #toggle-history-button')) setHistoryOpen(false);
  });
  document.addEventListener('focusin', event => {
    if (!event.target.closest('#document-index, #toggle-history-button')) setHistoryOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('#toggle-history-button').getAttribute('aria-expanded') === 'true') {
      setHistoryOpen(false); $('#toggle-history-button').focus();
    }
  });
  const tabs = $$('[data-analysis-tab]');
  tabs.forEach((button, index) => {
    button.addEventListener('click', () => selectAnalysisTab(button.dataset.analysisTab));
    button.addEventListener('keydown', event => {
      let next;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = tabs.length - 1;
      if (next !== undefined) { event.preventDefault(); selectAnalysisTab(tabs[next].dataset.analysisTab); tabs[next].focus(); }
    });
  });
  $('#export-button').addEventListener('click', event => { if (!state.channelId) { event.preventDefault(); toast('Сначала выберите канал.', true); } });
  $('#settings-export').addEventListener('click', () => { if (!state.channelId) toast('Сначала выберите канал.', true); });
  $('#help-button').setAttribute('aria-label', 'Ограничения и точность прототипа');
}
async function boot() {
  setupMotion();
  editorPanels = setupEditorPanels();
  initDate(); setupNavigation(); setupDialogs(); setupChannelPicker(); setupSettings(); setupHistoryImport(); setupDraftForm(); setupSearch(); setupMisc();
  try {
    await request('/api/health'); await loadChannels();
    motion.enter(state.channels.length ? $('[data-view-panel].active') : $('#empty-state'), {duration:motion.page});
    if (state.channels.length) animateOverviewChart();
  }
  catch (error) { toast(`Не удалось подключиться к локальному серверу: ${error.message}`, true); }
}
boot();
