const $ = selector => document.querySelector(selector);
let currentPath = decodeURIComponent(location.pathname) || '/';
if (!currentPath.startsWith('/')) currentPath = '/';
let items = [];
let downloadTimer;
let pending115Requests = 0;
let loadingTimer;

async function api(url, options = {}) {
  const { loading = true, ...fetchOptions } = options;
  if (loading) startLoading();
  try {
    const response = await fetch(url, { ...fetchOptions, headers: { 'content-type': 'application/json', ...(fetchOptions.headers || {}) } });
    if (response.status === 401 && url !== '/api/login') showLogin();
    if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error || `请求失败 (${response.status})`); }
    return response.status === 204 ? null : await response.json();
  } finally {
    if (loading) stopLoading();
  }
}

function startLoading() {
  pending115Requests += 1;
  loadingTimer ||= setTimeout(() => {
    if (pending115Requests > 0) $('#loading')?.classList.add('show');
  }, 150);
}

function stopLoading() {
  pending115Requests = Math.max(0, pending115Requests - 1);
  if (pending115Requests) return;
  clearTimeout(loadingTimer);
  loadingTimer = null;
  $('#loading')?.classList.remove('show');
}

function showLogin() {
  closeActionMenus();
  $('#appView').hidden = true;
  $('#loginView').hidden = false;
  $('#loginPassword').focus();
}

function showApp() {
  $('#loginView').hidden = true;
  $('#appView').hidden = false;
}

async function login() {
  const password = $('#loginPassword').value;
  if (!password) return $('#loginError').textContent = '请输入密码';
  const button = $('#loginButton');
  button.disabled = true;
  $('#loginError').textContent = '';
  try {
    await api('/api/login', { ...post({ password }), loading: false });
    $('#loginPassword').value = '';
    showApp();
    await initialize();
  } catch (error) {
    $('#loginError').textContent = error.message;
    $('#loginPassword').select();
  } finally { button.disabled = false; }
}

async function load() {
  try {
    const data = await api(`/api/files?path=${encodeURIComponent(currentPath)}`);
    items = data.files; render();
  } catch (error) { toast(error.message); }
}

function render() {
  const query = $('#search').value.toLowerCase();
  const visible = items.filter(item => item.name.toLowerCase().includes(query));
  $('#empty').hidden = visible.length !== 0;
  $('#files').innerHTML = visible.map((item, index) => `<tr><td><div class="name" data-open="${esc(item.name)}"><span class="icon">${item.isDir ? '📁' : fileIcon(item.name)}</span><span>${esc(item.name)}</span></div></td><td class="muted">${item.isDir ? '—' : size(item.size)}</td><td class="muted">${new Date(item.modifiedAt).toLocaleString()}</td><td><div class="menu action-overflow"><button class="action-more" type="button" aria-expanded="false" aria-controls="fileActions-${index}" aria-label="${esc(item.name)}的更多操作">更多</button><div class="action-options" id="fileActions-${index}">${item.isDir ? '' : `<button data-download="${esc(item.name)}">下载</button><button class="link-action" data-link="${esc(item.name)}">复制直链</button>`}<button data-rename="${esc(item.name)}">重命名</button><button data-transfer="${esc(item.name)}">移动</button><button data-copy="${esc(item.name)}">复制</button><button data-delete="${esc(item.name)}">删除</button></div></div></td></tr>`).join('');
  renderCrumbs(); bindRows();
}

