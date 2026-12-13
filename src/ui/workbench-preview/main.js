import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const rootEl = document.getElementById('app');

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const ZOOM_STEPS = [1, 1.5, 2.5, 4];

const state = {
  title: '作品预览',
  projectId: 'local',
  projectName: '',
  source: null, // { task_id, session_id, agent, title }
  items: [],
  activeIndex: 0,
  displayMode: 'inline',
  toolPrefix: '',
  detectedPrefix: false,
  cache: new Map(), // key: `${relPath}:${quality}` -> payload
  inlineThumbs: {}, // relPath -> { data_url, width, height, original_width, original_height }
  loadingKey: null,
  errorText: '',
  statusNote: '',
  sendingFeedback: false,
  // Transform-based pan & zoom (never mutates layout box -> zero WebKit distortion)
  scale: 1,
  tx: 0,
  ty: 0,
  currentSrc: '',
  renderedThumbCount: -1,
  // Optional local pin-point annotation + model context sync
  pinMode: false,
  pins: new Map(), // relPath -> { nx: 0..1, ny: 0..1, region: string }
  lastContextKey: '',
};

const app = new App({ name: 'Workbench Artifact Preview', version: '0.3.0' }, {});

// Persistent DOM refs (mounted once -> zero flicker, zero scroll reset, zero keyboard collapse)
let dom = null;
let statusTimer = null;

const ICONS = {
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
  collapse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
};

