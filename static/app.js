const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = {
  channels: [], channelId: localStorage.getItem('channelpilot-channel') || '',
  posts: [], analyses: [], feedback: {}, activeView: 'overview', lastResult: null,
};

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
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
function updateChannelSelect() {
  const select = $('#channel-select');
  select.innerHTML = state.channels.length
    ? state.channels.map(channel => `<option value="${escapeHtml(channel.id)}">${escapeHtml(channel.name)}</option>`).join('')
    : '<option value="">Нет каналов</option>';
  if (!state.channels.some(channel => channel.id === state.channelId)) state.channelId = state.channels[0]?.id || '';
  select.value = state.channelId;
  localStorage.setItem('channelpilot-channel', state.channelId);
  $('#channel-avatar').textContent = (currentChannel()?.name || 'C').trim().charAt(0).toUpperCase();
}
async function loadChannels() {
  const payload = await request('/api/channels');
  state.channels = payload.channels || [];
  updateChannelSelect();
  showEmpty();
  if (state.channelId) await loadWorkspaceData();
}
async function loadWorkspaceData() {
  if (!state.channelId) return;
  const channelId = encodeURIComponent(state.channelId);
  const [postsPayload, analysisPayload] = await Promise.all([
    request(`/api/posts?channel_id=${channelId}`),
    request(`/api/analyses?channel_id=${channelId}`),
  ]);
  state.posts = postsPayload.posts || [];
  state.analyses = analysisPayload.analyses || [];
  state.feedback = analysisPayload.feedback || {};
  renderOverview();
  renderPosts();
  renderRecentAnalyses();
  renderSettings();
  updateExportLinks();
}
function navigate(view) {
  state.activeView = view;
  $$('.view').forEach(panel => panel.classList.toggle('active', panel.dataset.viewPanel === view));
  $$('.nav-item').forEach(button => button.classList.toggle('active', button.dataset.view === view));
  const titles = {overview:'Обзор', studio:'Черновик', library:'История постов', settings:'Настройки'};
  $('#topbar-section').textContent = titles[view] || 'Обзор';
  window.scrollTo({top: 0, behavior: 'smooth'});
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
    return `<div class="bar-wrap" title="${escapeHtml(date(post.published_at))}: ${number(value)} просмотров"><div class="bar" style="height:${height}%"></div><span class="bar-label">${escapeHtml(String(post.published_at || '').slice(5, 10))}</span></div>`;
  }).join('');
}
function renderRecentAnalyses() {
  const target = $('#recent-analyses');
  if (!state.analyses.length) {
    target.innerHTML = '<div class="empty-inline">Ваши разборы появятся здесь.</div>';
    return;
  }
  target.innerHTML = state.analyses.slice(0, 4).map(item => {
    const forecast = item.result?.forecast || {};
    return `<article class="recent-item"><div class="recent-item-main"><span class="recent-symbol">✳</span><div><strong>${escapeHtml(item.topic || item.draft_text || 'Черновик без заголовка')}</strong><small>${escapeHtml(timeAgo(item.created_at))} · ${escapeHtml(forecast.mode === 'cold_start' ? 'межканальный ориентир' : forecast.mode === 'channel_history' ? 'история канала' : 'без прогноза')}</small></div></div><span class="recent-score">${forecast.expected_reach == null ? '—' : number(forecast.expected_reach)}</span></article>`;
  }).join('');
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
function openDialog(dialog) { if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', ''); }
function closeDialog(dialog) { if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open'); }
function setupDialogs() {
  $('#add-channel-button').addEventListener('click', () => { $('#channel-form').reset(); openDialog($('#channel-dialog')); });
  $('#empty-create-channel').addEventListener('click', () => { $('#channel-form').reset(); openDialog($('#channel-dialog')); });
  $('#help-button').addEventListener('click', () => openDialog($('#help-dialog')));
  $('#format-toggle').addEventListener('click', event => { event.preventDefault(); openDialog($('#format-dialog')); });
  $$('.close-dialog').forEach(button => button.addEventListener('click', () => closeDialog(button.closest('dialog'))));
  $$('.channel-dialog').forEach(dialog => dialog.addEventListener('click', event => { if (event.target === dialog) closeDialog(dialog); }));
  $('#channel-form').addEventListener('submit', async event => {
    event.preventDefault();
    const name = $('#new-channel-name').value.trim();
    const audience = $('#new-channel-audience').value;
    try {
      const payload = await request('/api/channels', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({name, audience_size:audience || null})});
      closeDialog($('#channel-dialog'));
      await loadChannels();
      state.channelId = payload.channel.id;
      updateChannelSelect();
      await loadWorkspaceData();
      toast('Канал создан. Можно импортировать историю.');
      setViewAndRefresh('library');
    } catch (error) { toast(error.message, true); }
  });
}
function setupChannelPicker() {
  $('#channel-select').addEventListener('change', async event => {
    state.channelId = event.target.value;
    localStorage.setItem('channelpilot-channel', state.channelId);
    $('#channel-avatar').textContent = (currentChannel()?.name || 'C').trim().charAt(0).toUpperCase();
    await loadWorkspaceData();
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
      state.channels = state.channels.map(item => item.id === channel.id ? {...result.channel, post_count:channel.post_count, posts_with_views:channel.posts_with_views} : item);
      updateChannelSelect();
      renderSettings(); renderOverview();
      $('#settings-feedback').textContent = 'Профиль сохранен';
      setTimeout(() => $('#settings-feedback').textContent = '', 2400);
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
    form.append('file', file);
    form.append('channel_id', state.channelId);
    const button = $('#import-button');
    button.disabled = true; button.innerHTML = '<span class="spinner"></span> Импортируем…';
    try {
      const response = await request('/api/import', {method:'POST', body:form});
      renderImportReport(response.report);
      await loadChannels();
      await loadWorkspaceData();
      toast(`Импорт завершен: ${response.report.inserted} новых записей, ${response.report.updated} обновлено.`);
      input.value = ''; $('#import-file-label').textContent = 'Выберите файл или перетащите сюда';
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; button.innerHTML = 'Импортировать историю <span>→</span>'; }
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
  details.innerHTML = `<div class="quality-stats"><div class="quality-stat"><strong>${number(report.rows_total)}</strong><span>строк в файле</span></div><div class="quality-stat"><strong>${number(report.inserted)}</strong><span>добавлено</span></div><div class="quality-stat"><strong>${number(report.updated)}</strong><span>обновлено</span></div></div>${warnings.length ? `<div class="quality-note-list">${warnings.map(item => `<div class="quality-note"><i>•</i>${escapeHtml(item)}</div>`).join('')}</div>` : '<div class="quality-note" style="margin-top:12px;color:#318e7c">✓ Обязательных пропусков в метриках не обнаружено.</div>'}${report.channels?.length ? `<div class="quality-note" style="margin-top:9px">Каналы: ${escapeHtml(report.channels.join(', '))}</div>` : ''}`;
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
  text.addEventListener('input', () => $('#draft-count').textContent = `${number(text.value.length)} символов`);
  const imageInput = $('#draft-image');
  imageInput.addEventListener('change', () => {
    const file = imageInput.files[0];
    if (!file) { clearImage(); return; }
    if (file.size > 12 * 1024 * 1024) { toast('Изображение больше 12 МБ.', true); imageInput.value = ''; return; }
    const preview = $('#image-preview');
    if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
    state.previewUrl = URL.createObjectURL(file);
    preview.src = state.previewUrl;
    preview.classList.remove('hidden'); $('#remove-image').classList.remove('hidden');
    $('#image-drop').classList.add('has-image');
    $('.upload-copy').innerHTML = `<strong>${escapeHtml(file.name)}</strong><small>${number(file.size/1024,0)} КБ · изображение готово</small>`;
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
    if (!state.channelId) return toast('Сначала создайте или выберите канал.', true);
    const draftText = text.value.trim();
    if (!draftText) return toast('Введите текст черновика.', true);
    const file = imageInput.files[0];
    const button = $('#analyze-button'); button.disabled = true; button.innerHTML = '<span class="spinner"></span> Анализируем…';
    try {
      const form = new FormData();
      form.append('channel_id', state.channelId);
      form.append('text', draftText);
      form.append('topic', $('#draft-topic').value.trim());
      form.append('media_description', $('#image-description').value.trim());
      if (currentChannel()?.observation_window_hours) form.append('observation_window_hours', currentChannel().observation_window_hours);
      if (file) {
        form.append('image', file, file.name);
        const features = await computeImageFeatures(file);
        form.append('image_features', JSON.stringify(features || {}));
      }
      const response = await request('/api/analyze', {method:'POST', body:form});
      state.lastResult = {analysisId:response.analysis_id, draftText, topic:$('#draft-topic').value.trim(), result:response.result};
      renderAnalysis(state.lastResult);
      const analysisPayload = await request(`/api/analyses?channel_id=${encodeURIComponent(state.channelId)}`);
      state.analyses = analysisPayload.analyses || []; state.feedback = analysisPayload.feedback || {};
      renderRecentAnalyses();
      toast('Разбор готов. Прогноз и рекомендации оценены отдельно.');
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; button.innerHTML = '<span class="button-spark">✳</span> Разобрать черновик <span class="button-arrow">→</span>'; }
  });
}
function clearImage() {
  const input = $('#draft-image'); if (input) input.value = '';
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = '';
  const preview = $('#image-preview'); if (preview) { preview.src = ''; preview.classList.add('hidden'); }
  const remove = $('#remove-image'); if (remove) remove.classList.add('hidden');
  const drop = $('#image-drop'); if (drop) drop.classList.remove('has-image');
  const copy = $('.upload-copy'); if (copy) copy.innerHTML = '<strong>Перетащите изображение или <em>выберите файл</em></strong><small>До 12 МБ · останется на этом устройстве</small>';
}
function forecastHtml(forecast, windowHours) {
  const mode = forecast.mode === 'channel_history' ? 'ИСТОРИЯ КАНАЛА' : forecast.mode === 'cold_start' ? 'ХОЛОДНЫЙ СТАРТ' : 'НЕДОСТАТОЧНО ДАННЫХ';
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
function recSymbol(type) { return ({visual:'◈', topic:'⌁', style:'✧', clarity:'≋', tone:'◌', text:'T', note:'i'})[type] || '✦'; }
function recommendationCards(recommendations, analysisId) {
  return (recommendations || []).map((rec, index) => `<article class="recommendation" data-type="${escapeHtml(rec.type)}"><div class="rec-title-row"><span class="rec-icon">${recSymbol(rec.type)}</span><div><div class="rec-title">${escapeHtml(rec.title)}</div><p class="rec-detail">${escapeHtml(rec.detail)}</p><div class="rec-basis">Основание: ${escapeHtml(rec.basis || 'эвристика')}</div></div></div><div class="rec-feedback"><span>Полезно?</span><button class="feedback-button" data-feedback="1" data-analysis="${analysisId}" data-index="${index}" title="Полезная рекомендация">Да</button><button class="feedback-button negative" data-feedback="-1" data-analysis="${analysisId}" data-index="${index}" title="Неполезная рекомендация">Нет</button><span class="feedback-saved" id="feedback-${analysisId}-${index}"></span></div></article>`).join('');
}
function renderAnalysis(payload) {
  const result = payload.result;
  $('#results-empty').classList.add('hidden');
  const container = $('#results-content'); container.classList.remove('hidden');
  const feedback = state.feedback || {};
  container.innerHTML = `${forecastHtml(result.forecast || {}, result.window_hours)}<article class="panel result-panel"><div class="panel-heading"><div><div class="eyebrow">ИСТОРИЯ КАНАЛА</div><h2>Похожие публикации</h2></div><span class="panel-tag">${number(result.similar_posts?.length || 0)} примеров</span></div><div class="similar-list">${similarityCards(result.similar_posts)}</div></article><article class="panel result-panel"><div class="panel-heading"><div><div class="eyebrow">РЕДАКТОРСКИЙ СЛОЙ</div><h2>Подсказки к черновику</h2></div><span class="panel-tag">отдельно от прогноза</span></div><div class="recommendations-list">${recommendationCards(result.recommendations, payload.analysisId)}</div></article><div class="model-footnote">${escapeHtml(result.model?.retrieval || '')}. ${escapeHtml(result.model?.visual_semantics || '')}. Рейтинг подсказок сохраняется локально для отдельной оценки полезности.</div>`;
  container.querySelectorAll('[data-feedback]').forEach(button => button.addEventListener('click', async () => {
    const analysisId = Number(button.dataset.analysis), index = Number(button.dataset.index), rating = Number(button.dataset.feedback);
    try {
      await request('/api/feedback', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({analysis_id:analysisId, recommendation_index:index, rating})});
      const siblings = container.querySelectorAll(`[data-analysis="${analysisId}"][data-index="${index}"]`);
      siblings.forEach(item => item.classList.toggle('selected', item === button));
      $(`#feedback-${analysisId}-${index}`).textContent = 'Сохранено';
      const summary = await request(`/api/analyses?channel_id=${encodeURIComponent(state.channelId)}`);
      state.feedback = summary.feedback || {};
      renderOverview();
      toast('Оценка рекомендации сохранена локально.');
    } catch (error) { toast(error.message, true); }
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
      await request('/api/posts/features', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({channel_id:state.channelId, post_id:post.id, image_features:features})});
      processed += 1;
    }
    await loadWorkspaceData();
    toast(`Готово: обработано изображений ${processed} из ${pending.length}.`);
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; updateImageProcessingButton(); }
}
function setupMisc() {
  $('#export-button').addEventListener('click', event => { if (!state.channelId) { event.preventDefault(); toast('Сначала выберите канал.', true); } });
  $('#settings-export').addEventListener('click', () => { if (!state.channelId) toast('Сначала выберите канал.', true); });
  $('#help-button').setAttribute('aria-label', 'Ограничения и точность прототипа');
}
async function boot() {
  initDate(); setupNavigation(); setupDialogs(); setupChannelPicker(); setupSettings(); setupHistoryImport(); setupDraftForm(); setupSearch(); setupMisc();
  try { await request('/api/health'); await loadChannels(); }
  catch (error) { toast(`Не удалось подключиться к локальному серверу: ${error.message}`, true); }
}
boot();
