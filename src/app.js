/* 页见 Tauri 版：与 Electron 版功能对齐（标签、侧栏、大纲、全文搜索、最近打开、右键菜单、PDF 导出） */

const CLOSE_ICON =
  '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 2l6 6M8 2l-6 6" /></svg>';

const CARET_ICON =
  '<svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3.5 2.2 6.8 5 3.5 7.8" /></svg>';

const TAURI = window.__TAURI__;
const invoke = TAURI?.core?.invoke;
const listen = TAURI?.event?.listen;

function trace(message) {
  try {
    invoke?.('trace', { message });
  } catch {
    // 忽略诊断通道失败
  }
}

// Tauri v2 的事件监听受能力（capabilities）权限约束，注册失败时必须留下可观测日志
function safeListen(event, handler) {
  if (!listen) return;
  try {
    const pending = listen(event, handler);
    if (pending && typeof pending.catch === 'function') {
      pending.catch((error) => trace(`listen ${event} failed ${error}`));
    }
  } catch (error) {
    trace(`listen ${event} threw ${error}`);
  }
}

window.addEventListener('error', (event) => trace(`js-error ${event.message} @${event.filename}:${event.lineno}`));

const els = {
  tabstrip: document.getElementById('tabstrip'),
  viewer: document.getElementById('viewer'),
  content: document.getElementById('content'),
  empty: document.getElementById('empty'),
  openButton: document.getElementById('openButton'),
  emptyOpenButton: document.getElementById('emptyOpenButton'),
  recentSection: document.getElementById('recentSection'),
  recentList: document.getElementById('recentList'),
  hint: document.getElementById('shortcutHint'),
  dropOverlay: document.getElementById('dropOverlay'),
  toast: document.getElementById('toast'),
  sidebar: document.getElementById('sidebar'),
  sidebarReveal: document.getElementById('sidebarReveal'),
  sidebarBody: document.getElementById('sidebarBody'),
  filesPane: document.getElementById('filesPane'),
  outlinePane: document.getElementById('outlinePane'),
  outlineBody: document.getElementById('outlineBody'),
  outlineCount: document.getElementById('outlineCount'),
  paneFilesTab: document.getElementById('paneFilesTab'),
  paneOutlineTab: document.getElementById('paneOutlineTab'),
  lockSidebarButton: document.getElementById('lockSidebarButton'),
  collapseSidebarButton: document.getElementById('collapseSidebarButton'),
  searchInput: document.getElementById('searchInput'),
  searchNav: document.getElementById('searchNav'),
  prevHitButton: document.getElementById('prevHitButton'),
  nextHitButton: document.getElementById('nextHitButton'),
  hitPosition: document.getElementById('hitPosition'),
  treeTitle: document.getElementById('treeTitle'),
  resultCount: document.getElementById('resultCount'),
  openFolderButton: document.getElementById('openFolderButton'),
  refreshFolderButton: document.getElementById('refreshFolderButton'),
};

const documents = [];
let activeId = null;
let nextId = 0;

const sidebar = {
  visible: true,
  locked: false,
  pane: 'files',
  folder: null,
  expanded: new Set(),
  query: '',
  results: [],
  hitKey: '',
  searching: false,
  currentOutlineRow: null,
};

let searchToken = 0;
let searchTimer = null;
let toastTimer = null;
let locateToken = 0;
let pendingJump = null;
let pendingTabId = null;

/* ---------- 后端接口 ---------- */

const api = {
  openFiles: () => invoke('pick_documents'),
  readFile: (filePath) => invoke('read_document', { path: filePath }),
  openFolder: () => invoke('pick_folder'),
  readFolder: (dir) => invoke('read_folder', { dir }),
  searchFolder: (dir, query) => invoke('search_folder', { dir, query }),
  openExternal: (url) => invoke('open_external', { url }),
  reportSidebarVisibility: (visible) => invoke('set_sidebar_checked', { visible }),
  showTabMenu: (options) => invoke('show_tab_menu', { path: options.path || '', canCloseOthers: options.canCloseOthers }),
  showEditMenu: (options) => invoke('show_edit_menu', { hasSelection: options.hasSelection }),
  copyText: (text) => invoke('copy_text', { text }),
  loadRecents: () => invoke('recent_load'),
  saveRecents: (paths) => invoke('recent_save', { paths }),
};

function activeDocument() {
  return documents.find((doc) => doc.id === activeId) || null;
}

/* ---------- Markdown 渲染 ---------- */

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

function dirNameOf(filePath) {
  const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return index > 0 ? filePath.slice(0, index) : filePath;
}

function baseNameOf(filePath) {
  const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return index >= 0 ? filePath.slice(index + 1) : filePath;
}

function assetUrl(base, params) {
  const search = new URLSearchParams({ base, ...params });
  return `yjasset://localhost/img?${search.toString()}`;
}

function resolveAssetUrl(src, doc) {
  if (/^(https?:|data:|yjasset:)/i.test(src) || src.startsWith('//') || src.startsWith('#')) {
    return src;
  }
  return assetUrl(dirNameOf(doc.path), { src });
}

// Obsidian 图片嵌入 ![[图片.png|300]] → 标准 Markdown 图片
function expandWikiEmbeds(content, doc) {
  return content.replace(/!\[\[([^\n]+?)\]\]/g, (match, inner) => {
    const [rawTarget, ...options] = inner.split('|');
    const target = rawTarget.trim();
    if (!IMAGE_FILE.test(target)) return match;
    const width = (/^(\d+)/.exec((options[0] || '').trim()) || [])[1];
    const alt = baseNameOf(target).replace(/[[\]]/g, '');
    const params = { wiki: target };
    if (width) params.w = width;
    return `![${alt}](${assetUrl(dirNameOf(doc.path), params)})`;
  });
}