function fmtBytes(n) {
  const num = Number(n || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function applyTheme(theme) {
  const norm = theme === 'dark' ? 'dark' : 'light';
  try { applyDocumentTheme(norm); } catch {}
  document.documentElement.dataset.theme = norm;
  document.documentElement.classList.toggle('theme-dark', norm === 'dark');
}

function applyDisplayMode(mode) {
  const norm = mode === 'fullscreen' ? 'fullscreen' : 'inline';
  if (state.displayMode !== norm) {
    state.displayMode = norm;
  }
  document.documentElement.dataset.mode = norm;
  if (dom) {
    dom.btnFs.innerHTML = norm === 'fullscreen' ? ICONS.collapse : ICONS.expand;
    dom.btnFs.title = norm === 'fullscreen' ? '退出全屏' : '全屏查看';
    dom.btnFs.setAttribute('aria-label', dom.btnFs.title);
    // Recalculate pan bounds after viewport mode switches
    requestAnimationFrame(() => applyTransform(false));
  }
}

function applySafeArea(insets) {
  if (!insets || typeof insets !== 'object') return;
  const root = document.documentElement.style;
  if (Number.isFinite(insets.top)) root.setProperty('--safe-top', `${Math.max(0, insets.top)}px`);
  if (Number.isFinite(insets.right)) root.setProperty('--safe-right', `${Math.max(0, insets.right)}px`);
  if (Number.isFinite(insets.bottom)) root.setProperty('--safe-bottom', `${Math.max(0, insets.bottom)}px`);
  if (Number.isFinite(insets.left)) root.setProperty('--safe-left', `${Math.max(0, insets.left)}px`);
}

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyTheme(ctx.theme);
  if (ctx.displayMode) applyDisplayMode(ctx.displayMode);
  if (ctx.safeAreaInsets) applySafeArea(ctx.safeAreaInsets);
  else if (window.openai?.safeArea?.insets) applySafeArea(window.openai.safeArea.insets);
  if (ctx.styles?.variables) {
    try { applyHostStyleVariables(ctx.styles.variables); } catch {}
  }
  const rawName = ctx.toolInfo?.tool?.name || '';
  if (rawName && rawName.endsWith('workbench_preview')) {
    state.toolPrefix = rawName.slice(0, -'workbench_preview'.length);
    state.detectedPrefix = true;
  }
}

function parseResultPayload(res) {
  if (!res) return null;
  if (res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
  const txt = res.content?.find(c => c.type === 'text')?.text;
  if (txt) {
    const idx = txt.indexOf('{');
    if (idx >= 0) {
      try { return JSON.parse(txt.slice(idx)); } catch {}
    }
  }
  return null;
}

async function callAssetTool(args) {
  const baseName = 'workbench_preview_asset';
  const candidates = state.detectedPrefix
    ? [`${state.toolPrefix}${baseName}`, baseName]
    : [baseName, `agent-exec-${baseName}`, `agent-exec__${baseName}`, `workbench-bridge-${baseName}`];

  let lastErr = null;
  for (const name of [...new Set(candidates)]) {
    try {
      let res;
      if (typeof app.callServerTool === 'function') {
        res = await app.callServerTool({ name, arguments: args });
      } else if (typeof window.openai?.callTool === 'function') {
        res = await window.openai.callTool(name, args);
      } else {
        throw new Error('当前宿主不支持按需拉取原图，请使用下载原件。');
      }
      if (res?.isError) {
        const msg = res.content?.find(c => c.type === 'text')?.text || '加载失败';
        if (/not found|unknown tool/i.test(msg)) {
          lastErr = new Error(msg);
          continue;
        }
        throw new Error(msg);
      }
      if (!state.detectedPrefix && name !== baseName) {
        state.toolPrefix = name.slice(0, -baseName.length);
        state.detectedPrefix = true;
      }
      return parseResultPayload(res) || res;
    } catch (err) {
      lastErr = err;
      if (/not found|unknown tool/i.test(err?.message || '')) continue;
      throw err;
    }
  }
  throw lastErr || new Error('按需加载资源失败');
}

function currentItem() {
  return state.items[state.activeIndex] || null;
}

function bestCachedImage(relPath) {
  return state.cache.get(`${relPath}:original`)
    || state.cache.get(`${relPath}:view`)
    || state.cache.get(`${relPath}:thumb`)
    || state.inlineThumbs[relPath]
    || null;
}

function setStatusNotice(text, isErr = false) {
  clearTimeout(statusTimer);
  if (isErr) {
    state.errorText = text;
    state.statusNote = '';
  } else {
    state.errorText = '';
    state.statusNote = text;
    if (text) {
      statusTimer = setTimeout(() => {
        state.statusNote = '';
        syncStatusStrip();
      }, 4000);
    }
  }
  syncStatusStrip();
}

function clampPan() {
  if (!dom || state.scale <= 1) {
    state.tx = 0;
    state.ty = 0;
    return;
  }
  const cw = dom.stageCanvas.clientWidth || 1;
  const ch = dom.stageCanvas.clientHeight || 1;
  const baseW = dom.heroImg.offsetWidth || cw;
  const baseH = dom.heroImg.offsetHeight || ch;
  const maxX = Math.max(0, (baseW * state.scale - cw) / 2 + 24);
  const maxY = Math.max(0, (baseH * state.scale - ch) / 2 + 24);
  state.tx = clamp(state.tx, -maxX, maxX);
  state.ty = clamp(state.ty, -maxY, maxY);
}

function describeRegion(nx, ny) {
  const row = ny < 0.33 ? '上' : (ny > 0.67 ? '下' : '中');
  const col = nx < 0.33 ? '左' : (nx > 0.67 ? '右' : '中');
  const grid = row === '中' && col === '中' ? '中央区域' : `${col}${row}区域`;
  return `${grid} (${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%)`;
}

function positionPinMarker() {
  if (!dom) return;
  const item = currentItem();
  const pin = item ? state.pins.get(item.rel_path) : null;
  if (!pin || !item || item.kind !== 'image' || dom.heroImg.classList.contains('hidden')) {
    dom.pinMarker.classList.add('hidden');
    return;
  }
  const canvasRect = dom.stageCanvas.getBoundingClientRect();
  const imgRect = dom.heroImg.getBoundingClientRect();
  if (!imgRect.width || !imgRect.height) {
    dom.pinMarker.classList.add('hidden');
    return;
  }
  const px = (imgRect.left - canvasRect.left) + pin.nx * imgRect.width;
  const py = (imgRect.top - canvasRect.top) + pin.ny * imgRect.height;
  dom.pinMarker.style.left = `${px.toFixed(1)}px`;
  dom.pinMarker.style.top = `${py.toFixed(1)}px`;
  dom.pinMarker.classList.remove('hidden');
}

function syncContextChip() {
  if (!dom) return;
  const item = currentItem();
  const pin = item ? state.pins.get(item.rel_path) : null;
  if (!pin) {
    dom.contextChip.classList.add('hidden');
    return;
  }
  const srcNote = state.source?.session_id
    ? ` · 关联原会话 ${(state.source.agent || 'agent').toUpperCase()}:${state.source.session_id.slice(0, 8)}`
    : '';
  dom.contextChipText.textContent = `已标注：${pin.region}${srcNote}`;
  dom.contextChip.classList.remove('hidden');
}

function syncModelContext(force = false) {
  const item = currentItem();
  if (!item) return;
  const pin = state.pins.get(item.rel_path) || null;
  const key = JSON.stringify([state.activeIndex, item.rel_path, item.sha256, pin ? [Math.round(pin.nx * 100), Math.round(pin.ny * 100)] : null]);
  if (!force && key === state.lastContextKey) return;
  state.lastContextKey = key;

  const dims = (item.width && item.height) ? `，${item.width}×${item.height}` : '';
  const pinNote = pin ? `，用户标注局部：${pin.region}` : '';
  const srcNote = state.source?.session_id
    ? `，来源会话：${state.source.agent || 'agent'} / session_id=${state.source.session_id}${state.source.task_id ? ` / task_id=${state.source.task_id}` : ''}`
    : '';
  const contextText = (item.sha256 ? "版本 " + item.sha256.slice(0,12) + " " : "") + `[预览组件当前焦点] 第 ${state.activeIndex + 1}/${state.items.length} 项：${item.name}（路径：${item.rel_path}，项目：${state.projectName || state.projectId}${dims}${pinNote}${srcNote}）。若用户直接说“这一张 / 当前这张 / 这里改一下”，即指向此文件${pin ? '及标注区域' : ''}${state.source?.session_id ? '，修改建议优先续接原开发会话' : ''}。`;

  try {
    const caps = app.getHostCapabilities?.();
    if ((caps?.updateModelContext || typeof app.updateModelContext === 'function') && app._initializedSent) {
      void app.updateModelContext({ content: [{ type: 'text', text: contextText }] }).catch(() => {});
    }
  } catch {}

  try {
    if (typeof window.openai?.setWidgetState === 'function') {
      void window.openai.setWidgetState({
        active_index: state.activeIndex,
        active_name: item.name,
        active_path: item.rel_path,
        project_id: item.project_id || state.projectId,
        ...(pin ? { pin_region: pin.region, pin_x: Math.round(pin.nx * 100), pin_y: Math.round(pin.ny * 100) } : {}),
        ...(state.source ? { source: state.source } : {}),
      });
    }
  } catch {}
}

function applyTransform(animate = false) {
  if (!dom) return;
  clampPan();
  const zoomed = state.scale > 1.01;
  dom.heroImg.style.transition = animate
    ? 'transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.16s ease'
    : 'opacity 0.16s ease';
  dom.heroImg.style.transform = `translate3d(${state.tx.toFixed(1)}px, ${state.ty.toFixed(1)}px, 0) scale(${state.scale.toFixed(3)})`;
  dom.stageWrap.classList.toggle('is-zoomed', zoomed);
  dom.stageCanvas.classList.toggle('is-zoomed', zoomed);
  dom.zoomPct.textContent = `${Math.round(state.scale * 100)}%`;
  positionPinMarker();
}

function maybeUpgradeOriginalOnZoom() {
  const item = currentItem();
  if (!item || item.kind !== 'image') return;
  if (state.scale > 1.25 && !state.cache.has(`${item.rel_path}:original`) && state.loadingKey !== `${item.rel_path}:original`) {
    void ensureAsset(item, 'original');
  }
}

function setScale(nextScale, focalClientX = null, focalClientY = null, animate = true) {
  const prevScale = state.scale;
  const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE);
  if (clamped <= 1.01) {
    state.scale = 1;
    state.tx = 0;
    state.ty = 0;
    applyTransform(animate);
    return;
  }
  if (dom && focalClientX !== null && focalClientY !== null && prevScale > 0) {
    const rect = dom.stageCanvas.getBoundingClientRect();
    const ox = focalClientX - (rect.left + rect.width / 2);
    const oy = focalClientY - (rect.top + rect.height / 2);
    const factor = clamped / prevScale;
    state.tx = ox - (ox - state.tx) * factor;
    state.ty = oy - (oy - state.ty) * factor;
  }
  state.scale = clamped;
  applyTransform(animate);
  maybeUpgradeOriginalOnZoom();
}

function stepZoom(dir) {
  if (dir > 0) {
    const next = ZOOM_STEPS.find(s => s > state.scale + 0.08) ?? MAX_SCALE;
    setScale(next, null, null, true);
  } else {
    const prev = [...ZOOM_STEPS].reverse().find(s => s < state.scale - 0.08) ?? MIN_SCALE;
    setScale(prev, null, null, true);
  }
}

function resetZoom(animate = false) {
  state.scale = 1;
  state.tx = 0;
  state.ty = 0;
  applyTransform(animate);
}

async function ensureAsset(item, quality = 'view') {
  if (!item) return null;
  const key = `${item.rel_path}:${quality}`;
  if (state.cache.has(key)) return state.cache.get(key);
  const generation = epoch;
  state.loadingKey = key;
  state.errorText = '';
  syncUI();
  try {
    const data = await callAssetTool({
      project_id: item.project_id || state.projectId,
      path: item.rel_path,
      quality,
    });
    if (generation !== epoch) return null;
    if (data?.sha256 && item.sha256 && data.sha256 !== item.sha256) {
      changed.add(item);
      stopPeek();
      return null;
    }
    if (data && (data.data_url || data.text !== undefined)) {
      state.cache.set(key, data);
      if (data.original_width && !item.width) {
        item.width = data.original_width;
        item.height = data.original_height;
      }
    }
    return data;
  } catch (err) {
    if (generation === epoch) state.errorText = err?.message || '加载失败';
    return null;
  } finally {
    if (generation === epoch && state.loadingKey === key) state.loadingKey = null;
    syncUI();
  }
}

async function hydrateInitial() {
  const item = currentItem();
  if (!item) return;
  if (item.kind === 'image') {
    const initialQuality = item.bytes && item.bytes <= 450 * 1024 ? 'original' : 'view';
    const generation = epoch;
    await ensureAsset(item, initialQuality);
    if (generation !== epoch) return;
    for (const it of state.items) {
      if (it.kind === 'image' && !bestCachedImage(it.rel_path)) {
        void ensureAsset(it, 'thumb');
      }
    }
  } else if (item.kind === 'text' || item.kind === 'document') {
    await ensureAsset(item, 'view');
  }
}

function ingestToolEnvelope(result) {
  const data = parseResultPayload(result) || (result?.items ? result : null);
  if (!data || !Array.isArray(data.items)) return;
  state.title = data.title || (data.items.length === 1 ? data.items[0].name : `共 ${data.items.length} 项本地产物`);
  state.projectId = data.project_id || 'local';
  state.projectName = data.project_name || state.projectId;
  state.source = data.source && typeof data.source === 'object' ? data.source : null;
  epoch++;
  drafts.clear();
  changed.clear();
  state.cache.clear();
  state.inlineThumbs = {};
  state.currentSrc = '';
  state.loadingKey = null;
  state.sendingFeedback = false;
  state.statusNote = '';
  reference = null;
  dom.fbInput.value = '';
  dom.review.close();
  dom.batchText.textContent = '';
  dom.btnPin.classList.remove('active');
  dom.stageCanvas.classList.remove('is-pin-mode');
  stopPeek();
  state.items = data.items;
  state.activeIndex = Math.max(0, Math.min(data.items.length - 1, Number(data.initial_index) || 0));
  state.errorText = '';
  state.renderedThumbCount = -1;
  state.pinMode = false;
  state.pins.clear();
  state.lastContextKey = '';
  resetZoom(false);
  const metaThumbs = result?._meta?.inline_thumbs;
  if (metaThumbs && typeof metaThumbs === 'object') {
    state.inlineThumbs = { ...state.inlineThumbs, ...metaThumbs };
  }
  syncUI();
  syncModelContext(true);
  void hydrateInitial();
}

async function openExternal(url) {
  if (!url || !/^https?:\/\//i.test(url)) return;
  try {
    const caps = app.getHostCapabilities?.();
    if (caps?.openLinks) {
      await app.openLink({ url });
      return;
    }
  } catch {}
  try {
    if (typeof window.openai?.openExternal === 'function') {
      await window.openai.openExternal({ href: url });
      return;
    }
  } catch {}
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function toggleFullscreen() {
  const target = state.displayMode === 'fullscreen' ? 'inline' : 'fullscreen';
  try {
    const res = await app.requestDisplayMode({ mode: target });
    applyDisplayMode(res?.mode || target);
  } catch {
    try {
      await window.openai?.requestDisplayMode?.({ mode: target });
      applyDisplayMode(target);
    } catch {}
  }
}

// One temporary draft per artifact. Only the explicit review action combines them.
let epoch = 0;
const drafts = new Map();
const changed = new Set();
let reference = null;
function updateReview() {
  const item = currentItem();
  const count = drafts.size;
  dom.batch.hidden = count < 2;
  dom.batch.textContent = '一起讨论 · ' + count;
  dom.batch.disabled = state.sendingFeedback || [...drafts.keys()].some(it => changed.has(it));
  dom.fbSend.disabled = !item || state.sendingFeedback || changed.has(item);
  const pair = item?.kind === 'image' && state.items.filter(it => it.kind === 'image').length > 1;
  dom.compare.hidden = !pair;
  dom.markRef.textContent = reference === item ? '取消参照' : '设为参照';
  const other = pair && reference && reference !== item;
  const image = other && bestCachedImage(reference.rel_path);
  dom.peek.hidden = !other;
  dom.peek.disabled = !image?.data_url || changed.has(reference) || changed.has(item);
  dom.peek.textContent = other ? '按住看 · ' + reference.name : '';
  dom.peek.title = dom.peek.textContent;
  dom.warning.hidden = !changed.has(item);
}
function stopPeek(){
  dom.ghost.hidden = true;
  dom.stageCanvas.classList.remove('peeking');
}
function startPeek(){
  if (!reference || dom.peek.disabled || dom.peek.hidden) return;
  const img = bestCachedImage(reference.rel_path);
  if (!img?.data_url) return;
  dom.ghost.src = img.data_url;
  dom.ghost.alt = reference.name;
  dom.ghost.style.transform = dom.heroImg.style.transform;
  dom.ghost.hidden = false;
  dom.stageCanvas.classList.add('peeking');
}
function bindReview(){
  for (const id of ['compare','markRef','peek','ghost','batch','review','batchText','confirmBatch','warning']) dom[id] = rootEl.querySelector('#'+id);
  dom.markRef.onclick = () => {
    reference = reference === currentItem() ? null : currentItem();
    updateReview();
    if (reference) setStatusNotice('已设为参照，切到另一张后按住对比。');
  };
  dom.peek.oncontextmenu = e => e.preventDefault();
  dom.peek.onpointerdown = e => {dom.peek.setPointerCapture(e.pointerId);startPeek()};
  dom.peek.onkeydown = e => {if ([' ','Enter'].includes(e.key)) {e.preventDefault();startPeek()}};
  for (const ev of ['pointerup','pointercancel','lostpointercapture','keyup','blur']) dom.peek.addEventListener(ev,stopPeek);
  window.addEventListener('blur',stopPeek);
  dom.fbInput.addEventListener('input',()=>{
    const item=currentItem();
    if (!item) return;
    if (dom.fbInput.value.trim()) drafts.set(item,dom.fbInput.value);
    else drafts.delete(item);
    updateReview();
  });
  dom.batch.onclick = () => {
    dom.batchText.textContent = [...drafts].map(([it,note]) =>
      [it.rel_path + ' · ' + (it.sha256?.slice(0,12) || '版本未知'),
       state.pins.get(it.rel_path)?.region,note].filter(Boolean).join('\n')
    ).join('\n\n');
    dom.review.showModal();
  };
  dom.confirmBatch.onclick = () => {
    dom.review.close();
    void sendFeedback(true);
  };
}
function feedbackText(entries){
  return '预览反馈，修改前请核对项目与版本。\n'+JSON.stringify({
    project_id:state.projectId, session_id:state.source?.session_id, task_id:state.source?.task_id,
    items:entries.map(([it,note])=>({
      path:it.rel_path, sha256:it.sha256, location:state.pins.get(it.rel_path)?.region, note:note.trim()
    }))
  });
}
async function sendFeedback(all=false) {
  const item = currentItem();
  const entries = all ? [...drafts] : drafts.has(item) ? [[item,drafts.get(item)]] : [];
  if (!entries.length || state.sendingFeedback || entries.some(([it])=>changed.has(it))) return;
  const text = feedbackText(entries);
  const start = epoch;
  state.sendingFeedback = true;
  updateReview();
  try {
    let result;
    if (app.getHostCapabilities?.()?.message && typeof app.sendMessage === 'function') {
      result = await app.sendMessage({role:'user',content:[{type:'text',text}]});
    } else if (typeof window.openai?.sendFollowUpMessage === 'function') {
      result = await window.openai.sendFollowUpMessage({prompt:text});
    } else {
      if (!navigator.clipboard?.writeText) {
        dom.batchText.textContent = text;
        dom.confirmBatch.hidden = true;
        dom.review.showModal();
        return;
      }
      await navigator.clipboard.writeText(text);
      if (start === epoch) setStatusNotice('仅已复制，请粘贴到对话。');
      return;
    }
    if (start !== epoch) return;
    if (result?.isError) return setStatusNotice('宿主未接受，意见仍保留。',true);
    for (const [it,note] of entries) {
      if (drafts.get(it)!==note) continue;
      drafts.delete(it);
      if (it===currentItem()) dom.fbInput.value='';
    }
    setStatusNotice('已提交宿主 · '+entries.length+' 项。执行进度以任务回执为准。');
  } catch {
    if (start === epoch) setStatusNotice('结果未确认，意见仍保留。请先核对对话，勿重复发送。',true);
  } finally {
    if (start===epoch) {state.sendingFeedback=false;updateReview()}
  }
}

function selectIndex(idx) {
  if (!state.items.length) return;
  const next = ((idx % state.items.length) + state.items.length) % state.items.length;
  stopPeek();
  state.activeIndex = next;
  dom.fbInput.value = drafts.get(currentItem()) || '';
  state.pinMode = false;
  dom.btnPin.classList.remove('active');
  dom.stageCanvas.classList.remove('is-pin-mode');
  state.errorText = '';
  resetZoom(false);
  syncUI();
  syncModelContext();
  const activeThumb = dom?.thumbs?.querySelector(`.thumb[data-idx="${next}"]`);
  activeThumb?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  const item = currentItem();
  if (item?.kind === 'image') {
    const hasOrig = state.cache.has(`${item.rel_path}:original`);
    const hasView = state.cache.has(`${item.rel_path}:view`);
    if (!hasOrig && !hasView) {
      void ensureAsset(item, item.bytes && item.bytes <= 450 * 1024 ? 'original' : 'view');
    }
  } else if (item && (item.kind === 'text' || item.kind === 'document')) {
    if (!state.cache.has(`${item.rel_path}:view`)) void ensureAsset(item, 'view');
  }
}

function attachGestures(canvas) {
  let pointers = new Map();
  let dragStart = null;
  let pinchStart = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  function dist(p1, p2) {
    return Math.hypot(p2.x - p1.x, p2.y - p1.y);
  }

  function midpoint(p1, p2) {
    return { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
  }

  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 2) {
      const [p1, p2] = [...pointers.values()];
      pinchStart = {
        dist: Math.max(10, dist(p1, p2)),
        mid: midpoint(p1, p2),
        scale: state.scale,
        tx: state.tx,
        ty: state.ty,
      };
      dragStart = null;
      canvas.classList.add('is-dragging');
    } else if (pointers.size === 1) {
      dragStart = {
        x: e.clientX,
        y: e.clientY,
        tx: state.tx,
        ty: state.ty,
        moved: false,
        time: Date.now(),
      };
      if (state.scale > 1.01) canvas.classList.add('is-dragging');
    }
  });

  canvas.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 2 && pinchStart) {
      const [p1, p2] = [...pointers.values()];
      const curDist = Math.max(10, dist(p1, p2));
      const curMid = midpoint(p1, p2);
      const nextScale = clamp(pinchStart.scale * (curDist / pinchStart.dist), MIN_SCALE, MAX_SCALE);
      const rect = canvas.getBoundingClientRect();
      const ox = pinchStart.mid.x - (rect.left + rect.width / 2);
      const oy = pinchStart.mid.y - (rect.top + rect.height / 2);
      const factor = nextScale / pinchStart.scale;
      state.scale = nextScale;
      state.tx = ox - (ox - pinchStart.tx) * factor + (curMid.x - pinchStart.mid.x);
      state.ty = oy - (oy - pinchStart.ty) * factor + (curMid.y - pinchStart.mid.y);
      applyTransform(false);
      maybeUpgradeOriginalOnZoom();
      return;
    }

    if (pointers.size === 1 && dragStart) {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      if (Math.hypot(dx, dy) > 6) dragStart.moved = true;
      if (state.scale > 1.01) {
        state.tx = dragStart.tx + dx;
        state.ty = dragStart.ty + dy;
        applyTransform(false);
      } else if (state.items.length > 1 && Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10) {
        // Gentle horizontal elastic feedback while swiping at 1x
        const elastic = clamp(dx * 0.35, -60, 60);
        dom.heroImg.style.transition = 'none';
        dom.heroImg.style.transform = `translate3d(${elastic.toFixed(1)}px, 0, 0) scale(1)`;
      }
    }
  });

  function onPointerEnd(e) {
    const wasPinching = pinchStart !== null;
    pointers.delete(e.pointerId);
    canvas.classList.remove('is-dragging');

    if (pointers.size < 2) pinchStart = null;

    if (!wasPinching && dragStart && pointers.size === 0) {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      const dt = Date.now() - dragStart.time;

      if (state.scale <= 1.01 && state.items.length > 1 && Math.abs(dx) > 46 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        dragStart = null;
        selectIndex(state.activeIndex + (dx < 0 ? 1 : -1));
        return;
      }
      if (state.scale <= 1.01) {
        applyTransform(true);
      }
      // Pin-point annotation mode: single tap drops a normalized coordinate marker on the image
      if (!dragStart.moved && state.pinMode && currentItem()?.kind === 'image') {
        const imgRect = dom.heroImg.getBoundingClientRect();
        if (imgRect.width > 0 && imgRect.height > 0 &&
            e.clientX >= imgRect.left && e.clientX <= imgRect.right &&
            e.clientY >= imgRect.top && e.clientY <= imgRect.bottom) {
          const nx = clamp((e.clientX - imgRect.left) / imgRect.width, 0, 1);
          const ny = clamp((e.clientY - imgRect.top) / imgRect.height, 0, 1);
          const item = currentItem();
          state.pins.set(item.rel_path, { nx, ny, region: describeRegion(nx, ny) });
          state.pinMode = false;
          dom.stageCanvas.classList.remove('is-pin-mode');
          dom.btnPin.classList.remove('active');
          positionPinMarker();
          syncContextChip();
          syncModelContext(true);
          dom.fbInput?.focus?.();
        }
        dragStart = null;
        return;
      }
      // Double-tap / double-click toggles 1x <-> 2.5x centered on tap point
      if (!dragStart.moved && dt < 280) {
        const now = Date.now();
        if (now - lastTap.time < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 36) {
          lastTap = { time: 0, x: 0, y: 0 };
          if (state.scale > 1.15) resetZoom(true);
          else setScale(2.5, e.clientX, e.clientY, true);
        } else {
          lastTap = { time: now, x: e.clientX, y: e.clientY };
        }
      }
      dragStart = null;
    } else if (state.scale <= 1.02) {
      resetZoom(true);
    }
  }

  canvas.addEventListener('pointerup', onPointerEnd);
  canvas.addEventListener('pointercancel', onPointerEnd);

  // Desktop wheel zoom (Ctrl+wheel or wheel on canvas)
  canvas.addEventListener('wheel', e => {
    if (!currentItem() || currentItem().kind !== 'image') return;
    if (e.ctrlKey || state.scale > 1.01) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 0.85;
      setScale(state.scale * factor, e.clientX, e.clientY, false);
    }
  }, { passive: false });
}