function bindRows() {
  document.querySelectorAll('[data-open]').forEach(el => el.onclick = () => {
    const item = items.find(x => x.name === el.dataset.open); const target = join(currentPath, item.name);
    if (item.isDir) navigate(target); else window.open(`/api/download?path=${encodeURIComponent(target)}`, '_blank');
  });
  document.querySelectorAll('[data-download]').forEach(el => el.onclick = () => location.href = `/api/download?path=${encodeURIComponent(join(currentPath, el.dataset.download))}`);
  document.querySelectorAll('[data-link]').forEach(el => el.onclick = async () => {
    try {
      const data = await api(`/api/link?path=${encodeURIComponent(join(currentPath, el.dataset.link))}`);
      const input = $('#directLinkUrl');
      input.value = data.url;
      $('#directLinkStatus').hidden = true;
      $('#directLinkStatus').textContent = '';
      $('#directLinkDialog').showModal();
      input.focus(); input.select();
    } catch (error) { toast(error.message); }
  });
  document.querySelectorAll('[data-rename]').forEach(el => el.onclick = async () => {
    const name = prompt('新名称', el.dataset.rename);
    if (!name) return;
    return action(() => api('/api/rename', post({ path: join(currentPath, el.dataset.rename), name })));
  });
  document.querySelectorAll('[data-delete]').forEach(el => el.onclick = async () => { if (confirm(`确定删除“${el.dataset.delete}”？文件将进入 115 回收站。`)) action(() => api('/api/delete', post({ path: join(currentPath, el.dataset.delete) }))); });
  document.querySelectorAll('[data-transfer]').forEach(el => el.onclick = () => transfer(el.dataset.transfer, 'move'));
  document.querySelectorAll('[data-copy]').forEach(el => el.onclick = () => transfer(el.dataset.copy, 'copy'));
}

async function transfer(name, mode) {
  const destination = prompt(`${mode === 'copy' ? '复制' : '移动'}到目录（绝对路径）`, '/');
  if (destination) action(() => api('/api/transfer', post({ path: join(currentPath, name), destination, mode })));
}

function renderCrumbs() {
  const parts = currentPath.split('/').filter(Boolean); let built = '';
  $('#breadcrumbs').innerHTML = `<a data-path="/">根目录</a>` + parts.map(part => { built += `/${part}`; return ` / <a data-path="${esc(built)}">${esc(part)}</a>`; }).join('');
  document.querySelectorAll('[data-path]').forEach(el => el.onclick = () => navigate(el.dataset.path));
}
function navigate(value) { currentPath = value || '/'; history.pushState({}, '', currentPath.split('/').map(encodeURIComponent).join('/')); load(); }
function join(base, name) { return `${base.replace(/\/$/, '')}/${name}`; }
function post(body) { return { method: 'POST', body: JSON.stringify(body) }; }
async function action(callback) { try { await callback(); await load(); toast('操作成功'); } catch (error) { toast(error.message); } }
function toast(message) { const el = $('#toast'); el.textContent = message; el.classList.add('show'); setTimeout(() => el.classList.remove('show'), 2500); }
function esc(value) { return String(value).replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]); }
function size(bytes) { if (!bytes) return '0 B'; const units = ['B','KB','MB','GB','TB']; const i = Math.min(Math.floor(Math.log(bytes)/Math.log(1024)),4); return `${(bytes/1024**i).toFixed(i ? 1 : 0)} ${units[i]}`; }
function fileIcon(name) { const ext = name.split('.').pop().toLowerCase(); return ['jpg','jpeg','png','gif','webp'].includes(ext) ? '🖼️' : ['mp4','mkv','mov','avi'].includes(ext) ? '🎬' : ['mp3','flac','wav'].includes(ext) ? '🎵' : '📄'; }

async function copyDirectLink() {
  const input = $('#directLinkUrl');
  const status = $('#directLinkStatus');
  status.hidden = false;
  input.focus(); input.select();
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) await navigator.clipboard.writeText(input.value);
    else if (!document.execCommand('copy')) throw new Error('复制失败');
    status.textContent = '永久直链已复制（无签名）';
  } catch {
    input.focus(); input.select();
    status.textContent = '请按 Ctrl+C / Cmd+C 或长按文本框手动复制';
  }
}

function closeActionMenus() {
  document.querySelectorAll('.action-overflow.is-open').forEach(menu => {
    menu.classList.remove('is-open');
    menu.querySelector('.action-more').setAttribute('aria-expanded', 'false');
    const panel = menu.querySelector('.action-options');
    panel.style.removeProperty('top'); panel.style.removeProperty('left'); panel.style.removeProperty('max-height');
  });
}