// 兼容未用 <> 包裹、但路径含空格的图片写法
function escapeImageDestinations(content) {
  return content.replace(/!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^)\n]+?))\s*\)/g, (match, alt, wrapped, bare) => {
    if (wrapped || !bare || !/\s/.test(bare)) return match;
    return `![${alt}](<${bare.trim()}>)`;
  });
}

function renderMarkdown(doc) {
  const source = escapeImageDestinations(expandWikiEmbeds(doc.content, doc));
  const rawHtml = marked.parse(source, { gfm: true, breaks: false });
  const safeHtml = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ALLOWED_URI_REGEXP: /^(?:(?:yjasset|file|(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  });
  const template = document.createElement('template');
  template.innerHTML = safeHtml;
  for (const img of template.content.querySelectorAll('img')) {
    const src = img.getAttribute('src');
    if (src) {
      if (src.startsWith('yjasset://')) {
        try {
          const width = new URL(src).searchParams.get('w');
          if (width) img.setAttribute('width', width);
        } catch {
          // 忽略畸形资源地址
        }
      } else {
        img.setAttribute('src', resolveAssetUrl(src, doc));
      }
    }
  }
  for (const block of template.content.querySelectorAll('pre code')) {
    hljs.highlightElement(block);
  }
  return template.innerHTML;
}

/* ---------- 标签页 ---------- */

function createTab(doc) {
  const tab = document.createElement('div');
  tab.className = doc.id === activeId ? 'tab is-active' : 'tab';
  tab.dataset.id = String(doc.id);
  tab.title = doc.path;

  const name = document.createElement('span');
  name.className = 'tab-name';
  name.textContent = doc.name;

  const close = document.createElement('button');
  close.className = 'tab-close';
  close.type = 'button';
  close.dataset.id = String(doc.id);
  close.setAttribute('aria-label', `关闭 ${doc.name}`);
  close.innerHTML = CLOSE_ICON;

  tab.append(name, close);
  return tab;
}

function renderTabs() {
  els.tabstrip.replaceChildren(...documents.map(createTab));
  const activeTab = els.tabstrip.querySelector('.tab.is-active');
  if (activeTab) activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function setActive(id) {
  const target = documents.find((doc) => doc.id === id);
  if (!target || id === activeId) return;

  if (pendingJump && pendingJump.path !== target.path) pendingJump = null;

  const current = activeDocument();
  if (current) current.scrollTop = els.viewer.scrollTop;

  activeId = id;
  els.content.innerHTML = target.html;
  els.empty.hidden = true;
  els.viewer.hidden = false;
  els.viewer.scrollTop = target.scrollTop;
  document.title = `${target.name} — 页见`;
  renderTabs();
  updateActiveTreeRow();
  syncSidebarToDocument(target);
}

function upsertDocument(doc) {
  const existing = documents.find((entry) => entry.path === doc.path);
  if (existing) return existing;

  const entry = {
    id: ++nextId,
    path: doc.path,
    name: doc.name,
    content: doc.content,
    html: renderMarkdown(doc),
    scrollTop: 0,
  };
  documents.push(entry);
  return entry;
}

function addDocuments(list) {
  let firstId = null;
  for (const doc of list) {
    const entry = upsertDocument(doc);
    if (entry && firstId === null) firstId = entry.id;
  }
  if (firstId === null) return;
  rememberRecentPaths(list.map((doc) => doc.path));
  setActive(firstId);
}

function closeDocument(id) {
  const index = documents.findIndex((doc) => doc.id === id);
  if (index === -1) return;

  const isActive = documents[index].id === activeId;
  documents.splice(index, 1);

  if (documents.length === 0) {
    activeId = null;
    els.viewer.hidden = true;
    els.content.replaceChildren();
    els.empty.hidden = false;
    document.title = '页见';
    renderTabs();
    updateActiveTreeRow();
    renderOutline();
    return;
  }

  if (isActive) {
    activeId = null;
    const next = documents[Math.min(index, documents.length - 1)];
    setActive(next.id);
  } else {
    renderTabs();
    updateActiveTreeRow();
  }
}

function cycleTabs(direction) {
  if (documents.length < 2) return;
  const index = documents.findIndex((doc) => doc.id === activeId);
  const target = documents[(index + direction + documents.length) % documents.length];
  setActive(target.id);
}

function closeOtherTabs(id) {
  const keep = documents.find((doc) => doc.id === id);
  if (!keep) return;
  for (const doc of [...documents]) {
    if (doc.id !== id) closeDocument(doc.id);
  }
  if (activeId !== id) setActive(id);
}

function closeAllTabs() {
  for (const doc of [...documents]) closeDocument(doc.id);
}

/* ---------- 最近打开 ---------- */

const RECENTS_LIMIT = 8;

let recentFiles = [];

function saveRecents() {
  api.saveRecents(recentFiles);
}

async function initRecents() {
  const stored = await api.loadRecents();
  recentFiles = Array.isArray(stored) ? stored : [];
  renderRecents();
}

function rememberRecentPaths(paths) {
  for (const filePath of [...paths].reverse()) {
    const index = recentFiles.indexOf(filePath);
    if (index !== -1) recentFiles.splice(index, 1);
    recentFiles.unshift(filePath);
  }
  if (recentFiles.length > RECENTS_LIMIT) recentFiles = recentFiles.slice(0, RECENTS_LIMIT);
  saveRecents();
  renderRecents();
}

function shortDirLabel(filePath) {
  const segments = dirNameOf(filePath).split('/').filter(Boolean);
  if (segments.length <= 2) return segments.join('/');
  return `…/${segments.slice(-2).join('/')}`;
}

function renderRecents() {
  if (!els.recentList) return;
  els.recentList.replaceChildren();
  const items = recentFiles.slice(0, RECENTS_LIMIT);
  els.recentSection.hidden = items.length === 0;

  for (const filePath of items) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'recent-item';
    button.title = filePath;

    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = baseNameOf(filePath);

    const dir = document.createElement('span');
    dir.className = 'recent-dir';
    dir.textContent = shortDirLabel(filePath);

    button.append(name, dir);
    button.addEventListener('click', () => openRecent(filePath));
    li.append(button);
    els.recentList.append(li);
  }
}

async function openRecent(filePath) {
  const doc = await api.readFile(filePath);
  if (!doc) {
    recentFiles = recentFiles.filter((item) => item !== filePath);
    saveRecents();
    renderRecents();
    showToast('文件已不存在，已从最近打开中移除');
    return;
  }
  addDocuments([doc]);
}

/* ---------- 打开文件 ---------- */

async function openViaDialog() {
  trace('openViaDialog start');
  try {
    const opened = await api.openFiles();
    trace(`openViaDialog result ${opened ? opened.length : 'null'}`);
    if (opened && opened.length) addDocuments(opened);
  } catch (error) {
    trace(`openViaDialog error ${error}`);
  }
}

async function openPaths(paths) {
  if (!paths.length) return;
  const opened = await Promise.all(paths.map((filePath) => api.readFile(filePath)));
  const valid = opened.filter(Boolean);
  if (!valid.length) {
    showToast('无法读取所选文件');
    return;
  }
  addDocuments(valid);
}

/* ---------- 侧栏：文件树 ---------- */

function setSidebarVisible(visible) {
  const changed = sidebar.visible !== visible;
  sidebar.visible = visible;
  els.sidebar.hidden = !visible;
  els.sidebarReveal.hidden = visible;
  if (changed) api.reportSidebarVisibility(visible);
}

function showSidebar() {
  setSidebarVisible(true);
}

function toggleSidebar() {
  setSidebarVisible(!sidebar.visible);
}

function setSidebarPane(pane) {
  sidebar.pane = pane;
  els.filesPane.hidden = pane !== 'files';
  els.outlinePane.hidden = pane !== 'outline';
  for (const tab of [els.paneFilesTab, els.paneOutlineTab]) {
    const isActive = tab.dataset.pane === pane;
    tab.classList.toggle('is-active', isActive);
    tab.setAttribute('aria-selected', String(isActive));
  }
  if (pane === 'outline') renderOutline();
}

function toggleSidebarLock() {
  sidebar.locked = !sidebar.locked;
  els.lockSidebarButton.classList.toggle('is-active', sidebar.locked);
  els.lockSidebarButton.setAttribute('aria-pressed', String(sidebar.locked));
  showToast(sidebar.locked ? '侧栏已锁定，不再跟随标签切换目录' : '侧栏已解锁，恢复跟随标签切换目录');
  if (!sidebar.locked) syncSidebarToDocument(activeDocument());
}

async function openFolderViaDialog() {
  try {
    const folder = await api.openFolder();
    if (folder) applyFolder(folder);
  } catch (error) {
    showToast(`打开文件夹失败：${error}`);
  }
}

function applyFolder(folder) {
  locateToken += 1;
  sidebar.folder = folder;
  sidebar.expanded = new Set();
  sidebar.hitKey = '';
  showSidebar();
  setSidebarPane('files');
  if (sidebar.query.trim()) runSearch();
  else renderSidebarBody();
}

async function refreshFolder() {
  if (!sidebar.folder) return;
  const folder = await api.readFolder(sidebar.folder.path);
  if (!folder) {
    showToast('无法读取文件夹');
    return;
  }
  sidebar.folder = folder;
  if (sidebar.query.trim()) runSearch();
  else renderSidebarBody();
}

function isInsideFolder(folderPath, filePath) {
  const prefix = folderPath.endsWith('/') ? folderPath : `${folderPath}/`;
  return filePath.startsWith(prefix);
}

// 展开目录树中通往目标文件的各级目录
function expandToFile(folder, filePath) {
  if (!isInsideFolder(folder.path, filePath)) return false;
  const prefix = folder.path.endsWith('/') ? folder.path : `${folder.path}/`;
  const segments = filePath.slice(prefix.length).split('/');
  segments.pop();
  let nodes = folder.children;
  for (const segment of segments) {
    const node = nodes.find((child) => child.type === 'dir' && child.name === segment);
    if (!node) return false;
    sidebar.expanded.add(node.path);
    nodes = node.children;
  }
  return true;
}

function scrollActiveTreeRow() {
  const row = els.sidebarBody.querySelector('.tree-file.is-active');
  if (row) row.scrollIntoView({ block: 'nearest' });
}

// 侧栏跟随当前活动文档：刷新大纲；未锁定时切换到文件所在目录
async function syncSidebarToDocument(doc) {
  if (!doc) return;
  renderOutline();
  const token = ++locateToken;
  const searching = Boolean(sidebar.query.trim());

  // 搜索进行中保持结果列表稳定，避免跨文件跳转时被目录切换重算掉
  if (!sidebar.locked && !searching && (!sidebar.folder || !isInsideFolder(sidebar.folder.path, doc.path))) {
    const folder = await api.readFolder(dirNameOf(doc.path));
    if (token !== locateToken || !folder) return;
    sidebar.folder = folder;
    sidebar.expanded = new Set();
    showSidebar();
  }

  if (!sidebar.folder || !isInsideFolder(sidebar.folder.path, doc.path)) {
    applyPendingJump();
    return;
  }

  expandToFile(sidebar.folder, doc.path);
  if (sidebar.query.trim()) {
    runSearch();
  } else {
    renderSidebarBody();
    scrollActiveTreeRow();
  }
  applyPendingJump();
}

function sidebarMessage(text) {
  const hint = document.createElement('div');
  hint.className = 'sidebar-hint';
  hint.textContent = text;
  return hint;
}

function createTreeRow(node, depth, isDirectory) {
  const row = document.createElement('div');
  row.className = `tree-row ${isDirectory ? 'tree-dir' : 'tree-file'}`;
  row.style.paddingLeft = `${8 + depth * 14}px`;
  row.title = node.path;

  if (isDirectory) {
    const caret = document.createElement('span');
    caret.className = sidebar.expanded.has(node.path) ? 'tree-caret is-open' : 'tree-caret';
    caret.innerHTML = CARET_ICON;
    row.append(caret);
  }

  const name = document.createElement('span');
  name.className = 'tree-name';
  name.textContent = node.name;
  row.append(name);

  if (!isDirectory) {
    row.dataset.path = node.path;
    row.classList.toggle('is-active', activeDocument()?.path === node.path);
    row.addEventListener('click', () => openPaths([node.path]));
  }
  return row;
}

function appendTreeNodes(nodes, depth) {
  for (const node of nodes) {
    if (node.type === 'dir') {
      const row = createTreeRow(node, depth, true);
      row.addEventListener('click', () => {
        if (sidebar.expanded.has(node.path)) sidebar.expanded.delete(node.path);
        else sidebar.expanded.add(node.path);
        renderSidebarBody();
      });
      els.sidebarBody.append(row);
      if (sidebar.expanded.has(node.path)) appendTreeNodes(node.children, depth + 1);
    } else {
      els.sidebarBody.append(createTreeRow(node, depth, false));
    }
  }
}

function updateActiveTreeRow() {
  const active = activeDocument();
  for (const row of els.sidebarBody.querySelectorAll('.tree-file')) {
    row.classList.toggle('is-active', active?.path === row.dataset.path);
  }
}

/* ---------- 侧栏：章节目录 ---------- */

function markCurrentOutlineRow(row) {
  if (sidebar.currentOutlineRow) sidebar.currentOutlineRow.classList.remove('is-current');
  sidebar.currentOutlineRow = row;
  row.classList.add('is-current');
}

function renderOutline() {
  const doc = activeDocument();
  const headings = doc ? Array.from(els.content.querySelectorAll('h1, h2, h3, h4, h5, h6')) : [];
  const scrollTop = els.outlineBody.scrollTop;
  els.outlineBody.replaceChildren();
  sidebar.currentOutlineRow = null;
  els.outlineCount.textContent = headings.length ? String(headings.length) : '';

  if (!doc) {
    els.outlineBody.append(sidebarMessage('打开文档后查看章节大纲'));
    return;
  }
  if (!headings.length) {
    els.outlineBody.append(sidebarMessage('当前文档没有标题'));
    return;
  }

  headings.forEach((heading, index) => {
    if (!heading.id) heading.id = `section-${index + 1}`;
    const level = Number(heading.tagName.slice(1));
    const row = document.createElement('div');
    row.className = 'tree-row outline-row';
    row.style.paddingLeft = `${8 + (level - 1) * 12}px`;

    const text = document.createElement('span');
    text.className = 'tree-name';
    text.textContent = heading.textContent.trim() || '(无标题)';
    row.title = text.textContent;
    row.append(text);

    row.addEventListener('click', () => {
      heading.scrollIntoView({ block: 'start', behavior: 'smooth' });
      markCurrentOutlineRow(row);
    });
    els.outlineBody.append(row);
  });

  els.outlineBody.scrollTop = scrollTop;
}

/* ---------- 侧栏：全文搜索 ---------- */

function makeSnippet(line, index, length) {
  const start = Math.max(0, index - 36);
  const end = Math.min(line.length, index + length + 56);
  const text = line.slice(start, end).trim();
  return `${start > 0 ? '…' : ''}${text}${end < line.length ? '…' : ''}`;
}

function searchOpenDocuments(query) {
  const needle = query.toLowerCase();
  const results = [];
  for (const doc of documents) {
    if (results.length >= 300) break;
    const lines = doc.content.split(/\r?\n/);
    for (let i = 0; i < lines.length && results.length < 300; i += 1) {
      const index = lines[i].toLowerCase().indexOf(needle);
      if (index === -1) continue;
      results.push({
        path: doc.path,
        name: doc.name,
        line: i + 1,
        column: index,
        text: makeSnippet(lines[i], index, query.length),
      });
    }
  }
  return results;
}

function highlightSnippet(text, query) {
  const fragment = document.createDocumentFragment();
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let cursor = 0;
  let index = lowerText.indexOf(lowerQuery);
  while (index !== -1) {
    if (index > cursor) fragment.append(text.slice(cursor, index));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(index, index + query.length);
    fragment.append(mark);
    cursor = index + query.length;
    index = lowerText.indexOf(lowerQuery, cursor);
  }
  if (cursor < text.length) fragment.append(text.slice(cursor));
  return fragment;
}

function hitKeyOf(result) {
  return `${result.path}\u0000${result.line}\u0000${result.column}`;
}

function updateHitNav() {
  const hasQuery = Boolean(sidebar.query.trim());
  const total = sidebar.results.length;
  const index = sidebar.results.findIndex((result) => hitKeyOf(result) === sidebar.hitKey);
  els.searchNav.hidden = !hasQuery;
  els.prevHitButton.disabled = total === 0;
  els.nextHitButton.disabled = total === 0;
  els.hitPosition.textContent = total ? `${index >= 0 ? index + 1 : '–'} / ${total}` : '';
}

function highlightCurrentResultRow() {
  const rows = els.sidebarBody.querySelectorAll('.result');
  let current = null;
  rows.forEach((row) => {
    const match = Boolean(sidebar.hitKey) && row.dataset.key === sidebar.hitKey;
    row.classList.toggle('is-current', match);
    if (match) current = row;
  });
  if (current) current.scrollIntoView({ block: 'nearest' });
}

function selectHit(result) {
  sidebar.hitKey = hitKeyOf(result);
  updateHitNav();
  highlightCurrentResultRow();
  openSearchResult(result);
}

// 跨文件连续切换命中，首尾循环
function stepHit(delta) {
  const results = sidebar.results;
  if (!results.length) return;
  let index = results.findIndex((result) => hitKeyOf(result) === sidebar.hitKey);
  if (index === -1) index = delta > 0 ? 0 : results.length - 1;
  else index = (index + delta + results.length) % results.length;
  selectHit(results[index]);
}

function createResultRow(result) {
  const row = document.createElement('div');
  row.className = 'result';
  row.dataset.key = hitKeyOf(result);
  row.title = `${result.path}:${result.line}`;

  const file = document.createElement('div');
  file.className = 'result-file';
  const name = document.createElement('span');
  name.className = 'result-file-name';
  name.textContent = result.name;
  const line = document.createElement('span');
  line.className = 'result-line';
  line.textContent = `第 ${result.line} 行`;
  file.append(name, line);

  const text = document.createElement('div');
  text.className = 'result-text';
  text.append(highlightSnippet(result.text, sidebar.query.trim()));

  row.append(file, text);
  row.addEventListener('click', () => selectHit(result));
  return row;
}

async function runSearch() {
  const query = sidebar.query.trim();
  if (!query) return;
  const token = ++searchToken;
  sidebar.searching = true;
  renderSidebarBody();

  const results = sidebar.folder
    ? await api.searchFolder(sidebar.folder.path, query)
    : searchOpenDocuments(query);

  if (token !== searchToken) return;
  sidebar.results = results || [];
  sidebar.searching = false;
  renderSidebarBody();
}

function markMatches(root, query) {
  if (!query) return [];
  const lowerQuery = query.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest('mark') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const targets = [];
  while (walker.nextNode()) {
    const text = walker.currentNode.nodeValue;
    if (text && text.toLowerCase().includes(lowerQuery)) targets.push(walker.currentNode);
  }

  const marks = [];
  for (const node of targets) {
    const text = node.nodeValue;
    const lowerText = text.toLowerCase();
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    let index = lowerText.indexOf(lowerQuery);
    while (index !== -1) {
      if (index > cursor) fragment.append(text.slice(cursor, index));
      const mark = document.createElement('mark');
      mark.className = 'search-hit';
      mark.textContent = text.slice(index, index + query.length);
      fragment.append(mark);
      marks.push(mark);
      cursor = index + query.length;
      index = lowerText.indexOf(lowerQuery, cursor);
    }
    if (cursor < text.length) fragment.append(text.slice(cursor));
    node.replaceWith(fragment);
  }
  return marks;
}

function clearSearchMarks(root) {
  const marks = root.querySelectorAll('mark.search-hit');
  if (!marks.length) return;
  for (const mark of marks) mark.replaceWith(document.createTextNode(mark.textContent));
  root.normalize();
}

function countInText(text, needle) {
  const lower = text.toLowerCase();
  let count = 0;
  let index = lower.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = lower.indexOf(needle, index + needle.length);
  }
  return count;
}

