import { icon, brand } from './icons.js';
import { api, UploadManager, filesFromDrop } from './upload-manager.js';
import { formatBytes, formatEta } from './sha256.js';
import { scenarios, themes, scenarioFor, themeFor } from './themes.js';

const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value = '') => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
const save = (key, value) => { try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch { /* Browser storage can be disabled. */ } };
const load = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const date = (value) => value ? new Date(value).toLocaleDateString('zh-CN', { year:'numeric', month:'2-digit', day:'2-digit' }) : '长期有效';
const categories = Object.fromEntries(Object.entries(scenarios).map(([key, value]) => [key, value.label]));
const NAS_ADMIN_SESSION_KEY = 'nas.adminSession.v1';
save('shiguang-admin', null);
function routeSlug() {
  if (!location.pathname.startsWith('/r/')) return 'inbox-demo';
  const segment = location.pathname.split('/')[2] || '';
  try { return decodeURIComponent(segment); } catch { return segment; }
}
const state = {
  admin: location.pathname.startsWith('/admin'),
  slug: routeSlug(),
  nav:'upload', tab:'all', health:null, collection:null, manager:null,
  loading:true, error:'', accessError:'', adding:false, adminToken:load(NAS_ADMIN_SESSION_KEY), adminReady:false,
  collections:[], storage:null, busy:false,
};
const ADMIN_ACTIONS = new Set(['admin-home', 'storage-help', 'new-collection', 'edit-collection', 'share', 'files', 'admin-refresh', 'toggle-collection', 'security-settings', 'revoke-sessions', 'archive-collection', 'logout']);
let toastTimer;
function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('#toast-region').innerHTML = `<div class="toast ${error ? 'error' : ''}">${icon(error ? 'warning' : 'checkCircle')}<span>${esc(message)}</span></div>`;
  toastTimer = setTimeout(() => { $('#toast-region').innerHTML = ''; }, error ? 6500 : 4200);
}
function showDialog(title, body, footer = '', onReady) {
  $('#modal-root').innerHTML = `<dialog class="modal" aria-labelledby="modal-title"><div class="modal-header"><h2 id="modal-title">${esc(title)}</h2><button class="icon-btn" type="button" data-action="close-modal" aria-label="关闭">${icon('close')}</button></div><div class="modal-body">${body}</div>${footer ? `<div class="modal-footer">${footer}</div>` : ''}</dialog>`;
  const dialog = $('#modal-root dialog');
  dialog.addEventListener('click', (event) => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close(); } });
  dialog.showModal(); onReady?.(dialog); return dialog;
}
function closeDialog() { $('#modal-root dialog')?.close(); }
function connectionHtml() {
  if (!state.admin) {
    const available = !!state.health?.storage?.available;
    return `<span class="connection ${available ? '' : 'disconnected'}"><i class="status-dot"></i>${available ? '收件服务在线' : '收件服务暂不可用'}</span>`;
  }
  if (!state.health) return `<span class="connection disconnected"><i class="status-dot"></i>服务未连接</span>`;
  if (!state.health.storage?.available) return `<span class="connection disconnected"><i class="status-dot"></i>存储暂不可用</span>`;
  return `<span class="connection ${state.health.demo ? 'demo' : ''}"><i class="status-dot"></i>${state.health.demo ? '本地演示环境' : '收件服务在线'}</span>`;
}
function shell(content) {
  const total = state.manager?.items.length || 0;
  const person = state.collection?.recipientName?.slice(0, 1) || '拾';
  const nav = state.admin ? (state.adminReady ? `
    <button class="nav-link active" data-action="admin-home">${icon('grid')}<span>收件管理</span></button>
    <button class="nav-link" data-action="storage-help">${icon('server')}<span>存储设置说明</span></button>
    <button class="nav-link" data-action="security-settings">${icon('shield')}<span>安全与清理</span></button>
    <button class="nav-link" data-action="help" data-nav="help">${icon('help')}<span>管理帮助</span></button>` : '') : `
    <button class="nav-link ${state.nav === 'upload' ? 'active' : ''}" data-action="nav-upload">${icon('cloud')}<span>上传文件</span></button>
    <button class="nav-link ${state.nav === 'history' ? 'active' : ''}" data-action="nav-history">${icon('folder')}<span>我的上传</span><span class="nav-count" id="nav-count">${total}</span></button>`;
  const ownerControls = state.admin ? (state.adminReady ? `<button class="owner-link" data-action="logout">${icon('logout')}退出管理</button>` : `<a class="owner-link" href="/">${icon('arrow')}返回收件页</a>`) : '';
  return `<div class="app-shell"><aside class="sidebar"><a href="${state.admin ? '/admin' : `/r/${encodeURIComponent(state.slug)}`}" class="brand" aria-label="${state.admin ? '拾光管理工作台' : '拾光收件页'}">${brand}<div><div class="brand-name">拾光</div><div class="brand-english">SHIGUANG</div></div></a><div class="sidebar-caption">${state.admin ? 'PRIVATE WORKSPACE' : ''}</div><nav class="nav-list" aria-label="主导航">${nav}</nav><div class="sidebar-bottom">${state.admin ? `<div class="sidebar-note">${icon('leaf', '', 27)}<h3>每一份文件，<br>都有安心的归处。</h3><p>照片、视频与项目资料<br>原样交付，妥善保存</p></div>` : ''}${ownerControls}</div></aside><div class="main-frame"><header class="topbar"><div class="breadcrumb"><span>${state.admin ? '我的工作台' : '私人收件箱'}</span>${icon('chevron')}<strong>${state.admin ? (state.adminReady ? '收件管理' : '收件人登录') : esc(categories[state.collection?.category] || '文件交付')}</strong></div><div class="top-actions">${connectionHtml()}<div class="avatar" title="${esc(state.admin ? '收件人' : state.collection?.recipientName || '私人收件箱')}">${state.admin ? icon('settings', '', 15) : esc(person)}</div></div></header><main class="page-content ${state.admin ? 'admin-page' : ''}">${content}${footer()}</main></div></div>`;
}
function footer() {
  return `<footer class="page-footer"><span class="footer-brand">${icon('shield')}拾光</span><span>© ${new Date().getFullYear()}</span></footer>`;
}
function collectionUnavailable() {
  if (!state.collection) return false;
  return state.collection.status === 'closed' || (state.collection.expiresAt && Date.parse(state.collection.expiresAt) <= Date.now());
}
function heroGraphic() {
  return `<div class="file-scene" aria-hidden="true"><div class="scene-orbit orbit-one"></div><div class="scene-orbit orbit-two"></div><div class="scene-folder"><div class="scene-folder-tab"></div><span class="scene-folder-label">PRIVATE INBOX</span>${icon('folder','',34)}</div><div class="scene-file scene-image">${icon('image','',22)}<span>PHOTO</span><i></i></div><div class="scene-file scene-doc">${icon('file','',22)}<span>DOCUMENT</span><i></i><i></i></div><div class="scene-file scene-video">${icon('video','',22)}<span>VIDEO</span><i></i></div><div class="scene-status">${icon('checkCircle','',14)} READY TO RECEIVE</div></div>`;
}
function invitationHero(c) {
  const scenario = scenarioFor(c.category);
  const theme = themeFor(c.theme);
  const wedding = theme === 'wedding';
  const title = esc(c.title || scenario.title).replace('，', '，<br>');
  return `<section class="hero theme-${theme}" data-theme="${theme}" aria-label="收件邀请"><div class="hero-aurora" aria-hidden="true"></div><div class="hero-copy"><span class="hero-eyebrow"><i class="line"></i>${scenario.eyebrow}</span><h2>${title}</h2><p>${esc(c.description || scenario.description)}</p><div class="hero-recipient"><span class="mini-avatar">${esc(c.recipientName?.slice(0,1) || '拾')}</span><span>${esc(c.subtitle || `${c.recipientName || '收件人'}的专属收件空间`)}</span></div></div><div class="hero-visual ${wedding ? 'hero-photo' : 'hero-abstract'}" role="img" aria-label="${wedding ? '花园婚礼装饰' : '照片、视频和文档汇入私人收件箱的插画'}">${wedding ? '' : heroGraphic()}<span class="photo-tag">${icon(scenario.icon, '', 11)}${scenario.tag}</span>${wedding ? `<div class="photo-caption"><span>A day to remember.</span><small>YOUR STORY, BEAUTIFULLY KEPT</small></div>` : ''}</div></section>`;
}
function hero() {
  return invitationHero(state.collection);
}
function receiver() {
  const c = state.collection;
  return `<aside class="right-column"><section class="panel"><div class="panel-heading"><h2>收件信息</h2>${icon('mail','muted',15)}</div><div class="receiver-card"><div class="receiver-heading"><div class="receiver-avatar">${esc(c.recipientName?.slice(0,1) || '拾')}</div><div><div class="receiver-name">${esc(c.recipientName || '私人收件箱')}</div><div class="receiver-type">${esc(categories[c.category] || '专属收件空间')}</div></div></div><dl class="detail-list"><div class="detail-row"><dt>单个文件上限</dt><dd>${formatBytes(c.maxFileBytes, 0)}</dd></div><div class="detail-row"><dt>收件有效期</dt><dd>${date(c.expiresAt)}</dd></div><div class="detail-row"><dt>交付方式</dt><dd>${c.allowFolders ? '文件 / 文件夹' : '文件上传'}</dd></div></dl></div></section></aside>`;
}
function uploader() {
  const c = state.collection;
  const disabled = !state.manager || collectionUnavailable() || state.accessError;
  const accept = c.acceptedExtensions.length ? `支持 ${esc(c.acceptedExtensions.map((ext) => ext.toUpperCase()).join('、'))}` : '照片、视频、文档与文件夹';
  return `<section class="panel upload-panel"><div class="panel-heading"><h2>${icon('upload')}上传文件</h2></div><div id="dropzone" class="dropzone ${disabled ? 'disabled' : ''}"><div class="drop-art">${icon('upload')}</div><h3>拖入文件，或点击选择</h3><p>${accept}</p><div class="drop-buttons"><button type="button" class="btn btn-primary" data-action="choose-files" ${disabled ? 'disabled' : ''}>${icon('plus')}选择文件</button>${c.allowFolders ? `<button type="button" class="btn btn-secondary" data-action="choose-folder" ${disabled ? 'disabled' : ''}>${icon('folder')}选择文件夹</button>` : ''}</div></div><div class="processing-note ${state.adding ? '' : 'hidden'}" id="processing-note"><i class="busy-indicator"></i>正在读取文件并匹配续传记录…</div><input id="file-input" class="sr-only" type="file" multiple ${c.acceptedExtensions.length ? `accept="${esc(c.acceptedExtensions.map((ext) => '.'+ext.replace(/^\./,'')).join(','))}"` : ''} aria-label="选择要上传的文件"><input id="folder-input" class="sr-only" type="file" multiple webkitdirectory directory aria-label="选择要上传的文件夹"></section>`;
}
function gate() {
  if (state.loading) return `<section class="gate-card"><i class="busy-indicator"></i><p style="margin-top:15px">正在打开收件空间…</p></section>`;
  if (state.error) return `<section class="gate-card">${icon('mail')}<h2>暂时无法打开收件空间</h2><p>${esc(state.error)}</p><button class="btn btn-primary" data-action="reload">重新连接</button></section>`;
  if (collectionUnavailable()) return `<section class="gate-card">${icon('clock')}<h2>这份收件邀请已结束</h2><p>收件人已关闭链接，或邀请已过期。请联系收件人，获取新的上传链接。</p></section>`;
  return `<section class="gate-card">${icon('lock')}<h2>一份专属的收件邀请</h2><p>请输入收件人提供的访问码，即可交付照片、视频和文件。</p><form id="code-form" class="gate-form"><label class="sr-only" for="access-code">访问码</label><input id="access-code" class="input" name="code" type="password" placeholder="请输入访问码" autocomplete="off" required maxlength="128"><button class="btn btn-primary" type="submit">${icon('arrow')}进入收件箱</button></form><div class="inline-error" id="code-error" role="alert"></div></section>`;
}
function guestPage() {
  if (!state.collection || state.loading) return shell(gate());
  const c = state.collection;
  if (state.nav === 'history' && state.manager && !collectionUnavailable()) {
    return shell(`<div class="page-head"><div><h1>我的上传</h1></div><button class="btn btn-secondary" data-action="nav-upload">${icon('plus')}继续添加</button></div>${state.accessError ? `<div class="banner error">${icon('warning')}<span>${esc(state.accessError)}</span><button class="text-link" style="margin-left:auto;white-space:nowrap" data-action="reload">重新连接</button></div>` : ''}<div class="queue-page"><div id="queue-container">${queueHtml()}</div></div>`);
  }
  return shell(`${hero()}${!state.manager || collectionUnavailable() ? gate() : `<div class="content-grid"><div>${state.accessError ? `<div class="banner error">${icon('warning')}<span>${esc(state.accessError)}</span><button class="text-link" style="margin-left:auto;white-space:nowrap" data-action="reload">重新连接</button></div>` : ''}${uploader()}<div id="queue-container">${queueHtml()}</div></div>${receiver()}</div>`}`);
}
const stateText = { queued:'等待上传', uploading:'上传中', retrying:'正在重连', paused:'已暂停', 'await-file':'等待选择原文件', offline:'等待网络恢复', finalizing:'正在保存', complete:'已完成', error:'上传未完成' };
function fileType(name) {
  const ext = name.split('.').pop().toLowerCase();
  if (['jpg','jpeg','png','gif','webp','heic','heif','raw','cr2','cr3','nef','arw','dng','avif','tiff','tif'].includes(ext)) return ['image', ''];
  if (['mp4','mov','avi','mkv','m4v','mts','wmv','webm'].includes(ext)) return ['video', 'video'];
  if (['zip','rar','7z','tar','gz'].includes(ext)) return ['archive', 'archive'];
  return ['file', 'document'];
}
function fileRow(item) {
  const [type, color] = fileType(item.name);
  const pct = item.size ? Math.min(100,(item.offset + item.loaded) / item.size * 100) : item.state === 'complete' ? 100 : 0;
  const uploading = ['uploading','retrying','queued','finalizing'].includes(item.state);
  const status = `${stateText[item.state] || '等待上传'}${item.state === 'uploading' ? ` · ${Math.floor(pct)}%` : ''}`;
  return `<li class="file-row" data-state="${esc(item.state)}" data-key="${esc(item.key)}"><div class="file-thumb ${color}">${item.preview ? `<img src="${esc(item.preview)}" alt="" loading="lazy">` : icon(type)}</div><div class="file-body"><div class="file-top"><span class="file-name" title="${esc(item.path)}">${esc(item.name)}</span><span class="file-status ${esc(item.state)}">${item.state === 'complete' ? icon('checkCircle') : ''}${status}</span></div><div class="file-meta"><span>${formatBytes(item.size)}</span>${item.path !== item.name ? `<span class="file-path" title="${esc(item.path)}">${esc(item.path)}</span>` : ''}${item.state === 'uploading' && item.speed ? `<span class="speed">${formatBytes(item.speed)}/s</span>` : ''}${item.state === 'complete' && item.completedAt ? `<span>${new Date(item.completedAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})} 已安全抵达</span>` : ''}${item.state === 'await-file' ? `<span>${formatBytes(item.offset)} 已保留</span>` : ''}</div>${item.state !== 'complete' ? `<div class="progress-track" data-pct="${Math.floor(pct)}" role="progressbar" aria-label="${esc(item.name)} 上传进度" aria-valuenow="${Math.floor(pct)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct.toFixed(2)}%"></span></div>` : ''}${item.state === 'error' ? `<div class="file-error">${esc(item.error)}</div>` : ''}</div><div class="file-actions">${item.state === 'complete' ? '' : item.state === 'await-file' ? `<button class="icon-btn" data-action="choose-files" aria-label="重新选择原文件以继续 ${esc(item.name)}" title="重新选择原文件">${icon('folderPlus')}</button>` : `<button class="icon-btn" data-action="${uploading ? 'pause' : 'resume'}" ${item.state === 'offline' ? 'disabled' : ''} data-key="${esc(item.key)}" title="${item.state === 'offline' ? '等待网络恢复' : uploading ? '暂停' : '继续'}" aria-label="${uploading ? '暂停' : '继续'}上传 ${esc(item.name)}">${icon(uploading ? 'pause' : item.state === 'error' ? 'refresh' : 'play')}</button>`}${item.state !== 'complete' ? `<button class="icon-btn danger" data-action="remove" data-key="${esc(item.key)}" title="取消上传" aria-label="取消上传 ${esc(item.name)}">${icon('close')}</button>` : ''}</div></li>`;
}
function queueHtml() {
  const manager = state.manager;
  const stats = manager?.stats || { count:0, complete:0, active:0, total:0, uploaded:0, percentage:0, speed:0, eta:0 };
  const items = (manager?.items || []).filter((item) => state.tab !== 'complete' || item.state === 'complete');
  const allDone = stats.count && stats.complete === stats.count;
  const anyPaused = manager?.batchPaused || manager?.items.some((item) => ['paused','error'].includes(item.state));
  const pct = allDone ? 100 : Math.max(0, Math.min(100, Math.round(stats.percentage || 0)));
  const progress = stats.count ? `<div class="queue-progress ${allDone ? 'done' : ''}" data-active="${stats.active > 0}"><div class="qp-head"><span class="qp-value">${pct}<i>%</i></span><span class="qp-meta">${allDone ? '全部完成' : `${stats.complete}/${stats.count} 个文件 · ${formatBytes(stats.uploaded)} / ${formatBytes(stats.total)}`}</span><span class="qp-right">${allDone ? icon('checkCircle') : stats.active && stats.speed ? `<span class="qp-speed">${formatBytes(stats.speed)}/s</span><span class="qp-eta">剩余 ${formatEta(stats.eta)}</span>` : stats.active ? '<span class="qp-speed">准备中…</span>' : ''}</span></div><div class="qp-bar" role="progressbar" aria-label="总上传进度" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div></div>` : '';
  return `<section class="panel queue-panel"><div class="panel-heading queue-head"><div class="queue-tabs" role="tablist" aria-label="上传记录筛选"><button class="queue-tab ${state.tab === 'all' ? 'active' : ''}" role="tab" aria-selected="${state.tab === 'all'}" data-action="tab-all">上传队列 <span>${stats.count}</span></button><button class="queue-tab ${state.tab === 'complete' ? 'active' : ''}" role="tab" aria-selected="${state.tab === 'complete'}" data-action="tab-complete">已完成 <span>${stats.complete}</span></button></div><div class="queue-tools">${stats.count && !allDone ? `<button class="btn btn-ghost" data-action="${anyPaused ? 'resume-all' : 'pause-all'}">${icon(anyPaused ? 'play' : 'pause')}${anyPaused ? '全部继续' : '全部暂停'}</button>` : ''}</div></div>${progress}${items.length ? `<ul class="queue-list" role="tabpanel" aria-label="文件上传记录">${items.map(fileRow).join('')}</ul>` : `<div class="empty-queue">${icon(state.tab === 'complete' ? 'checkCircle' : 'folder')}<h3>${state.tab === 'complete' ? '还没有完成的文件' : '还没有添加上传文件'}</h3></div>`}</section>`;
}
let renderTimer;
function updateQueue() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    const queue = $('#queue-container');
    if (queue) {
      const active = document.activeElement;
      const action = queue.contains(active) ? active.dataset.action : null;
      const key = active?.dataset.key;
      const scroll = $('.queue-list',queue)?.scrollTop || 0;
      queue.innerHTML = queueHtml();
      if ($('.queue-list',queue)) $('.queue-list',queue).scrollTop = scroll;
      if (action) {
        const target = [...queue.querySelectorAll('[data-action]')].find((element) => element.dataset.action === action && element.dataset.key === key);
        target?.focus({ preventScroll:true });
      }
    }
    const count = $('#nav-count'); if (count) count.textContent = String(state.manager?.items.length || 0);
  }, 180);
}
function render() {
  document.documentElement.dataset.theme = state.admin ? 'minimal' : themeFor(state.collection?.theme);
  $('#app').innerHTML = state.admin ? adminPage() : guestPage();
  $('#app').setAttribute('aria-busy', String(state.loading));
  bindForms(); bindDropzone();
}
function bindDropzone() {
  const drop = $('#dropzone');
  if (!drop || drop.classList.contains('disabled')) return;
  let depth = 0;
  drop.addEventListener('dragenter', (event) => { event.preventDefault(); depth++; drop.classList.add('drag-over'); });
  drop.addEventListener('dragover', (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; });
  drop.addEventListener('dragleave', (event) => { event.preventDefault(); if (--depth <= 0) { depth = 0; drop.classList.remove('drag-over'); } });
  drop.addEventListener('drop', async (event) => {
    event.preventDefault(); depth = 0; drop.classList.remove('drag-over');
    try { await addFiles(await filesFromDrop(event.dataTransfer)); } catch (error) { toast(error.message || '无法读取文件夹，请使用选择文件夹按钮', true); }
  });
}
async function addFiles(entries) {
  if (!state.manager || state.adding || collectionUnavailable() || state.accessError) return;
  if (!state.collection.allowFolders && entries.some((entry) => (entry.path || entry.file.webkitRelativePath || '').includes('/'))) { toast('此邀请不接受文件夹，请选择文件上传', true); return; }
  if (!entries.length) return;
  state.adding = true; $('#processing-note')?.classList.remove('hidden');
  try {
    const result = await state.manager.add(entries);
    toast([result.added ? `已添加 ${result.added} 个文件` : '',result.resumed ? `已匹配 ${result.resumed} 个续传文件` : '',result.duplicate ? `${result.duplicate} 个重复文件已跳过` : '',result.rejected ? `${result.rejected} 个文件超出大小或类型限制` : ''].filter(Boolean).join('，'), result.rejected > 0);
  } catch (error) { toast(`读取文件失败：${error.message}`, true); }
  finally { state.adding = false; $('#processing-note')?.classList.add('hidden'); }
}
async function startGuest(code = '') {
  const key = `shiguang-guest:${state.slug}`;
  let token = load(key);
  let session;
  if (token) {
    try { session = await api('/api/session', { token }); }
    catch (error) { if (error.status !== 401) throw error; save(key,null); token = null; }
  }
  if (session?.collection.slug !== state.slug) { session = null; token = null; }
  if (!session) {
    const result = await api(`/api/public/collections/${encodeURIComponent(state.slug)}/session`, { method:'POST', body:{ code } });
    token = result.token; state.collection = result.collection; save(key,token);
    session = await api('/api/session', { token });
  }
  state.collection = session.collection; state.accessError = ''; state.error = '';
  state.manager?.dispose(); state.manager = new UploadManager(token,state.collection);
  state.manager.restore(session.uploads);
  state.manager.addEventListener('change', updateQueue);
  state.manager.addEventListener('accesserror', (event) => { state.accessError = event.detail; state.manager.pauseAll(); render(); });
}
async function initGuest() {
  try {
    const data = await api(`/api/public/collections/${encodeURIComponent(state.slug)}`);
    state.collection = data.collection;
    document.title = `${state.collection.subtitle || state.collection.title} · 拾光`;
    if (!collectionUnavailable()) {
      if (state.collection.requiresCode && !load(`shiguang-guest:${state.slug}`)) { /* Wait for access code. */ }
      else {
        try { await startGuest(); }
        catch (error) { if (![401,403].includes(error.status)) throw error; save(`shiguang-guest:${state.slug}`,null); }
      }
    }
  } catch (error) {
    state.error = error.status === 404 ? '请使用收件人提供的专属交付链接；如链接已失效，请联系收件人重新发送。' : error.message;
  }
  state.loading = false; render();
}
function showHelp() {
  if (state.admin && !state.adminReady) {
    showDialog('收件人登录帮助', `<p>使用部署时设置的管理密码登录，即可创建收件邀请并查看交付记录。</p><p>需要交付文件时，请打开收件人提供的专属邀请链接。</p>`, `<button class="btn btn-primary" data-action="close-modal">明白了</button>`);
    return;
  }
  if (state.admin && state.adminReady) {
    showDialog('管理端使用指南', `<div class="help-step"><span class="step-number">01</span><div><h3>新建收件邀请</h3><p>选择使用场景和视觉风格，填写收件人、说明及保存子目录，设置访问码、截止时间和容量限制。</p></div></div><div class="help-step"><span class="step-number">02</span><div><h3>分享专属交付链接</h3><p>从上传者能够访问的域名打开管理端，再复制邀请中的链接。对方只会看到交付页面、上传进度和自己的记录。</p></div></div><div class="help-step"><span class="step-number">03</span><div><h3>查看收件与管理存储</h3><p>在邀请中查看交付文件，通过 NAS 文件管理器取件。项目部署目录和实际收件目录可位于不同存储卷，详细映射见「存储设置说明」。</p></div></div>`, `<button class="btn btn-primary" data-action="close-modal">明白了</button>`);
    return;
  }
  showDialog('文件交付指南', `<div class="help-step"><span class="step-number">01</span><div><h3>选择需要交付的文件</h3><p>可以批量选择、拖入多个文件，或选择整个文件夹。照片、视频和文档会保留原始质量。</p></div></div><div class="help-step"><span class="step-number">02</span><div><h3>随时暂停，继续上传</h3><p>你可以暂停或继续上传，网络波动时页面会自动重试。大文件可能需要更多时间，请保持网络连接。</p></div></div><div class="help-step"><span class="step-number">03</span><div><h3>中断后，重新选择原文件</h3><p>用同一浏览器重新打开这份链接，并选择同一批原文件，页面会匹配已完成的进度继续上传。请保留当前浏览器的记录。</p></div></div><div class="help-step"><span class="step-number">04</span><div><h3>显示「已完成」后再离开</h3><p>上传时请保持页面打开，手机上传时尽量不要锁屏。所有文件都显示「已完成」后，即表示交付成功。</p></div></div><p>如链接失效、容量不足或提示没有权限，请联系收件人。</p>`, `<button class="btn btn-primary" data-action="close-modal">我知道了 ${icon('check')}</button>`);
}
function showPrivacy() {
  if (state.admin && !state.adminReady) {
    showDialog('管理登录与隐私', `<p>此入口仅供收件人管理邀请和交付记录。请保管好管理密码，不要将它发送给交付者。</p><p>交付者使用独立的邀请链接，无需管理密码。</p>`, `<button class="btn btn-primary" data-action="close-modal">明白了</button>`);
    return;
  }
  if (state.admin && state.adminReady) {
    showDialog('管理与文件隐私', `<p>收件人通过管理端创建邀请、设置保存子目录并查看交付记录；上传者只会看到自己的交付页面。</p><p>文件写入部署时配置的 NAS 根目录。管理员需要维护目录权限、HTTPS、状态卷与文件备份。</p><p>请仅将邀请链接分享给交付者，管理密码由你自己保管。</p>${state.health?.demo ? `<div class="banner" style="margin-top:18px;margin-bottom:0">${icon('info')}当前为本地演示环境，尚未连接你的 NAS。</div>` : ''}`, `<button class="btn btn-primary" data-action="close-modal">明白了</button>`);
    return;
  }
  showDialog('你的文件与隐私', `<p>这份链接仅用于向收件人交付文件。页面只展示当前浏览器在这份邀请中的上传记录，不展示其他人的文件。</p><p>文件会保留原始质量与上传时的文件夹结构。交付记录会保留在当前浏览器身份下。</p><p>清理浏览器数据、更换浏览器或切换设备后，可能无法继续原来的上传，请保留当前浏览器的记录直到交付完成。</p><p>如需撤回已完成的文件或询问后续使用方式，请直接联系收件人。</p>`, `<button class="btn btn-primary" data-action="close-modal">明白了</button>`);
}
function showStorageHelp() {
  if (!state.admin || !state.adminReady) return;
  showDialog('部署与收件目录', `<p>访客上传应进入专用待验收目录，避免容器接触 NAS 上的其他资料。</p><p>统一部署时，在仓库根目录的 <code>.env</code> 设置 <code>NAS_UPLOAD_PATH</code>，并为拾光服务用户授予该目录读写权限。上传分片保存在该目录的 <code>.shiguang-parts</code> 内。</p><p>邀请的保存目录只能填写相对路径。文件完成上传后仍属于待验收内容，请先扫描、核对再归档。已有上传的邀请不能更换保存子目录。</p>`, `<button class="btn btn-primary" data-action="close-modal">明白了</button>`);
}
async function showSecurity() {
  const dialog = showDialog('安全与清理', '<p><i class="busy-indicator"></i> 正在读取安全策略…</p>');
  const data = await api('/api/admin/security', { token:state.adminToken });
  const p = data.policy, u = data.usage;
  $('.modal-body',dialog).innerHTML = `<dl class="detail-list"><div class="detail-row"><dt>全站已收与预留</dt><dd>${formatBytes(u.usedBytes)} / ${formatBytes(p.maxTotalUploadBytes)}</dd></div><div class="detail-row"><dt>全部上传任务</dt><dd>${u.recordCount} / ${p.maxUploadRecords}</dd></div><div class="detail-row"><dt>最低磁盘余量</dt><dd>${formatBytes(p.minFreeBytes)}</dd></div><div class="detail-row"><dt>闲置分片保留</dt><dd>${p.incompleteUploadTtlHours} 小时</dd></div><div class="detail-row"><dt>同时写入上限</dt><dd>全站 ${p.maxConcurrentWrites} / 单邀请 ${p.maxCollectionWrites}</dd></div></dl><p>新建任务按 IP 每分钟最多 ${p.uploadsPerIpPerMinute} 次，按邀请最多 ${p.uploadsPerCollectionPerMinute} 次。新访客会话按 IP 每分钟最多 ${p.sessionsPerIpPerMinute} 次。全站容量与磁盘余量在部署环境变量中调整。</p><p>每小时清理超过保留期的闲置未完成分片；已完成文件、正在传输的任务、正在恢复的完成日志和无法确认归属的文件不会被此清理删除。</p><p>扩展名限制与 SHA-256 校验不代表病毒扫描。收到的文件需要在待验收目录扫描、核对后再归档。</p><div id="cleanup-result" role="status"></div><button class="btn btn-secondary" id="preview-cleanup">预览可清理分片</button>`;
  $('#preview-cleanup',dialog).addEventListener('click', async event => {
    const button = event.currentTarget; button.disabled = true;
    try {
      const preview = await api('/api/admin/maintenance/cleanup', { method:'POST', token:state.adminToken, body:{ dryRun:true } });
      $('#cleanup-result',dialog).textContent = `本批可清理 ${preview.eligibleCount} 个闲置任务，约 ${formatBytes(preview.eligibleBytes)}。${preview.mayHaveMore ? '每批最多 500 个，可清理后再预览。' : ''}`;
      $('#confirm-cleanup',dialog)?.remove();
      if (preview.eligibleCount) {
        const confirm = document.createElement('button'); confirm.id = 'confirm-cleanup'; confirm.className = 'btn btn-danger'; confirm.textContent = '确认清理这些闲置分片';
        $('#cleanup-result',dialog).append(document.createElement('br'), confirm);
        confirm.addEventListener('click', async () => {
          confirm.disabled = true;
          try {
            const result = await api('/api/admin/maintenance/cleanup', { method:'POST', token:state.adminToken, body:{ dryRun:false } });
            $('#cleanup-result',dialog).textContent = `已清理 ${result.removedCount} 个闲置任务，回收 ${formatBytes(result.reclaimedBytes)}。执行时会重新检查任务状态。`;
            await refreshAdmin(); render();
          } catch (error) { toast(error.message,true); confirm.disabled = false; }
        });
      }
    } catch (error) { toast(error.message,true); }
    finally { button.disabled = false; }
  });
}
function resolveArchiveTemplate(template, c) {
  if (!template) return '';
  const now = new Date();
  const values = {
    yyyy: String(now.getFullYear()),
    MM: String(now.getMonth() + 1).padStart(2, '0'),
    dd: String(now.getDate()).padStart(2, '0'),
    category: scenarioFor(c.category).label,
    title: c.subtitle || c.title || '收件',
    slug: c.slug || '',
  };
  return String(template)
    .replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]).replace(/[\\/:*?"<>|]+/g, '-') : match))
    .replace(/^\/+|\/+$/g, '');
}
function showArchive(c) {
  const moving = Boolean(c.archiveEnabled);
  const initial = moving ? (c.archivePath || resolveArchiveTemplate(c.archiveTemplate, c)) : c.storagePath;
  const intro = moving
    ? `<p>把「${esc(c.subtitle || c.title)}」里已完成的文件搬到归档位置：先复制并逐份校验，通过后再删除收件区的副本、释放配额。已有 ${c.archivedCount || 0} 个文件移出。</p><p>收件区位置不变，新的上传和未完成的续传仍写入原处；整理只处理这一次已完成的文件。</p>`
    : `<p>把「${esc(c.subtitle || c.title)}」整个收件目录搬到新的位置。已收到的文件和文件夹会整体移动，未完成的上传会继续写入新目录。</p>`;
  const label = moving ? '归档位置（相对归档区）' : '新的保存子目录';
  const hint = moving
    ? `用 / 分隔文件夹，例如 宝宝照片/2026 或 家庭/2026。${c.archiveTemplate ? `已按模板「${c.archiveTemplate}」填好，可修改；` : ''}可以选已存在的目录；若目标已有同名但内容不同的文件，整理会中止，已移出的不会回退，剩余文件仍留在收件区。`
    : '用 / 分隔文件夹，例如 家庭/宝宝照片/2026。目标不能已存在文件，也不能位于当前目录内部或其上级。';
  const submitText = moving ? '整理并移出' : '移动目录';
  const body = `${intro}<form id="archive-form" class="form-grid"><div class="form-field full"><label for="archive-path">${label}</label><div class="field-path"><span>${moving ? '归档区 /' : '根目录 /'}</span><input id="archive-path" name="storagePath" value="${esc(initial)}"${moving ? ' placeholder="宝宝照片/2026"' : ''} maxlength="240" required></div><p class="field-hint">${hint}</p></div><div class="inline-error full" id="archive-error" role="alert"></div></form>`;
  const dialog = showDialog('整理归档', body, `<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="archive-form">${submitText}</button>`);
  const form = $('#archive-form', dialog);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = $('button[form="archive-form"]', dialog);
    const target = String(new FormData(form).get('storagePath')).trim();
    if (!target) { $('#archive-error', dialog).textContent = '请填写目标子目录'; return; }
    if (/^[/\\]|^[a-zA-Z]:|(^|[/\\])\.\.([/\\]|$)/.test(target)) { $('#archive-error', dialog).textContent = '请填写相对子目录，不要使用绝对路径或 ..'; return; }
    button.disabled = true;
    $('#archive-error', dialog).textContent = '';
    try {
      const result = await api(`/api/admin/collections/${c.id}/archive`, { method:'POST', token:state.adminToken, body:{ storagePath:target } });
      await refreshAdmin(); closeDialog(); render();
      toast(moving
        ? `已移出 ${result.moved} 个文件到 ${result.collection.archivePath}`
        : `已移动到 ${result.collection.storagePath}`);
    } catch (error) {
      $('#archive-error', dialog).textContent = error.message;
      button.disabled = false;
    }
  });
}
function showRevoke(c) {
  showDialog('撤销访客授权？', `<p>这份邀请的所有现有访客凭证会立即失效，中途上传也会停止。已收到的文件与交付记录会保留。</p><p>重新进入后会生成新的访客身份，无法用新身份接续旧任务。此操作不会修改链接或访问码；若需阻止对方再次进入，请关闭邀请或修改访问码。</p>`, '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-danger" id="confirm-revoke">撤销全部访客授权</button>', dialog => {
    $('#confirm-revoke',dialog).addEventListener('click', async event => {
      event.currentTarget.disabled = true;
      try {
        const result = await api(`/api/admin/collections/${c.id}/revoke-sessions`, { method:'POST', token:state.adminToken, body:{} });
        await refreshAdmin(); closeDialog(); render(); toast(`已撤销 ${result.revokedCount} 个访客凭证`);
      } catch (error) { toast(error.message,true); $('#confirm-revoke',dialog).disabled = false; }
    });
  });
}