function positionActionMenu(menu) {
  const button = menu.querySelector('.action-more').getBoundingClientRect();
  const panel = menu.querySelector('.action-options');
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop || 0;
  const viewportLeft = viewport?.offsetLeft || 0;
  const viewportHeight = viewport?.height || window.innerHeight;
  const viewportWidth = viewport?.width || window.innerWidth;
  panel.style.maxHeight = `${Math.max(44, viewportHeight - 24)}px`;
  const bounds = panel.getBoundingClientRect();
  const below = button.bottom + 8;
  const bottomEdge = viewportTop + viewportHeight - 12;
  const desiredTop = below + bounds.height <= bottomEdge ? below : button.top - bounds.height - 8;
  const top = Math.max(viewportTop + 12, Math.min(desiredTop, bottomEdge - bounds.height));
  const left = Math.max(viewportLeft + 12, Math.min(button.right - bounds.width, viewportLeft + viewportWidth - bounds.width - 12));
  panel.style.top = `${top}px`; panel.style.left = `${left}px`;
}

function repositionActionMenus() {
  document.querySelectorAll('.action-overflow.is-open').forEach(positionActionMenu);
}

document.addEventListener('click', event => {
  const toggle = event.target.closest('.action-more');
  if (toggle) {
    const menu = toggle.closest('.action-overflow');
    const opening = !menu.classList.contains('is-open');
    closeActionMenus();
    if (opening) {
      menu.classList.add('is-open');
      toggle.setAttribute('aria-expanded', 'true');
      positionActionMenu(menu);
    }
    return;
  }
  if (!event.target.closest('.action-options') || event.target.closest('.action-options button')) closeActionMenus();
}, true);
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const toggle = document.querySelector('.action-overflow.is-open .action-more');
  closeActionMenus(); toggle?.focus();
});
document.addEventListener('focusin', event => {
  const menu = document.querySelector('.action-overflow.is-open');
  if (menu && !menu.contains(event.target)) closeActionMenus();
});
document.addEventListener('scroll', event => {
  if (event.target.closest?.('.action-options')) return;
  const menu = document.querySelector('.action-overflow.is-open');
  if (menu?.contains(document.activeElement) && document.activeElement.matches('input')) positionActionMenu(menu);
  else closeActionMenus();
}, true);
let actionViewportWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth !== actionViewportWidth) closeActionMenus();
  else repositionActionMenus();
  actionViewportWidth = window.innerWidth;
});
window.visualViewport?.addEventListener('resize', repositionActionMenus);
window.visualViewport?.addEventListener('scroll', repositionActionMenus);

$('#refresh').onclick = load;
$('#copyDirectLink').onclick = copyDirectLink;
$('#closeDirectLink').onclick = () => $('#directLinkDialog').close();
function closeDialogOnBackdrop(event) {
  const dialog = event.currentTarget;
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
}
$('#directLinkDialog').onclick = closeDialogOnBackdrop;
$('#uploadButton').onclick = () => $('#upload').click();
$('#loginButton').onclick = login;
$('#loginPassword').onkeydown = event => { if (event.key === 'Enter') login(); };
$('#logout').onclick = async () => { await api('/api/logout', { method: 'POST', loading: false }); showLogin(); };
$('#downloads').onclick = () => {
  $('#downloadTarget').textContent = `保存到 ${currentPath}`;
  $('#downloadDialog').showModal();
  loadDownloadTasks();
  clearInterval(downloadTimer);
  downloadTimer = setInterval(loadDownloadTasks, 1000);
};
$('#closeDownloads').onclick = () => $('#downloadDialog').close();
$('#downloadDialog').onclick = closeDialogOnBackdrop;
$('#downloadDialog').onclose = () => clearInterval(downloadTimer);
$('#addDownloads').onclick = async () => {
  const urls = $('#downloadUrls').value.split('\n').map(value => value.trim()).filter(Boolean);
  if (!urls.length) return toast('请输入下载链接');
  const button = $('#addDownloads'); button.disabled = true;
  try {
    await api('/api/download-tasks', post({ urls, destinationPath: currentPath }));
    $('#downloadUrls').value = '';
    await loadDownloadTasks(); toast(`已添加 ${urls.length} 个下载任务`);
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
};
$('#search').oninput = render;
$('#mkdir').onclick = async () => {
  const name = prompt('文件夹名称');
  if (!name) return;
  const parentPath = currentPath;
  try {
    await api('/api/mkdir', post({ path: parentPath, name }));
    navigate(join(parentPath, name));
    toast('操作成功');
  } catch (error) { toast(error.message); }
};
$('#upload').onchange = event => uploadFiles(event.target.files);
const zone = $('#dropzone');
zone.ondragover = event => { event.preventDefault(); zone.classList.add('drag'); };
zone.ondragleave = () => zone.classList.remove('drag');
zone.ondrop = event => { event.preventDefault(); zone.classList.remove('drag'); uploadFiles(event.dataTransfer.files); };
window.onpopstate = () => { currentPath = decodeURIComponent(location.pathname); load(); };

async function uploadFiles(files) {
  for (const file of files) {
    try {
      toast(`正在上传 ${file.name}`);
      const form = new FormData(); form.append('path', currentPath); form.append('file', file);
      startLoading();
      try {
        const response = await fetch('/api/upload', { method: 'POST', body: form });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '上传失败');
      } finally { stopLoading(); }
    } catch (error) { toast(error.message); return; }
  }
  toast('上传完成'); load(); $('#upload').value = '';
}