// 命中在原文中的出现序号：用于把点击的结果对应到正文里的第几处高亮
function hitOccurrenceIndex(content, query, line, column) {
  const needle = query.toLowerCase();
  const lines = content.split(/\r?\n/);
  const targetLine = Math.max(0, (line || 1) - 1);
  let count = 0;
  for (let i = 0; i < targetLine && i < lines.length; i += 1) {
    count += countInText(lines[i], needle);
  }
  const current = lines[targetLine] || '';
  const end = typeof column === 'number' ? column : current.length;
  return count + countInText(current.slice(0, end), needle);
}

// 滚动到指定命中并高亮；返回是否成功定位
function jumpToHit(query, line, column) {
  if (!query) return false;
  clearSearchMarks(els.content);
  const marks = markMatches(els.content, query);
  if (!marks.length) return false;

  const doc = activeDocument();
  const index = doc ? hitOccurrenceIndex(doc.content, query, line, column) : 0;
  const target = marks[Math.min(index, marks.length - 1)];
  target.classList.add('is-current');
  const scroll = () => target.scrollIntoView({ block: 'center' });
  scroll();
  // 图片等异步加载引起回流时再校正一次，避免跳转位置被顶掉
  requestAnimationFrame(() => requestAnimationFrame(scroll));
  return true;
}