function adminPage() {
  if (state.loading) return shell(gate());
  if (!state.adminReady) return shell(`<div class="page-head"><div><h1>访客收件管理</h1><p>管理分享邀请与访客交付的文件。</p></div></div><div class="login-wrap"><section class="login-panel">${icon('lock')}<h2>NAS 管理员登录</h2><p>使用 nas_app 手机端相同的管理员密码。网页端与 App 共用一个管理系统。</p><form id="login-form"><div class="form-field"><label for="admin-password">NAS 管理员密码</label><input id="admin-password" name="password" type="password" placeholder="请输入 NAS 管理员密码" required autocomplete="current-password" maxlength="256"></div><button class="btn btn-primary" type="submit">${icon('arrow')}进入收件管理</button><div id="login-error" class="inline-error" role="alert"></div></form></section></div>`);
  const summary = state.storage?.summary || { collectionCount:state.collections.length, fileCount:0, totalBytes:0, uploadingCount:0 };
  const disk = state.storage?.storage;
  return shell(`<div class="page-head"><div><h1>我的收件空间</h1><p>为照片、视频、生活记录和工作资料，创建各自的交付空间。</p></div><button class="btn btn-primary" data-action="new-collection">${icon('plus')}新建收件邀请</button></div>${state.health?.demo ? `<div class="banner">${icon('info')}当前是本地演示。部署到 NAS 后，通过挂载目录保存真实收件文件，并设置你自己的管理密码。</div>` : ''}<section class="admin-stats" aria-label="收件概况"><div class="stat-card"><div class="stat-label">收件邀请${icon('mail')}</div><div class="stat-value">${summary.collectionCount}</div><div class="stat-foot">每一份邀请，一个专属空间</div></div><div class="stat-card"><div class="stat-label">已收文件${icon('image')}</div><div class="stat-value">${summary.fileCount}</div><div class="stat-foot">完整保存，保留原始画质</div></div><div class="stat-card"><div class="stat-label">已收文件容量${icon('server')}</div><div class="stat-value">${formatBytes(summary.totalBytes)}</div><div class="stat-foot">${disk?.freeBytes != null ? `存储卷可用 ${formatBytes(disk.freeBytes)}` : '保存至已配置的存储目录'}</div></div><div class="stat-card"><div class="stat-label">待完成文件${icon('clock')}</div><div class="stat-value">${summary.uploadingCount}</div><div class="stat-foot">已预留容量，等待继续交付</div></div></section><div class="storage-note">${icon('folder')}<div><h3>每一份邀请，都能指定保存位置</h3><p>文件保存到「NAS 挂载根目录 / 邀请保存子目录」，并保留上传时的文件夹结构。</p></div><button class="text-link" data-action="storage-help">如何配置 ${icon('chevron','',12)}</button></div><div class="page-head"><div><h1 style="font-size:15px">收件邀请 <span class="muted" style="font-size:11px;font-weight:400;margin-left:6px">${state.collections.length}</span></h1></div><button class="btn btn-ghost" data-action="admin-refresh">${icon('refresh')}刷新</button></div><div class="collection-grid">${state.collections.length ? state.collections.map(collectionCard).join('') : `<div class="admin-empty">${icon('mail')}<h3>创建你的第一份收件邀请</h3><p>选择场景与风格，设置保存目录，分享专属链接即可收件。</p><button class="btn btn-primary" data-action="new-collection">${icon('plus')}新建收件邀请</button></div>`}</div>`);
}
function collectionCard(c) {
  const open = c.status === 'open' && !(c.expiresAt && Date.parse(c.expiresAt) <= Date.now());
  const label = c.status === 'closed' ? '已关闭' : open ? '收件中' : '已到期';
  return `<article class="collection-card"><div class="collection-top"><div class="collection-mark ${esc(c.category)}">${icon(scenarioFor(c.category).icon)}</div><div><h3>${esc(c.subtitle || c.title)}</h3><p>${esc(scenarioFor(c.category).label)} · ${esc(themes[themeFor(c.theme)].label)} · ${c.requiresCode ? '访问码保护' : '持链接可上传'}${c.autoOrganize ? ' · 自动整理' : ''}${c.retentionDays ? ` · 保留 ${c.retentionDays} 天` : ''}</p></div><span class="status-pill ${open ? '' : 'closed'}">${label}</span></div><p class="collection-description">${esc(c.title)}</p><div class="collection-path" title="${esc(c.storagePath)}">${icon('folder')}<span>保存目录 / ${esc(c.storagePath)}</span><button class="text-link" data-action="archive-collection" data-id="${esc(c.id)}">整理${icon('chevron','',12)}</button></div>${c.archivePath ? `<div class="collection-path archived" title="${esc(c.archivePath)}">${icon('archive')}<span>已移出 / ${esc(c.archivePath)}</span></div>` : ''}<div class="collection-meta"><span><b>${c.fileCount || 0}</b>个文件</span><span><b>${formatBytes(c.totalBytes || 0)}</b></span>${c.archivedCount ? `<span>已移出 <b>${c.archivedCount}</b> 个 · ${formatBytes(c.archivedBytes || 0)}</span>` : ''}<span>${c.expiresAt ? `${date(c.expiresAt)} 截止` : '长期有效'}</span></div><div class="collection-actions"><button class="btn btn-ghost copy-action" data-action="share" data-id="${esc(c.id)}">${icon('link')}分享链接</button><button class="btn btn-ghost" data-action="files" data-id="${esc(c.id)}">查看文件</button><button class="btn btn-ghost" data-action="edit-collection" data-id="${esc(c.id)}">设置</button><button class="icon-btn" data-action="toggle-collection" data-id="${esc(c.id)}" aria-label="${c.status === 'open' ? '关闭收件' : '开启收件'}" title="${c.status === 'open' ? '关闭收件' : '开启收件'}">${icon(c.status === 'open' ? 'pause' : 'play')}</button></div></article>`;
}
async function refreshAdmin() {
  const [collections, storage] = await Promise.all([api('/api/admin/collections', { token:state.adminToken }),api('/api/admin/storage', { token:state.adminToken })]);
  state.collections = collections.collections.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)); state.storage = storage; state.adminReady = true;
}
async function initAdmin() {
  if (state.adminToken) {
    try { await refreshAdmin(); }
    catch (error) { if (error.status === 401) { save(NAS_ADMIN_SESSION_KEY,null); state.adminToken = null; } else toast(error.message,true); }
  }
  state.loading = false; render();
}
function localDateTime(value) {
  if (!value) return '';
  const d = new Date(value); return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
function showCollectionForm(existing = null) {
  const c = existing || {};
  const preset = scenarioFor(c.category);
  const frozen = !!existing && !!(c.fileCount || c.uploadingCount);
  const initialExpiry = existing ? localDateTime(c.expiresAt) : localDateTime(Date.now()+30*86400000);
  const body = `<form id="collection-form" class="form-grid">
    <div class="form-field full"><label for="collection-subtitle">收件邀请名称</label><input id="collection-subtitle" name="subtitle" value="${esc(c.subtitle)}" maxlength="100" placeholder="例如：本次交付 / 家庭相册 / 项目资料" required></div>
    <div class="form-field"><label for="collection-category">使用场景</label><select id="collection-category" name="category">${Object.entries(categories).map(([key,label]) => `<option value="${key}" ${key === (c.category || 'other') ? 'selected' : ''}>${label}</option>`).join('')}</select><p class="field-hint">场景提供文案建议，视觉风格可独立选择。</p></div>
    <div class="form-field"><label for="collection-recipient">收件人名称</label><input id="collection-recipient" name="recipientName" value="${esc(c.recipientName)}" placeholder="个人、家庭或团队名称" required maxlength="60"></div>
    <fieldset class="theme-options full"><legend>视觉风格</legend>${Object.entries(themes).map(([key,theme]) => `<label class="theme-option" title="${esc(theme.description)}"><input type="radio" name="theme" value="${key}" ${key === themeFor(c.theme) ? 'checked' : ''}><span class="theme-swatch swatch-${key}" aria-hidden="true"></span><span>${theme.label}</span></label>`).join('')}</fieldset>
    <div class="form-field full"><label for="collection-title">上传页标题</label><input id="collection-title" name="title" value="${esc(c.title || preset.title)}" required maxlength="60"></div>
    <div class="form-field full"><label for="collection-description">给上传者的话</label><textarea id="collection-description" name="description" maxlength="500" placeholder="说明本次需要交付的文件与整理方式">${esc(c.description ?? preset.description)}</textarea></div>
    <div class="collection-preview full"><span class="preview-label">收件页预览</span><div id="collection-preview"></div></div>
    <div class="form-divider">NAS 保存位置</div>
    <div class="form-field full"><label for="collection-path">保存子目录 *</label><div class="field-path"><span>根目录 /</span><input id="collection-path" name="storagePath" value="${esc(c.storagePath)}" placeholder="${esc(preset.pathHint)}" maxlength="240" ${frozen ? 'readonly' : 'required'}></div><p class="field-hint">${frozen ? '此邀请已有上传记录，保存目录已固定。需要换位置时，请用列表里的“整理”整体移动。' : '填写相对路径，用 / 分隔文件夹。实际 NAS 根目录在部署配置中指定。'}</p></div>
    <div class="form-divider">收件权限与容量</div><p class="field-hint full">建议每人或每次交付新建邀请，设置访问码和截止时间。修改或移除访问码会立即撤销现有访客凭证。</p>
    <div class="form-field full"><label for="collection-archive-template">整理归档位置模板（可选）</label><input id="collection-archive-template" name="archiveTemplate" value="${esc(c.archiveTemplate || '')}" placeholder="例如 宝宝照片/{yyyy}-{MM}" maxlength="200"><p class="field-hint">点“整理”时按这个模板自动填好位置，仍可临时改。可用 {yyyy} {MM} {dd} {category} {title} {slug}，相对归档区。</p></div>
    <div class="form-field"><label for="collection-code">${existing ? '重置访问码' : '访问码（可选）'}</label><input id="collection-code" name="accessCode" type="text" autocomplete="off" placeholder="${existing && c.requiresCode ? '留空保留现有访问码' : '留空表示持链接可上传'}" maxlength="128">${existing && c.requiresCode ? '<label class="checkbox-label"><input type="checkbox" name="removeCode">移除现有访问码</label>' : ''}</div>
    <div class="form-field"><label for="collection-expiry">截止时间</label><input id="collection-expiry" name="expiresAt" type="datetime-local" value="${initialExpiry}"><p class="field-hint">留空表示长期有效。</p></div>
    <div class="form-field"><label for="collection-total">总收件容量（GB）</label><input id="collection-total" name="maxTotal" type="number" min="0.001" step="any" required value="${c.maxTotalBytes ? c.maxTotalBytes/1e9 : 500}"></div>
    <div class="form-field"><label for="collection-max-file">单个文件上限（GB）</label><input id="collection-max-file" name="maxFile" type="number" min="0.001" step="any" required value="${c.maxFileBytes ? c.maxFileBytes/1e9 : 50}"></div>
    <div class="form-field"><label for="collection-max-files">文件数量上限</label><input id="collection-max-files" name="maxFiles" type="number" min="1" max="100000" step="1" required value="${c.maxFiles ?? 10000}"><p class="field-hint">按邀请累计，包含未完成和零字节文件。</p></div>
    <div class="form-field full"><label for="collection-extensions">允许的文件类型（可选）</label><input id="collection-extensions" name="extensions" value="${esc((c.acceptedExtensions || []).join(', '))}" placeholder="留空接受全部类型，例如 jpg, mp4, pdf, zip"><p class="field-hint">填写扩展名，用逗号或空格分隔；文件内容仍需扫描验收。</p></div>
    <label class="checkbox-label full"><input name="allowFolders" type="checkbox" ${c.allowFolders !== false ? 'checked' : ''}>允许上传文件夹并保留目录结构</label>
    <div class="form-field"><label for="collection-retention">收件保留期（天）</label><input id="collection-retention" name="retentionDays" type="number" min="0" max="3650" step="1" value="${c.retentionDays ?? 0}"><p class="field-hint">0 表示永久保留；到期后由清理任务删除收件。</p></div>
    <label class="checkbox-label full"><input name="autoOrganize" type="checkbox" ${c.autoOrganize ? 'checked' : ''}>自动整理：按类型归入 照片 / 视频 / 音频 / 文档 / 压缩包 / 其他 子目录</label>
    <div class="inline-error full" id="collection-error" role="alert"></div>
  </form>`;
  const dialog = showDialog(existing ? '设置收件邀请' : '新建收件邀请', body, `${existing ? `<button class="btn btn-ghost" data-action="revoke-sessions" data-id="${esc(c.id)}">撤销访客授权</button>` : ''}<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="collection-form">${icon(existing ? 'check' : 'plus')}${existing ? '保存设置' : '创建收件链接'}</button>`);
  const form = $('#collection-form', dialog);
  let previousPreset = preset;
  function updatePreview() {
    const values = new FormData(form);
    $('#collection-preview', dialog).innerHTML = invitationHero({ category:values.get('category'), theme:values.get('theme'), title:values.get('title'), description:values.get('description'), subtitle:values.get('subtitle'), recipientName:values.get('recipientName') });
  }
  $('#collection-category', dialog).addEventListener('change', () => {
    const next = scenarioFor(form.elements.category.value);
    for (const [field, key] of [['title','title'], ['description','description']]) {
      if (!form.elements[field].value || form.elements[field].value === previousPreset[key]) form.elements[field].value = next[key];
    }
    form.elements.storagePath.placeholder = next.pathHint;
    previousPreset = next;
    updatePreview();
  });
  form.addEventListener('input', updatePreview);
  form.addEventListener('change', updatePreview);
  updatePreview();
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); const values = new FormData(form);
    const code = String(values.get('accessCode')).trim();
    const payload = {
      title:String(values.get('title')).trim(), subtitle:String(values.get('subtitle')).trim(), description:String(values.get('description')).trim(), recipientName:String(values.get('recipientName')).trim(), category:values.get('category'), theme:values.get('theme'), storagePath:String(values.get('storagePath')).trim(),
      expiresAt:values.get('expiresAt') ? new Date(String(values.get('expiresAt'))).toISOString() : null,
      maxFiles:Number(values.get('maxFiles')), archiveTemplate:String(values.get('archiveTemplate') || '').trim(), maxTotalBytes:Math.round(Number(values.get('maxTotal'))*1e9), maxFileBytes:Math.round(Number(values.get('maxFile'))*1e9),
      acceptedExtensions:String(values.get('extensions')).split(/[,，\s]+/).map((part) => part.trim().toLowerCase().replace(/^\./,'')).filter(Boolean), allowFolders:values.has('allowFolders'),
      autoOrganize:values.has('autoOrganize'), retentionDays:Number(values.get('retentionDays') || 0),
    };
    if (!existing || code || values.has('removeCode')) payload.accessCode = values.has('removeCode') ? '' : code;
    if (payload.maxFileBytes > payload.maxTotalBytes) { $('#collection-error',dialog).textContent = '单个文件上限不能大于总收件容量'; return; }
    if (/^[/\\]|^[a-zA-Z]:|(^|[/\\])\.\.([/\\]|$)/.test(payload.storagePath)) { $('#collection-error',dialog).textContent = '请填写相对于 NAS 根目录的子目录，不要使用绝对路径或 ..'; return; }
    const submit = $('button[type="submit"]',dialog); submit.disabled = true;
    try {
      const result = await api(existing ? `/api/admin/collections/${existing.id}` : '/api/admin/collections', { method:existing ? 'PATCH' : 'POST', token:state.adminToken, body:payload });
      await refreshAdmin(); closeDialog(); render();
      if (!existing) showShare(result.collection, code); else toast('收件邀请已更新');
    } catch (error) { $('#collection-error',dialog).textContent = error.message; }
    finally { submit.disabled = false; }
  });
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const input = document.createElement('textarea'); input.value = text; input.style.position = 'fixed'; input.style.opacity = '0';
    const host = $('#modal-root dialog[open]') || document.body; host.append(input); input.select();
    const copied = document.execCommand('copy'); input.remove();
    if (!copied) throw new Error('浏览器暂不支持自动复制，请选中链接手动复制');
  }
}
function showShare(c, code = '') {
  const link = `${location.origin}/r/${encodeURIComponent(c.slug)}`;
  const local = ['127.0.0.1','localhost','[::1]'].includes(location.hostname);
  const dialog = showDialog('分享这份收件邀请', `<p>将专属链接发送给需要交付文件的人，对方打开即可批量上传。</p><div class="copy-box"><input id="share-link" aria-label="收件链接" readonly value="${esc(link)}"><button class="icon-btn" data-action="copy-current-share" title="复制链接" aria-label="复制链接">${icon('copy')}</button></div>${code ? `<div class="share-code">本次设置的访问码：<strong>${esc(code)}</strong><br>请妥善记下，关闭后不会再次显示。</div>` : c.requiresCode ? `<p>此链接需要访问码，请将你设置的访问码一并告诉上传者。</p>` : `<p>此链接未设置访问码，请仅分享给你信任的人。</p>`}<div class="storage-map">保存至：<code>NAS 根目录 / ${esc(c.storagePath || '专属收件目录')}</code></div>${local ? `<div class="banner" style="margin-bottom:0">${icon('info')}当前地址只供本机预览。部署到 NAS 后，请通过可访问的 NAS 域名或 IP 打开管理端，再复制分享链接。</div>` : ''}`, `<a class="btn btn-secondary" href="${esc(link)}" target="_blank" rel="noopener">预览收件页 ${icon('arrow')}</a><button class="btn btn-primary" data-action="copy-current-share">${icon('copy')}复制收件链接</button>`);
  dialog.querySelectorAll('[data-action="copy-current-share"]').forEach((button) => button.addEventListener('click', async () => { try { await copyText(link); toast('收件链接已复制'); } catch (error) { toast(error.message,true); } }));
}
function savedFilePath(file) {
  if (file.storedPath) return file.storedPath;
  const relative = file.relativePath || file.name;
  if (!file.storedName) return relative;
  const directory = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/') + 1) : '';
  return directory + file.storedName;
}
async function showFiles(c) {
  const dialog = showDialog(c.subtitle || c.title, `<p><i class="busy-indicator"></i> 正在读取交付记录…</p>`);
  try {
    const { files } = await api(`/api/admin/collections/${c.id}/files`, { token:state.adminToken });
    const archived = c.archivedCount ? `<br>已移出 <b>${c.archivedCount}</b> 个文件（${formatBytes(c.archivedBytes || 0)}）到归档区 <code>${esc(c.archivePath)}</code>` : '';
    $('.modal-body',dialog).innerHTML = `<p>保存目录：<code>${esc(c.storagePath)}</code>${archived}<br>文件可在 NAS 文件管理器中查看和整理。</p>${files.length ? `<ul class="admin-file-list">${files.map((file) => `<li class="admin-file-row">${icon(fileType(file.name)[0])}<div class="file-body"><span class="file-name" title="${esc(file.archivedPath || savedFilePath(file))}">${esc(file.storedName || file.name)}</span><p>${file.archivedAt ? `归档区 / ${esc(file.archivedPath)}` : esc(savedFilePath(file))} · ${date(file.completedAt || file.createdAt)}</p></div><span class="file-size">${formatBytes(file.size)}</span>${file.archivedAt ? `<span class="status-pill archived">已移出</span>` : `<span class="status-pill ${file.status === 'complete' ? '' : 'closed'}">${file.status === 'complete' ? '已收到' : '待完成'}</span>`}</li>`).join('')}</ul>` : `<div class="empty-queue">${icon('folder')}<h3>还没有收到文件</h3><p>把收件链接分享出去，即可开始接收文件。</p></div>`}`;
  } catch (error) { $('.modal-body',dialog).innerHTML = `<p>${esc(error.message)}</p>`; }
}
function bindForms() {
  $('#code-form')?.addEventListener('submit', async (event) => {
    event.preventDefault(); const button = $('button[type="submit"]', event.target); button.disabled = true;
    $('#code-error').textContent = '';
    try { await startGuest($('#access-code').value); render(); }
    catch (error) { $('#code-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  $('#login-form')?.addEventListener('submit', async (event) => {
    event.preventDefault(); const button = $('button[type="submit"]', event.target); button.disabled = true;
    $('#login-error').textContent = '';
    try {
      const { token } = await api('/api/v1/admin/login', { method:'POST', body:{ password:$('#admin-password').value } });
      state.adminToken = token; save(NAS_ADMIN_SESSION_KEY, token); await refreshAdmin(); render();
    } catch (error) { $('#login-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  for (const id of ['file-input','folder-input']) {
    $('#'+id)?.addEventListener('change', async (event) => {
      const entries = [...event.target.files].map((file) => ({ file, path:file.webkitRelativePath || file.name }));
      event.target.value = ''; await addFiles(entries);
    });
  }
}
async function action(name, element) {
  if (ADMIN_ACTIONS.has(name) && (!state.admin || !state.adminReady)) return;
  const c = state.collections.find((item) => item.id === element.dataset.id);
  switch (name) {
    case 'nav-upload': state.nav = 'upload'; render(); break;
    case 'nav-history': state.nav = 'history'; render(); break;
    case 'admin-home': if (state.adminReady) { await refreshAdmin(); render(); } break;
    case 'choose-files': if (!$('#file-input')) { state.nav = 'upload'; render(); } $('#file-input')?.click(); break;
    case 'choose-folder': $('#folder-input')?.click(); break;
    case 'pause': state.manager?.pause(element.dataset.key); break;
    case 'resume': state.manager?.resume(element.dataset.key); break;
    case 'remove': {
      const item = state.manager?.items.find((entry) => entry.key === element.dataset.key);
      if (!item) break;
      if (!item.serverId || item.offset === 0) { await state.manager.remove(item.key); break; }
      showDialog('取消这个文件的上传？', `<p>取消后会删除「${esc(item.name)}」已上传的分块并释放预留容量。以后可以重新添加。</p>`, `<button class="btn btn-secondary" data-action="close-modal">保留上传</button><button class="btn btn-danger" id="confirm-remove">取消并删除分块</button>`, (dialog) => {
        $('#confirm-remove',dialog).addEventListener('click', async (event) => {
          event.target.disabled = true;
          try { await state.manager.remove(item.key); closeDialog(); toast('已取消该文件的上传'); }
          catch (error) { toast(error.message,true); event.target.disabled = false; }
        });
      }); break;
    }
    case 'pause-all': state.manager?.pauseAll(); break;
    case 'resume-all': state.manager?.resumeAll(); break;
    case 'tab-all': state.tab = 'all'; updateQueue(); break;
    case 'tab-complete': state.tab = 'complete'; updateQueue(); break;
    case 'help': showHelp(); break;
    case 'privacy': showPrivacy(); break;
    case 'storage-help': showStorageHelp(); break;
    case 'security-settings': await showSecurity(); break;
    case 'revoke-sessions': if (c) showRevoke(c); break;
    case 'archive-collection': if (c) showArchive(c); break;
    case 'close-modal': closeDialog(); break;
    case 'reload': location.reload(); break;
    case 'new-collection': showCollectionForm(); break;
    case 'edit-collection': if (c) showCollectionForm(c); break;
    case 'share': if (c) showShare(c); break;
    case 'files': if (c) await showFiles(c); break;
    case 'admin-refresh': element.disabled = true; await refreshAdmin(); render(); toast('收件记录已更新'); break;
    case 'toggle-collection':
      if (c) {
        const closing = c.status === 'open';
        showDialog(closing ? '暂时关闭收件？' : '重新开启收件？', `<p>${closing ? '关闭后，访客将不能新增或继续上传。已收到的文件会保留，你可以随时重新开启。' : '开启后，持有链接的访客可以继续上传。原来的截止时间仍然生效，可在设置中调整。'}</p>`, `<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" id="confirm-toggle">${closing ? '关闭收件' : '开启收件'}</button>`, (dialog) => {
          $('#confirm-toggle',dialog).addEventListener('click', async (event) => {
            event.target.disabled = true;
            try { await api(`/api/admin/collections/${c.id}`, { method:'PATCH', token:state.adminToken, body:{ status:closing ? 'closed' : 'open' } }); await refreshAdmin(); closeDialog(); render(); toast(closing ? '收件邀请已关闭' : '收件邀请已开启'); }
            catch (error) { toast(error.message,true); event.target.disabled = false; }
          });
        });
      } break;
    case 'logout':
      await api('/api/v1/admin/logout', { method:'POST', token:state.adminToken, body:{} });
      state.adminToken = null; state.adminReady = false; save(NAS_ADMIN_SESSION_KEY,null); render(); break;
  }
}
document.addEventListener('click', (event) => {
  const element = event.target.closest('[data-action]');
  if (!element || element.disabled) return;
  const name = element.dataset.action;
  if (name === 'copy-current-share') return;
  action(name,element).catch((error) => { toast(error.message,true); if (element.isConnected) element.disabled = false; });
});
document.addEventListener('dragover', (event) => { if ([...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault(); });
document.addEventListener('drop', (event) => { if ([...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault(); });
addEventListener('beforeunload', (event) => {
  if (state.manager?.stats.active || state.adding) { event.preventDefault(); event.returnValue = ''; }
});
async function boot() {
  render();
  try { state.health = await api('/api/health'); } catch { state.health = null; }
  if (state.admin) await initAdmin(); else await initGuest();
}
boot().catch((error) => { state.loading = false; state.error = error.message; render(); toast(error.message,true); });