function mountShell() {
  rootEl.innerHTML = `
    <div class="shell" id="shell">
      <div class="empty" id="waiting">正在等待预览内容…</div>

      <div class="topbar hidden" id="topbar">
        <div class="title-wrap">
          <div class="title-row">
            <h1 class="title" id="title"></h1>
            <span class="counter-pill hidden" id="counter"></span>
          </div>
          <div class="subtitle" id="subtitle"></div>
        </div>
        <div class="actions">
          <button type="button" class="btn hidden" id="btn-orig" title="加载 100% 原始无损图像">
            <span class="dot hidden" id="orig-dot"></span>
            <span id="orig-label">原图</span>
          </button>
          <button type="button" class="btn icon-btn hidden" id="btn-dl" title="下载原件" aria-label="下载原件">${ICONS.download}</button>
          <button type="button" class="btn icon-btn" id="btn-fs" title="全屏查看" aria-label="全屏查看">${ICONS.expand}</button>
        </div>
      </div>

      <div class="stage-wrap hidden" id="stage-wrap">
        <button type="button" class="nav-arrow prev hidden" id="btn-prev" aria-label="上一张">‹</button>
        <div class="stage-canvas" id="stage-canvas">
          <img class="stage-img hidden" id="hero-img" alt="" decoding="async" />
          <img id="ghost" class="stage-img" hidden alt="" />
          <div class="pin-marker hidden" id="pin-marker">1</div>
          <div class="stage-empty hidden" id="stage-empty"></div>
        </div>
        <button type="button" class="nav-arrow next hidden" id="btn-next" aria-label="下一张">›</button>
        <div class="stage-hud">
          <div class="hud-pill" id="hud-pill"></div>
          <div class="hud-right">
            <button type="button" class="hud-btn" id="btn-pin" title="点选图片局部位置以便精准提修改意见">标注</button>
            <div class="zoom-group" id="zoom-group">
              <button type="button" class="zoom-btn" id="zoom-out" aria-label="缩小">−</button>
              <button type="button" class="zoom-btn pct" id="zoom-pct" title="点击重置缩放">100%</button>
              <button type="button" class="zoom-btn" id="zoom-in" aria-label="放大">+</button>
            </div>
          </div>
        </div>
      </div>

      <pre class="doc-stage hidden" id="doc-stage"></pre>
      <div class="thumbs hidden" id="thumbs"></div>
      <div id="compare" hidden>
        <button class="btn" id="markRef">设为参照</button>
        <button class="btn" id="peek" hidden>按住看</button>
      </div>
      <div id="warning" role="alert" hidden>文件版本已变化，请重新打开预览。暂不提交这项意见。</div>
      <button class="btn" id="batch" hidden></button>
      <dialog id="review"><strong>核对讨论内容</strong><pre id="batchText"></pre>
        <form method="dialog"><button class="btn">返回</button>
          <button class="btn primary" id="confirmBatch" type="button">发到对话</button>
        </form>
      </dialog>
      <div class="context-chip hidden" id="context-chip">
        <span id="context-chip-text"></span>
        <button type="button" class="context-chip-clear" id="context-chip-clear" aria-label="清除标注">×</button>
      </div>
      <div class="status-strip hidden" id="status-strip" role="status"></div>

      <div class="feedback-bar hidden" id="feedback-bar">
        <input class="feedback-input" id="fb-input" type="text" enterkeyhint="send" autocomplete="off" placeholder="对当前作品提修改意见（自动带文件名）…" />
        <button type="button" class="btn primary feedback-send" id="fb-send">讨论</button>
      </div>
    </div>`;

  dom = {
    waiting: rootEl.querySelector('#waiting'),
    topbar: rootEl.querySelector('#topbar'),
    title: rootEl.querySelector('#title'),
    counter: rootEl.querySelector('#counter'),
    subtitle: rootEl.querySelector('#subtitle'),
    btnOrig: rootEl.querySelector('#btn-orig'),
    origDot: rootEl.querySelector('#orig-dot'),
    origLabel: rootEl.querySelector('#orig-label'),
    btnDl: rootEl.querySelector('#btn-dl'),
    btnFs: rootEl.querySelector('#btn-fs'),
    stageWrap: rootEl.querySelector('#stage-wrap'),
    stageCanvas: rootEl.querySelector('#stage-canvas'),
    heroImg: rootEl.querySelector('#hero-img'),
    pinMarker: rootEl.querySelector('#pin-marker'),
    stageEmpty: rootEl.querySelector('#stage-empty'),
    btnPrev: rootEl.querySelector('#btn-prev'),
    btnNext: rootEl.querySelector('#btn-next'),
    hudPill: rootEl.querySelector('#hud-pill'),
    btnPin: rootEl.querySelector('#btn-pin'),
    zoomOut: rootEl.querySelector('#zoom-out'),
    zoomPct: rootEl.querySelector('#zoom-pct'),
    zoomIn: rootEl.querySelector('#zoom-in'),
    docStage: rootEl.querySelector('#doc-stage'),
    thumbs: rootEl.querySelector('#thumbs'),
    contextChip: rootEl.querySelector('#context-chip'),
    contextChipText: rootEl.querySelector('#context-chip-text'),
    contextChipClear: rootEl.querySelector('#context-chip-clear'),
    statusStrip: rootEl.querySelector('#status-strip'),
    feedbackBar: rootEl.querySelector('#feedback-bar'),
    fbInput: rootEl.querySelector('#fb-input'),
    fbSend: rootEl.querySelector('#fb-send'),
  };

  bindReview();
  dom.review.onclose = () => {dom.confirmBatch.hidden = false};
  dom.btnPrev.addEventListener('click', () => selectIndex(state.activeIndex - 1));
  dom.btnNext.addEventListener('click', () => selectIndex(state.activeIndex + 1));
  dom.btnOrig.addEventListener('click', () => {
    const it = currentItem();
    if (it && it.kind === 'image') void ensureAsset(it, 'original');
  });
  dom.btnDl.addEventListener('click', () => {
    const it = currentItem();
    if (it) void openExternal(it.view_url || it.download_url);
  });
  dom.btnFs.addEventListener('click', () => void toggleFullscreen());
  dom.zoomOut.addEventListener('click', () => stepZoom(-1));
  dom.zoomIn.addEventListener('click', () => stepZoom(1));
  dom.zoomPct.addEventListener('click', () => resetZoom(true));
  dom.btnPin.addEventListener('click', () => {
    state.pinMode = !state.pinMode;
    dom.btnPin.classList.toggle('active', state.pinMode);
    dom.stageCanvas.classList.toggle('is-pin-mode', state.pinMode);
    if (state.pinMode) setStatusNotice('请轻点图片上需要修改的局部位置');
  });
  dom.contextChipClear.addEventListener('click', () => {
    const it = currentItem();
    if (it) state.pins.delete(it.rel_path);
    positionPinMarker();
    syncContextChip();
    syncModelContext(true);
  });
  dom.fbSend.addEventListener('click', () => void sendFeedback());
  dom.fbInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) void sendFeedback();
  });
  dom.heroImg.addEventListener('load', () => {
    dom.heroImg.classList.remove('is-fading');
    applyTransform(false);
  });

  attachGestures(dom.stageCanvas);
  applyDisplayMode(state.displayMode);
}