function applyPendingJump() {
  if (!pendingJump) return;
  const doc = activeDocument();
  if (!doc || doc.path !== pendingJump.path) return;
  const located = jumpToHit(pendingJump.query, pendingJump.line, pendingJump.column);
  pendingJump = null;
  if (!located) showToast('已打开文件，但未能在正文中定位该命中');
}

async function openSearchResult(result) {
  const query = sidebar.query.trim();
  await openPaths([result.path]);
  const doc = activeDocument();
  if (!query || !doc || doc.path !== result.path) return;
  pendingJump = { path: result.path, query, line: result.line, column: result.column };
  applyPendingJump();
}

function renderSidebarBody() {
  const query = sidebar.query.trim();
  els.treeTitle.textContent = query ? '搜索结果' : sidebar.folder ? sidebar.folder.name : '文件';
  els.resultCount.textContent = query && !sidebar.searching ? String(sidebar.results.length) : '';
  els.refreshFolderButton.hidden = !sidebar.folder;

  const scrollTop = els.sidebarBody.scrollTop;
  els.sidebarBody.replaceChildren();

  if (query) {
    if (sidebar.searching) {
      els.sidebarBody.append(sidebarMessage('搜索中…'));
    } else if (!sidebar.results.length) {
      const reason = sidebar.folder || documents.length ? '没有找到匹配内容' : '请先打开文件夹或文档';
      els.sidebarBody.append(sidebarMessage(reason));
    } else {
      els.sidebarBody.append(...sidebar.results.map(createResultRow));
    }
  } else if (!sidebar.folder) {
    els.sidebarBody.append(sidebarMessage('打开文件夹，浏览其中的 Markdown 文件'));
  } else if (!sidebar.folder.children.length) {
    els.sidebarBody.append(sidebarMessage('该文件夹中没有 Markdown 文件'));
  } else {
    appendTreeNodes(sidebar.folder.children, 0);
  }

  els.sidebarBody.scrollTop = scrollTop;
  updateHitNav();
  highlightCurrentResultRow();
}

