const CLOSE_ICON =
  '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 2l6 6M8 2l-6 6" /></svg>';

const CARET_ICON =
  '<svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3.5 2.2 6.8 5 3.5 7.8" /></svg>';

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

function activeDocument() {
  return documents.find((doc) => doc.id === activeId) || null;
}

/* ---------- Markdown 渲染 ---------- */

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

function resolveAssetUrl(src, doc) {
  if (/^(https?:|data:|yejian-asset:)/i.test(src) || src.startsWith('//') || src.startsWith('#')) {
    return src;
  }
  return `yejian-asset://local/?${new URLSearchParams({ base: dirnameOf(doc.path), src }).toString()}`;
}

function baseNameOf(filePath) {
  const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return index >= 0 ? filePath.slice(index + 1) : filePath;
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
    return `![${alt}](yejian-asset://local/?${new URLSearchParams({ base: dirnameOf(doc.path), ...params }).toString()})`;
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
    ALLOWED_URI_REGEXP: /^(?:(?:yejian-asset|file|(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  });
  const template = document.createElement('template');
  template.innerHTML = safeHtml;
  for (const img of template.content.querySelectorAll('img')) {
    const src = img.getAttribute('src');
    if (src) {
      if (src.startsWith('yejian-asset://')) {
        try {
          const width = new URL(src).searchParams.get('w');
          if (width) img.setAttribute('width', width);
        } catch {
          // ignore malformed asset url
        }
      } else {
        img.setAttribute('src', resolveAssetUrl(src, doc));
      }
    }
    img.setAttribute('loading', 'lazy');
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
    baseUrl: doc.baseUrl,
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

/* ---------- 最近打开 ---------- */

const RECENTS_LIMIT = 8;

let recentFiles = [];

function saveRecents() {
  window.api.saveRecents(recentFiles);
}

async function initRecents() {
  const stored = await window.api.loadRecents();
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
  const segments = dirnameOf(filePath).split('/').filter(Boolean);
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
  const doc = await window.api.readFile(filePath);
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
  const opened = await window.api.openFiles();
  if (opened && opened.length) addDocuments(opened);
}

async function openPaths(paths) {
  if (!paths.length) return;
  const opened = await Promise.all(paths.map((filePath) => window.api.readFile(filePath)));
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
  if (changed) window.api.reportSidebarVisibility(visible);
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
  const folder = await window.api.openFolder();
  if (folder) applyFolder(folder);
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
  const folder = await window.api.readFolder(sidebar.folder.path);
  if (!folder) {
    showToast('无法读取文件夹');
    return;
  }
  sidebar.folder = folder;
  if (sidebar.query.trim()) runSearch();
  else renderSidebarBody();
}

function dirnameOf(filePath) {
  const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return index > 0 ? filePath.slice(0, index) : filePath;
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
    const folder = await window.api.readFolder(dirnameOf(doc.path));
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
    ? await window.api.searchFolder(sidebar.folder.path, query)
    : searchOpenDocuments(query);

  if (token !== searchToken) return;
  sidebar.results = results || [];
  sidebar.searching = false;
  renderSidebarBody();
}

function markMatches(root, query) {
  if (!query) return [];  const lowerQuery = query.toLowerCase();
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

async function exportPdf() {
  const doc = activeDocument();
  if (!doc) {
    showToast('请先打开一个文档');
    return;
  }
  const result = await window.api.exportPdf({
    html: doc.html,
    name: doc.name,
    sourcePath: doc.path,
  });
  if (result?.ok) showToast(`已导出 PDF：${result.path}`);
  else if (result?.error) showToast(`导出失败：${result.error}`);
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

async function onTabContextMenu(event) {
  const tab = event.target.closest('.tab');
  if (!tab) return;
  event.preventDefault();
  const id = Number(tab.dataset.id);
  const doc = documents.find((entry) => entry.id === id);
  if (!doc) return;

  const action = await window.api.showTabMenu({ canCloseOthers: documents.length > 1, path: doc.path });
  if (action === 'copied-path') showToast('已复制文件路径');
  else if (action === 'close') closeDocument(id);
  else if (action === 'others') closeOtherTabs(id);
  else if (action === 'all') closeAllTabs();
}

function onViewerContextMenu(event) {
  const selection = window.getSelection();
  const hasSelection = Boolean(selection && String(selection).trim());
  event.preventDefault();
  window.api.showEditMenu({ hasSelection, isEditable: false });
}

function onContentClick(event) {
  const link = event.target.closest('a');
  if (!link) return;
  const href = link.getAttribute('href');
  if (!href || href.startsWith('#')) return;
  event.preventDefault();
  if (/^(https?:\/\/|mailto:)/i.test(href)) window.api.openExternal(href);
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

function setupDragAndDrop() {
  let depth = 0;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');

  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth += 1;
    els.dropOverlay.classList.add('is-visible');
  });

  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) els.dropOverlay.classList.remove('is-visible');
  });

  window.addEventListener('drop', async (event) => {
    event.preventDefault();
    depth = 0;
    els.dropOverlay.classList.remove('is-visible');
    const paths = Array.from(event.dataTransfer?.files || [])
      .map((file) => window.api.pathForFile(file))
      .filter(Boolean);
    await openPaths(paths);
  });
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

  window.api.onCycleTabs(cycleTabs);
  window.api.onOpenRequest(openViaDialog);
  window.api.onOpenPaths(openPaths);
  window.api.onOpenFolderRequest(openFolderViaDialog);
  window.api.onExportPdfRequest(exportPdf);
  window.api.onToggleSidebar(toggleSidebar);
  window.api.onFocusSearch(focusSearch);
  window.api.onFolderLoad(async (dir) => {
    const folder = await window.api.readFolder(dir);
    if (folder) applyFolder(folder);
  });

  sidebar.visible = true;
  els.sidebar.hidden = false;
  els.sidebarReveal.hidden = true;
  setSidebarPane('files');
  renderSidebarBody();
  renderOutline();
  renderRecents();
  initRecents();
  setupDragAndDrop();
}

init();