function syncStatusStrip() {
  if (!dom) return;
  if (state.errorText) {
    dom.statusStrip.textContent = state.errorText;
    dom.statusStrip.className = 'status-strip err';
  } else if (state.statusNote) {
    dom.statusStrip.textContent = state.statusNote;
    dom.statusStrip.className = 'status-strip ok';
  } else {
    dom.statusStrip.textContent = '';
    dom.statusStrip.className = 'status-strip hidden';
  }
}

function syncThumbs() {
  if (!dom) return;
  const multi = state.items.length > 1;
  dom.thumbs.classList.toggle('hidden', !multi);
  if (!multi) return;

  // Rebuild filmstrip buttons ONLY when item list changes; otherwise patch src & active class in place
  if (state.renderedThumbCount !== state.items.length) {
    dom.thumbs.innerHTML = '';
    state.items.forEach((it, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'thumb';
      btn.dataset.idx = String(i);
      const box = document.createElement('div');
      box.className = 'thumb-img-box';
      const fallback = document.createElement('span');
      fallback.className = 'thumb-fallback';
      fallback.textContent = it.kind === 'image' ? 'IMG' : 'FILE';
      box.appendChild(fallback);
      const label = document.createElement('div');
      label.className = 'thumb-label';
      label.textContent = it.name || '';
      btn.appendChild(box);
      btn.appendChild(label);
      btn.addEventListener('click', () => selectIndex(i));
      dom.thumbs.appendChild(btn);
    });
    state.renderedThumbCount = state.items.length;
  }

  const buttons = dom.thumbs.querySelectorAll('.thumb');
  buttons.forEach((btn, i) => {
    btn.classList.toggle('active', i === state.activeIndex);
    const it = state.items[i];
    if (!it || it.kind !== 'image') return;
    const th = bestCachedImage(it.rel_path);
    if (!th?.data_url) return;
    const box = btn.querySelector('.thumb-img-box');
    let img = box.querySelector('img');
    if (!img) {
      box.innerHTML = '';
      img = document.createElement('img');
      img.alt = it.name || '';
      img.decoding = 'async';
      box.appendChild(img);
    }
    if (img.getAttribute("src") !== th.data_url) {
      img.src = th.data_url;
    }
  });
}