/* ---------- 导出 PDF ---------- */

function waitForImages(root) {
  const images = Array.from(root.querySelectorAll('img'));
  return Promise.all(
    images.map((img) =>
      img.complete
        ? Promise.resolve()
        : new Promise((resolve) => {
            const done = () => resolve();
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
            setTimeout(done, 4000);
          }),
    ),
  );
}

/* 分页质量分析：找出被页边界切开的块级元素（createPDF 切片不遵循 break-inside） */
function analyzeBreaks(pageHeight, contentTop) {
  const nodes = Array.from(els.content.querySelectorAll('pre, img, table, blockquote, h1, h2, h3, h4, h5, h6'));
  const boundaries = [];
  for (let y = pageHeight; y < els.content.scrollHeight; y += pageHeight) boundaries.push(y);

  const cut = [];
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    const top = rect.top + window.scrollY - contentTop;
    const bottom = rect.bottom + window.scrollY - contentTop;
    if (bottom - top < 4) continue;
    const hit = boundaries.find((y) => y > top + 1 && y < bottom - 1);
    if (hit !== undefined) {
      cut.push({
        tag: node.tagName.toLowerCase(),
        top: Math.round(top),
        bottom: Math.round(bottom),
        boundary: Math.round(hit),
        text: (node.textContent || '').trim().slice(0, 24),
      });
    }
  }
  return { pageHeight: Math.round(pageHeight), elements: nodes.length, cutCount: cut.length, samples: cut.slice(0, 6) };
}