async function initialize() {
  const data = await api('/api/status', { loading: false });
  $('#title').textContent = data.title;
  $('#loginTitle').textContent = data.title;
  document.title = data.title;
  await load();
}

api('/api/auth', { loading: false }).then(data => {
  if (data.authenticated) { showApp(); return initialize(); }
  else showLogin();
}).catch(error => { toast(error.message); });

async function loadDownloadTasks() {
  try {
    const tasks = await api('/api/download-tasks', { loading: false });
    $('#downloadEmpty').hidden = tasks.length > 0;
    $('#downloadTasks').innerHTML = tasks.map(task => {
      const uploading = task.status === 'uploading' || task.status === 'upload_waiting';
      const progress = uploading ? task.uploadProgress : task.progress;
      const states = { waiting:'等待下载', downloading:'下载中', retrying:'重连中', upload_waiting:'等待上传', uploading:'上传中', completed:'已完成', error:'失败' };
      const stateLabel = states[task.status] || task.status;
      const message = task.message && task.message !== stateLabel ? ` · ${esc(task.message)}` : '';
      const completedSize = Number(task.completedSize || 0);
      const totalSize = Number(task.totalSize || 0);
      const sizeLabel = totalSize ? `${size(completedSize)} / ${size(totalSize)}` : size(completedSize);
      return `<div class="task"><div class="task-head"><div class="task-name" title="${esc(task.fileName)}">${esc(task.fileName)}</div><div class="task-actions">${task.status === 'error' ? `<button data-task-retry="${task.id}">重试</button>` : ''}${task.status !== 'completed' ? `<button data-task-delete="${task.id}">取消</button>` : `<button data-task-delete="${task.id}">清除</button>`}</div></div><div class="task-meta ${task.status === 'error' ? 'task-error' : ''}"><span>${stateLabel}${message}</span><span>${task.status === 'downloading' ? `${size(task.speed)}/s · ` : ''}${sizeLabel}</span></div>${['downloading','waiting','retrying','uploading','upload_waiting'].includes(task.status) ? `<div class="progress-track"><div class="progress-value ${uploading ? 'upload' : ''}" style="width:${Math.max(0, Math.min(100, progress || 0))}%"></div></div>` : ''}</div>`;
    }).join('');
    document.querySelectorAll('[data-task-delete]').forEach(button => button.onclick = async () => {
      try { await api(`/api/download-tasks/${button.dataset.taskDelete}`, { method: 'DELETE', loading: false }); await loadDownloadTasks(); }
      catch (error) { toast(error.message); }
    });
    document.querySelectorAll('[data-task-retry]').forEach(button => button.onclick = async () => {
      try { await api(`/api/download-tasks/${button.dataset.taskRetry}/retry`, { method: 'POST', loading: false }); await loadDownloadTasks(); }
      catch (error) { toast(error.message); }
    });
  } catch (error) { toast(error.message); clearInterval(downloadTimer); }
}