function syncUI() {
  if (!dom) mountShell();
  updateReview();
  const hasItems = state.items.length > 0;
  dom.waiting.classList.toggle('hidden', hasItems);
  dom.topbar.classList.toggle('hidden', !hasItems);
  dom.feedbackBar.classList.toggle('hidden', !hasItems);
  if (!hasItems) {
    dom.stageWrap.classList.add('hidden');
    dom.docStage.classList.add('hidden');
    dom.thumbs.classList.add('hidden');
    syncStatusStrip();
    return;
  }

  const item = currentItem();
  const multi = state.items.length > 1;
  const isImage = item.kind === 'image';
  const cachedImg = isImage ? bestCachedImage(item.rel_path) : null;
  const isOriginalLoaded = isImage && state.cache.has(`${item.rel_path}:original`);
  const isViewLoaded = isImage && state.cache.has(`${item.rel_path}:view`);
  const isLoading = Boolean(state.loadingKey && state.loadingKey.startsWith(item.rel_path + ':'));
  const cachedDoc = !isImage ? state.cache.get(`${item.rel_path}:view`) : null;

  const w = cachedImg?.original_width || item.width;
  const h = cachedImg?.original_height || item.height;
  const dims = (w && h) ? `${w}×${h}` : '';

  dom.title.textContent = item.name || state.title;
  dom.counter.classList.toggle('hidden', !multi);
  if (multi) dom.counter.textContent = `${state.activeIndex + 1}/${state.items.length}`;
  dom.subtitle.textContent = [dims, fmtBytes(item.bytes), state.projectName].filter(Boolean).join(' · ');

  // Action buttons
  dom.btnOrig.classList.toggle('hidden', !isImage);
  if (isImage) {
    dom.btnOrig.disabled = isLoading;
    dom.btnOrig.classList.toggle('orig-loaded', isOriginalLoaded);
    dom.origDot.classList.toggle('hidden', !isOriginalLoaded);
    dom.origLabel.textContent = isLoading ? '加载中…' : (isOriginalLoaded ? '原图' : '高清原图');
  }
  dom.btnDl.classList.toggle('hidden', !(item.download_url || item.view_url));

  // Image stage vs document stage
  dom.stageWrap.classList.toggle('hidden', !isImage);
  dom.docStage.classList.toggle('hidden', isImage);

  if (isImage) {
    dom.btnPrev.classList.toggle('hidden', !multi);
    dom.btnNext.classList.toggle('hidden', !multi);
    if (cachedImg?.data_url) {
      dom.heroImg.classList.remove('hidden');
      dom.stageEmpty.classList.add('hidden');
      if (state.currentSrc !== cachedImg.data_url) {
        dom.heroImg.classList.add('is-fading');
        dom.heroImg.alt = item.name || '';
        dom.heroImg.src = cachedImg.data_url;
        state.currentSrc = cachedImg.data_url;
      }
    } else {
      dom.heroImg.classList.add('hidden');
      dom.stageEmpty.classList.remove('hidden');
      dom.stageEmpty.textContent = isLoading ? '正在加载图像…' : '暂无可显示图像';
      state.currentSrc = '';
    }
    const qText = isLoading
      ? '加载原图中…'
      : (isOriginalLoaded ? '100% 原图' : (isViewLoaded ? '高清预览' : '缩略图'));
    dom.hudPill.textContent = cachedImg?.capped ? `${qText} · ${cachedImg.hint}` : qText;
    applyTransform(false);
  } else {
    state.currentSrc = '';
    if (item.kind === 'text' || item.kind === 'document') {
      dom.docStage.textContent = cachedDoc?.text !== undefined
        ? cachedDoc.text
        : (isLoading ? '正在读取文档内容…' : '暂无文本内容，可点击右上角下载原件');
    } else {
      dom.docStage.textContent = `文件：${item.name}\n类型：${item.mime_type || 'unknown'}\n大小：${fmtBytes(item.bytes)}\nSHA-256：${item.sha256 || '-'}\n\n此格式暂不支持内嵌渲染，请点击右上角下载原件。`;
    }
  }

  syncThumbs();
  syncContextChip();
  syncStatusStrip();
}

window.addEventListener('keydown', e => {
  if (dom?.review.open || document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA') return;
  if (e.key === 'ArrowLeft') selectIndex(state.activeIndex - 1);
  else if (e.key === 'ArrowRight') selectIndex(state.activeIndex + 1);
  else if (e.key === '+' || e.key === '=') stepZoom(1);
  else if (e.key === '-') stepZoom(-1);
  else if (e.key === '0') resetZoom(true);
});

window.addEventListener('resize', () => {
  applyTransform(false);
});

app.ontoolresult = result => ingestToolEnvelope(result);
app.onhostcontextchanged = ctx => applyHostContext(ctx);

async function boot() {
  mountShell();
  syncUI();
  try {
    await app.connect();
    applyHostContext(app.getHostContext?.());
    if (state.items.length) syncModelContext(true);
  } catch {}
  if (!state.items.length && window.openai?.toolOutput) {
    ingestToolEnvelope({ structuredContent: window.openai.toolOutput, _meta: window.openai.toolResponseMetadata });
  }
}

void boot();