function contentTop() {
  return els.content.getBoundingClientRect().top + window.scrollY;
}

/* 预分页：把会被页边界切开的块推到下一页，弥补 createPDF 不遵循 break-inside */
function paginate(pageHeight) {
  for (let pass = 0; pass < 60; pass += 1) {
    let changed = false;
    for (const node of els.content.querySelectorAll('pre, img, table, blockquote')) {
      const rect = node.getBoundingClientRect();
      const top = rect.top + window.scrollY - contentTop();
      const bottom = rect.bottom + window.scrollY - contentTop();
      if (bottom - top < 4) continue;
      // 比一整页还高的内容无论如何都要跨页（Chromium 同样按行切开），跳过
      if (bottom - top > pageHeight - 2) continue;
      const previous = node.previousElementSibling;
      if (previous && previous.classList.contains('pdf-break-spacer')) continue;
      const boundary = Math.ceil(top / pageHeight) * pageHeight;
      if (boundary > top + 1 && boundary < bottom - 1) {
        const spacer = document.createElement('div');
        spacer.className = 'pdf-break-spacer';
        spacer.style.height = `${Math.ceil(boundary - top + 2)}px`;
        node.parentNode.insertBefore(spacer, node);
        changed = true;
      }
    }
    if (!changed) break;
  }
}

async function exportPdfTo(target) {
  // A4 可打印区域：595.28 - 43.2*2 = 508.88 CSS px
  const cssWidth = 595.28 - 86.4;
  const savedScroll = els.viewer.scrollTop;
  document.body.classList.add('printing');
  document.body.style.width = `${cssWidth}px`;
  window.scrollTo(0, 0);
  els.viewer.scrollTop = 0;
  await new Promise((resolve) => setTimeout(resolve, 200));
  await waitForImages(els.content);
  const pageHeight = 841.89 - 79.2;
  const top = contentTop();
  const before = analyzeBreaks(pageHeight, top);
  paginate(pageHeight);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const after = analyzeBreaks(pageHeight, top);
  const cssHeight = Math.max(document.body.scrollHeight, els.content.scrollHeight);
  const breakAnalysis = {
    pageHeight: Math.round(pageHeight),
    elements: after.elements,
    cutBefore: before.cutCount,
    cutAfter: after.cutCount,
    samples: before.samples,
  };

  await invoke('export_pdf_sliced', { path: target, cssWidth, cssHeight });
  const deadline = performance.now() + 120000;
  let result = { ok: false, error: '导出超时' };
  while (performance.now() < deadline) {
    const status = await invoke('export_pdf_status');
    if (status.done) {
      result = status.result;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  document.body.style.width = '';
  document.body.classList.remove('printing');
  for (const spacer of els.content.querySelectorAll('.pdf-break-spacer')) spacer.remove();
  els.viewer.scrollTop = savedScroll;
  result.breakAnalysis = breakAnalysis;
  return result;
}

async function exportPdf() {
  const doc = activeDocument();
  if (!doc) {
    showToast('请先打开一个文档');
    return;
  }
  let target = null;
  try {
    target = await invoke('pick_pdf_path', { name: doc.name, sourcePath: doc.path });
  } catch (error) {
    showToast(`导出失败：${error}`);
    return;
  }
  if (!target) return;

  showToast('正在导出 PDF…');
  try {
    const result = await exportPdfTo(target);
    if (result?.ok) showToast(`已导出 PDF：${result.path}（${result.pages} 页）`);
    else showToast(`导出失败：${result?.error || '未知错误'}`);
  } catch (error) {
    showToast(`导出失败：${error}`);
  }
}

/* ---------- 交互 ---------- */

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('is-visible'), 2600);
}

function onTabClick(event) {
  const closeButton = event.target.closest('.tab-close');
  if (closeButton) {
    event.stopPropagation();
    closeDocument(Number(closeButton.dataset.id));
    return;
  }
  const tab = event.target.closest('.tab');
  if (tab) setActive(Number(tab.dataset.id));
}

function onTabAuxClick(event) {
  if (event.button !== 1) return;
  const tab = event.target.closest('.tab');
  if (tab) {
    event.preventDefault();
    closeDocument(Number(tab.dataset.id));
  }
}

function onTabContextMenu(event) {
  const tab = event.target.closest('.tab');
  if (!tab) return;
  event.preventDefault();
  const id = Number(tab.dataset.id);
  const doc = documents.find((entry) => entry.id === id);
  if (!doc) return;

  pendingTabId = id;
  api.showTabMenu({ canCloseOthers: documents.length > 1, path: doc.path });
}

function applyTabMenuCommand(command) {
  const id = pendingTabId;
  pendingTabId = null;
  if (command === 'copied-path') showToast('已复制文件路径');
  else if (command === 'close' && id !== null) closeDocument(id);
  else if (command === 'others' && id !== null) closeOtherTabs(id);
  else if (command === 'all') closeAllTabs();
}

function onViewerContextMenu(event) {
  const selection = window.getSelection();
  const hasSelection = Boolean(selection && String(selection).trim());
  event.preventDefault();
  api.showEditMenu({ hasSelection });
}

function applyEditMenuCommand(command) {
  if (command === 'copy') {
    const text = String(window.getSelection() || '');
    if (text) api.copyText(text);
  } else if (command === 'selectAll') {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(els.content);
    selection.removeAllRanges();
    selection.addRange(range);
  }
}

function onContentClick(event) {
  const link = event.target.closest('a');
  if (!link) return;
  const href = link.getAttribute('href');
  if (!href || href.startsWith('#')) return;
  event.preventDefault();
  if (/^(https?:\/\/|mailto:)/i.test(href)) api.openExternal(href);
}

function onSearchInput() {
  const value = els.searchInput.value.trim();
  sidebar.query = value;
  sidebar.hitKey = '';
  clearTimeout(searchTimer);
  if (!value) {
    sidebar.results = [];
    sidebar.searching = false;
    renderSidebarBody();
    return;
  }
  sidebar.results = [];
  sidebar.searching = true;
  renderSidebarBody();
  searchTimer = setTimeout(runSearch, 220);
}

function focusSearch() {
  showSidebar();
  setSidebarPane('files');
  els.searchInput.focus();
  els.searchInput.select();
}

/* 窗口内其余区域的右键交给系统默认行为会弹出 WKWebView 自带菜单，
   这里仅在输入框/可编辑区域保留原生菜单，其余屏蔽 */
function suppressStrayContextMenu(event) {
  if (event.target.closest('input, textarea, [contenteditable="true"]')) return;
  if (event.target.closest('.tab') || els.viewer.contains(event.target)) return;
  event.preventDefault();
}

function setupDragAndDrop() {
  if (!listen) return;
  safeListen('tauri://drag-enter', () => els.dropOverlay.classList.add('is-visible'));
  safeListen('tauri://drag-over', () => els.dropOverlay.classList.add('is-visible'));
  safeListen('tauri://drag-leave', () => els.dropOverlay.classList.remove('is-visible'));
  safeListen('tauri://drag-drop', (event) => {
    els.dropOverlay.classList.remove('is-visible');
    const paths = (event.payload?.paths || []).filter(Boolean);
    if (paths.length) openPaths(paths);
  });
}

function setupMenuEvents() {
  if (!listen) return;
  safeListen('menu:open', () => {
    trace('menu:open');
    openViaDialog();
  });
  safeListen('menu:open-folder', openFolderViaDialog);
  safeListen('menu:export-pdf', exportPdf);
  safeListen('menu:toggle-sidebar', toggleSidebar);
  safeListen('menu:focus-search', focusSearch);
  safeListen('menu:reload', () => location.reload());
  safeListen('tab-menu:command', (event) => applyTabMenuCommand(event.payload));
  safeListen('edit-menu:command', (event) => applyEditMenuCommand(event.payload));
}

/* Ctrl+Tab：WKWebView 不会吞掉该键位，直接 JS 拦截即可（Electron 需 before-input-event） */
function setupTabKeys() {
  window.addEventListener(
    'keydown',
    (event) => {
      if (!event.ctrlKey || event.key !== 'Tab' || event.altKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      cycleTabs(event.shiftKey ? -1 : 1);
    },
    true,
  );
}

function init() {
  const isMac = navigator.userAgent.includes('Mac');
  els.hint.textContent = `${isMac ? '⌘O' : 'Ctrl+O'} 打开 · ${isMac ? '⌘B' : 'Ctrl+B'} 侧栏 · ${
    isMac ? '⌘⇧F' : 'Ctrl+Shift+F'
  } 搜索`;

  els.openButton.addEventListener('click', openViaDialog);
  els.emptyOpenButton.addEventListener('click', openViaDialog);
  els.sidebarReveal.addEventListener('click', () => setSidebarVisible(true));
  els.collapseSidebarButton.addEventListener('click', () => setSidebarVisible(false));
  els.lockSidebarButton.addEventListener('click', toggleSidebarLock);
  els.paneFilesTab.addEventListener('click', () => setSidebarPane('files'));
  els.paneOutlineTab.addEventListener('click', () => setSidebarPane('outline'));
  els.openFolderButton.addEventListener('click', openFolderViaDialog);
  els.refreshFolderButton.addEventListener('click', refreshFolder);
  els.searchInput.addEventListener('input', onSearchInput);
  els.searchInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    els.searchInput.value = '';
    sidebar.query = '';
    sidebar.hitKey = '';
    sidebar.results = [];
    sidebar.searching = false;
    renderSidebarBody();
  });
  els.prevHitButton.addEventListener('click', () => stepHit(-1));
  els.nextHitButton.addEventListener('click', () => stepHit(1));
  els.tabstrip.addEventListener('click', onTabClick);
  els.tabstrip.addEventListener('auxclick', onTabAuxClick);
  els.tabstrip.addEventListener('contextmenu', onTabContextMenu);
  els.viewer.addEventListener('click', onContentClick);
  els.viewer.addEventListener('contextmenu', onViewerContextMenu);
  window.addEventListener('contextmenu', suppressStrayContextMenu);

  sidebar.visible = true;
  els.sidebar.hidden = false;
  els.sidebarReveal.hidden = true;
  setSidebarPane('files');
  renderSidebarBody();
  renderOutline();
  renderRecents();
  initRecents();
  setupDragAndDrop();
  setupMenuEvents();
  setupTabKeys();
}

/* ---------- 自检（YEJIAN_SELFTEST=1 时自动跑一遍并退出） ---------- */

function countNodes(nodes, kind) {
  let total = 0;
  for (const node of nodes || []) {
    if (node.type === kind) total += 1;
    if (node.children) total += countNodes(node.children, kind);
  }
  return total;
}

async function runSelftest(config) {
  const report = { steps: [] };
  const step = (name, data) => report.steps.push({ name, ...data });

  const folder = await api.readFolder(config.fixtureDir);
  step('folder', {
    path: folder?.path,
    rootChildren: folder?.children?.length || 0,
    dirs: countNodes(folder?.children, 'dir'),
    files: countNodes(folder?.children, 'file'),
  });

  if (folder) {
    applyFolder(folder);
    const firstDir = folder.children.find((node) => node.type === 'dir');
    if (firstDir) sidebar.expanded.add(firstDir.path);
    renderSidebarBody();
    step('treeRender', {
      rows: els.sidebarBody.querySelectorAll('.tree-row').length,
      files: els.sidebarBody.querySelectorAll('.tree-file').length,
      dirs: els.sidebarBody.querySelectorAll('.tree-dir').length,
    });
  }

  const fixtureDoc = await api.readFile(config.fixtureDoc);
  const printDoc = await api.readFile(config.printDoc);
  const docs = [fixtureDoc, printDoc].filter(Boolean);
  step('documents', { count: docs.length, names: docs.map((doc) => doc.name) });
  addDocuments(docs);

  const images = {};
  for (const doc of documents) {
    setActive(doc.id);
    await waitForImages(els.content);
    images[doc.name] = Array.from(els.content.querySelectorAll('img')).map((img) => ({
      width: img.naturalWidth,
      height: img.naturalHeight,
      src: img.getAttribute('src'),
    }));
  }
  step('images', images);

  if (documents[0]) setActive(documents[0].id);

  const headings = els.content.querySelectorAll('h1, h2, h3, h4, h5, h6').length;
  renderOutline();
  step('outline', { headings, rows: els.outlineBody.querySelectorAll('.outline-row').length });

  const results = await api.searchFolder(config.fixtureDir, '图片');
  step('search', { count: results.length, first: results[0] || null });

  if (results.length) {
    sidebar.folder = folder;
    sidebar.query = '图片';
    sidebar.results = results;
    renderSidebarBody();
    await openSearchResult(results[0]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    step('searchJump', {
      opened: activeDocument()?.path === results[0].path,
      resultRows: els.sidebarBody.querySelectorAll('.result').length,
      marks: els.content.querySelectorAll('mark.search-hit').length,
      current: els.content.querySelectorAll('mark.search-hit.is-current').length,
    });
    sidebar.query = '';
    sidebar.results = [];
    sidebar.hitKey = '';
    clearSearchMarks(els.content);
    renderSidebarBody();
  }

  const originalRecents = await api.loadRecents();
  await api.saveRecents([config.fixtureDoc]);
  const storedRecents = await api.loadRecents();
  await api.saveRecents(originalRecents);
  step('recents', { saved: storedRecents, restored: await api.loadRecents() });

  const before = activeId;
  cycleTabs(1);
  const after = activeId;
  cycleTabs(-1);
  step('tabs', { before, after, restored: activeId === before, total: documents.length });

  step('contextMenuBuild', await invoke('selftest_context_menu'));

  const pdfTarget = `${config.pdfDir}/yejian-tauri-selftest.pdf`;
  try {
    const printEntry = documents.find((doc) => doc.path === config.printDoc);
    if (printEntry) setActive(printEntry.id);
    report.pdf = await exportPdfTo(pdfTarget);
  } catch (error) {
    report.pdf = { ok: false, error: String(error) };
  }

  await invoke('selftest_report', { payload: JSON.stringify(report, null, 2) });
}

async function boot() {
  init();
  if (!invoke) {
    showToast('未找到 Tauri 运行时，请通过 tauri dev 启动');
    return;
  }
  trace('boot');
  const config = await invoke('selftest_config');
  if (config.enabled) {
    trace('selftest start');
    try {
      await runSelftest(config);
    } catch (error) {
      trace(`selftest failed ${error}`);
      await invoke('selftest_report', { payload: JSON.stringify({ ok: false, error: String(error) }) });
    }
  }
}

boot();
