const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, protocol, shell } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

// 本地图片经自定义协议按文档位置解析，规避编码、大小写与 Obsidian 附件引用问题
protocol.registerSchemesAsPrivileged([
  { scheme: 'yejian-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

const MARKDOWN_EXTENSIONS = ['md', 'markdown', 'mdown', 'mkd', 'mdx'];
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.cache', '.next']);
const MAX_TREE_NODES = 5000;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_RESULTS = 300;
const MAX_SEARCH_FILE_SIZE = 2 * 1024 * 1024;

let mainWindow = null;
const pendingOpenFiles = [];

// macOS「最近的文件」/ Finder 双击通过 open-file 事件传入，而不是命令行参数
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (mainWindow) {
    mainWindow.webContents.send('files:open', [filePath]);
    mainWindow.show();
    mainWindow.focus();
  } else {
    pendingOpenFiles.push(filePath);
  }
});

function isMarkdownFile(filePath) {
  return MARKDOWN_EXTENSIONS.includes(path.extname(filePath).slice(1).toLowerCase());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 640,
    minHeight: 380,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1c1f' : '#f6f6f7',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // 支持从命令行直接打开文件或文件夹：npm start -- README.md docs
  mainWindow.webContents.once('did-finish-load', () => {
    const { files, folder } = launchTargets(process.argv);
    const opened = [...new Set([...files, ...pendingOpenFiles.splice(0)])];
    if (folder) mainWindow.webContents.send('folder:load', folder);
    if (opened.length) mainWindow.webContents.send('files:open', opened);
  });

  // 外链一律交给系统浏览器，避免窗口被导航到外部页面
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });

  // Chromium 会截获 Ctrl+Tab 用于自身标签页切换，因此在输入事件到达页面前拦截，
  // 转发给渲染进程执行页面（文档标签）切换。
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.key !== 'Tab') return;
    event.preventDefault();
    mainWindow.webContents.send('tabs:cycle', input.shift ? -1 : 1);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function openExternal(url) {
  if (/^(https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url);
}

function launchTargets(argv) {
  const files = [];
  let folder = null;
  const appPath = app.getAppPath();
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-')) continue;
    // 开发模式下 argv 里带着应用目录本身（electron .），需要排除
    if (path.resolve(arg) === appPath) continue;
    let stat;
    try {
      stat = fsSync.statSync(arg);
    } catch {
      continue;
    }
    if (stat.isFile() && isMarkdownFile(arg)) {
      files.push(path.resolve(arg));
    } else if (stat.isDirectory() && !folder) {
      folder = path.resolve(arg);
    }
  }
  return { files, folder };
}

async function readTree(dir, budget) {
  if (budget.value <= 0) return [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const directories = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_DIRECTORIES.has(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  const files = entries
    .filter((entry) => entry.isFile() && isMarkdownFile(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));

  const children = [];
  for (const directory of directories) {
    if (budget.value <= 0) break;
    const childPath = path.join(dir, directory.name);
    const subChildren = await readTree(childPath, budget);
    if (!subChildren.length) continue;
    budget.value -= 1;
    children.push({ type: 'dir', name: directory.name, path: childPath, children: subChildren });
  }
  for (const file of files) {
    if (budget.value <= 0) break;
    budget.value -= 1;
    children.push({ type: 'file', name: file.name, path: path.join(dir, file.name) });
  }
  return children;
}

async function loadFolder(dir) {
  try {
    // 统一成真实路径，避免符号链接导致路径前缀与文件路径不一致
    const realDir = await fs.realpath(dir);
    const children = await readTree(realDir, { value: MAX_TREE_NODES });
    return { path: realDir, name: path.basename(realDir) || realDir, children };
  } catch {
    return null;
  }
}

async function collectMarkdownFiles(dir, files, depth = 0) {
  if (depth > 12 || files.length >= MAX_SEARCH_FILES) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (files.length >= MAX_SEARCH_FILES) return;
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      await collectMarkdownFiles(fullPath, files, depth + 1);
    } else if (entry.isFile() && isMarkdownFile(entry.name)) {
      files.push(fullPath);
    }
  }
}

function makeSnippet(line, index, length) {
  const start = Math.max(0, index - 36);
  const end = Math.min(line.length, index + length + 56);
  const text = line.slice(start, end).trim();
  return `${start > 0 ? '…' : ''}${text}${end < line.length ? '…' : ''}`;
}

async function searchInFolder(dir, query) {
  const needle = query.toLowerCase();
  const files = [];
  try {
    await collectMarkdownFiles(await fs.realpath(dir), files);
  } catch {
    return [];
  }

  const results = [];
  for (const file of files) {
    if (results.length >= MAX_SEARCH_RESULTS) break;
    let content;
    try {
      const stat = await fs.stat(file);
      if (stat.size > MAX_SEARCH_FILE_SIZE) continue;
      content = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length && results.length < MAX_SEARCH_RESULTS; i += 1) {
      const index = lines[i].toLowerCase().indexOf(needle);
      if (index === -1) continue;
      results.push({
        path: file,
        name: path.basename(file),
        line: i + 1,
        column: index,
        text: makeSnippet(lines[i], index, query.length),
      });
    }
  }
  return results;
}

async function readDocument(filePath) {
  const realPath = await fs.realpath(filePath);
  const content = await fs.readFile(realPath, 'utf8');
  return {
    path: realPath,
    name: path.basename(realPath),
    baseUrl: pathToFileURL(path.dirname(realPath)).href + '/',
    content,
  };
}

ipcMain.handle('dialog:open', async () => {
  if (!mainWindow) return [];
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: '打开 Markdown 文件',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Markdown', extensions: MARKDOWN_EXTENSIONS },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (canceled) return [];
  return Promise.all(filePaths.map(readDocument));
});

ipcMain.handle('file:read', async (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return null;
  try {
    return await readDocument(filePath);
  } catch {
    return null;
  }
});

ipcMain.handle('folder:open', async () => {
  if (!mainWindow) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: '打开文件夹',
    properties: ['openDirectory'],
  });
  if (canceled || !filePaths.length) return null;
  return loadFolder(filePaths[0]);
});

ipcMain.handle('folder:read', async (_event, dir) => {
  if (typeof dir !== 'string' || !dir) return null;
  return loadFolder(dir);
});

ipcMain.handle('folder:search', async (_event, payload) => {
  if (!payload || typeof payload.dir !== 'string' || typeof payload.query !== 'string') return [];
  const query = payload.query.trim();
  if (!query) return [];
  return searchInFolder(payload.dir, query);
});

ipcMain.handle('shell:open-external', (_event, url) => {
  if (typeof url === 'string') openExternal(url);
});

ipcMain.on('sidebar:state', (_event, visible) => {
  const item = Menu.getApplicationMenu()?.getMenuItemById('sidebar-visible');
  if (item) item.checked = Boolean(visible);
});

// 标签右键菜单：返回用户选择的关闭命令
ipcMain.handle('tab:menu', (event, options) => new Promise((resolve) => {
  let settled = false;
  const finish = (command) => {
    if (settled) return;
    settled = true;
    resolve(command);
  };
  const filePath = typeof options?.path === 'string' ? options.path : '';
  const menu = Menu.buildFromTemplate([
    {
      label: '复制文件路径',
      enabled: Boolean(filePath),
      click: () => {
        clipboard.writeText(filePath);
        finish('copied-path');
      },
    },
    { type: 'separator' },
    { label: '关闭当前文件', click: () => finish('close') },
    { label: '关闭其他文件', enabled: Boolean(options && options.canCloseOthers), click: () => finish('others') },
    { type: 'separator' },
    { label: '关闭所有文件', click: () => finish('all') },
  ]);
  menu.popup({
    window: BrowserWindow.fromWebContents(event.sender),
    callback: () => finish(null),
  });
}));

// 正文区标准编辑菜单：使用系统 role，尽量贴近原生
ipcMain.handle('edit:menu', (event, options) => new Promise((resolve) => {
  let settled = false;
  const finish = (command) => {
    if (settled) return;
    settled = true;
    resolve(command);
  };
  const hasSelection = Boolean(options && options.hasSelection);
  const isEditable = Boolean(options && options.isEditable);
  const template = [
    {
      label: '剪切',
      accelerator: 'CmdOrCtrl+X',
      enabled: isEditable && hasSelection,
      click: () => {
        event.sender.cut();
        finish('cut');
      },
    },
    {
      label: '复制',
      accelerator: 'CmdOrCtrl+C',
      enabled: hasSelection,
      click: () => {
        event.sender.copy();
        finish('copy');
      },
    },
    {
      label: '粘贴',
      accelerator: 'CmdOrCtrl+V',
      enabled: isEditable && Boolean(clipboard.readText()),
      click: () => {
        event.sender.paste();
        finish('paste');
      },
    },
    { type: 'separator' },
    {
      label: '全选',
      accelerator: 'CmdOrCtrl+A',
      click: () => {
        event.sender.selectAll();
        finish('selectAll');
      },
    },
  ];
  if (process.platform === 'darwin') {
    template.push({ type: 'separator' }, { role: 'services', label: '服务' });
  }
  const menu = Menu.buildFromTemplate(template);
  menu.popup({
    window: BrowserWindow.fromWebContents(event.sender),
    callback: () => finish(null),
  });
}));

/* ---------- 最近打开记录 ---------- */

function recentsFilePath() {
  return path.join(app.getPath('userData'), 'recent-files.json');
}

ipcMain.handle('recent:load', async () => {
  try {
    const raw = await fs.readFile(recentsFilePath(), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string').slice(0, 20) : [];
  } catch {
    return [];
  }
});

ipcMain.handle('recent:save', async (_event, paths) => {
  if (!Array.isArray(paths)) return false;
  const clean = paths.filter((item) => typeof item === 'string').slice(0, 20);
  try {
    await fs.mkdir(path.dirname(recentsFilePath()), { recursive: true });
    await fs.writeFile(recentsFilePath(), JSON.stringify(clean, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
});

/* ---------- 本地图片解析 ---------- */

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};
const SKIP_DIRS = new Set(['node_modules', '.git', '.obsidian', '.workbuddy', '.Trash']);
const attachmentCache = new Map();

// 逐级按真实大小写解析路径：兼容大小写不一致的引用
async function resolveCaseInsensitive(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return null;
  try {
    return await fs.realpath(targetPath);
  } catch {
    // 继续尝试逐段匹配
  }

  const absolute = path.resolve(targetPath);
  const { root } = path.parse(absolute);
  const segments = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;

  for (const segment of segments) {
    let entries;
    try {
      entries = await fs.readdir(current);
    } catch {
      return null;
    }
    const matched = entries.includes(segment)
      ? segment
      : entries.find((name) => name.toLowerCase() === segment.toLowerCase());
    if (!matched) return null;
    current = path.join(current, matched);
  }

  try {
    return await fs.realpath(current);
  } catch {
    return null;
  }
}

// 解析 Markdown 图片路径：支持绝对路径、file://、~、相对路径及 URL 编码
async function resolveLocalImage(src, baseDir) {
  if (typeof src !== 'string' || !src.trim()) return null;
  let target = src.trim();
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
  if (target.startsWith('file://')) {
    try {
      target = fileURLToPath(target);
    } catch {
      return null;
    }
  }
  if (target.startsWith('~/')) target = path.join(app.getPath('home'), target.slice(2));

  // Markdown 渲染后路径常被百分号编码，先解码成真实文件名再查找
  let decoded = target;
  if (/%[0-9a-f]{2}/i.test(target)) {
    try {
      decoded = decodeURIComponent(target);
    } catch {
      decoded = target;
    }
  }

  const candidates = [];
  for (const variant of new Set([decoded, target])) {
    candidates.push(path.isAbsolute(variant) ? variant : path.resolve(baseDir || '', variant));
  }

  for (const candidate of candidates) {
    const found = await resolveCaseInsensitive(candidate);
    if (found) return found;
  }

  // 相对路径失效时（文档被移动、资源目录改名），在文档目录及上层目录中按同名文件兜底查找
  if (!path.isAbsolute(decoded)) {
    const nearby = await findNearbyImage(decoded, baseDir);
    if (nearby) return nearby;
  }
  return null;
}

async function findNearbyImage(relativeTarget, baseDir) {
  const basename = path.basename(relativeTarget);
  if (!IMAGE_EXT.test(basename)) return null;

  let dir = path.resolve(baseDir || '');
  for (let level = 0; level < 4; level += 1) {
    const sibling = await resolveCaseInsensitive(path.resolve(dir, relativeTarget));
    if (sibling) return sibling;
    const found = await findAttachment(dir, basename);
    if (found) return found;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function findVaultRoot(startDir) {
  let current = path.resolve(startDir || '');
  while (true) {
    try {
      await fs.access(path.join(current, '.obsidian'));
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

// 在库内按文件名查找附件（优先附件类目录，带预算与缓存）
async function findAttachment(vaultRoot, basename) {
  const key = `${vaultRoot}\u0000${basename.toLowerCase()}`;
  if (attachmentCache.has(key)) return attachmentCache.get(key);

  const preferred = /(附件|attach|asset|image|img|media|图片|截图)/i;
  const scan = async (dir) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return { found: null, dirs: [] };
    }
    const dirs = [];
    let found = null;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) dirs.push(path.join(dir, entry.name));
      } else if (entry.name.toLowerCase() === basename.toLowerCase()) {
        found = path.join(dir, entry.name);
      }
    }
    return { found, dirs };
  };

  const rootScan = await scan(vaultRoot);
  if (rootScan.found) {
    attachmentCache.set(key, rootScan.found);
    return rootScan.found;
  }

  const preferredDirs = rootScan.dirs.filter((dir) => preferred.test(path.basename(dir)));
  const otherDirs = rootScan.dirs.filter((dir) => !preferred.test(path.basename(dir)));
  const queue = [...preferredDirs, ...otherDirs];

  let visited = rootScan.dirs.length;
  const budget = 6000;
  while (queue.length && visited < budget) {
    const dir = queue.shift();
    const { found, dirs } = await scan(dir);
    visited += dirs.length + 1;
    if (found) {
      attachmentCache.set(key, found);
      return found;
    }
    queue.push(...dirs);
  }

  attachmentCache.set(key, null);
  return null;
}

// Obsidian 风格 ![[图片.png]]：先按文档目录、再按库根目录、最后按文件名在库内查找
async function resolveWikiImage(target, baseDir) {
  const name = String(target || '').trim();
  if (!name || !IMAGE_EXT.test(name)) return null;

  if (path.isAbsolute(name)) {
    const direct = await resolveCaseInsensitive(name);
    if (direct) return direct;
  } else {
    const local = await resolveLocalImage(name, baseDir);
    if (local) return local;
  }

  const vaultRoot = await findVaultRoot(baseDir);
  if (!vaultRoot) return null;

  if (!path.isAbsolute(name)) {
    const inVault = await resolveCaseInsensitive(path.resolve(vaultRoot, name));
    if (inVault) return inVault;
  }
  return findAttachment(vaultRoot, path.basename(name));
}

function registerAssetProtocol() {
  protocol.handle('yejian-asset', async (request) => {
    try {
      const url = new URL(request.url);
      const baseDir = url.searchParams.get('base') || '';
      const wiki = url.searchParams.get('wiki');
      const src = url.searchParams.get('src') || '';
      const resolved = wiki !== null
        ? await resolveWikiImage(wiki, baseDir)
        : await resolveLocalImage(src, baseDir);
      if (!resolved) return new Response('Not Found', { status: 404 });

      const response = await net.fetch(pathToFileURL(resolved).href);
      const mime = MIME_TYPES[path.extname(resolved).toLowerCase()];
      if (!mime) return response;
      return new Response(response.body, {
        status: response.status,
        headers: { 'content-type': mime },
      });
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
  });
}

function buildPrintScript(html) {
  return `
    new Promise((resolve) => {
      const content = document.getElementById('content');
      content.innerHTML = ${JSON.stringify(html)};
      const images = Array.from(content.querySelectorAll('img'));
      let remaining = images.length;
      const finish = () => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      if (remaining === 0) {
        finish();
        return;
      }
      const step = () => {
        remaining -= 1;
        if (remaining === 0) finish();
      };
      images.forEach((image) => {
        if (image.complete) {
          step();
          return;
        }
        image.addEventListener('load', step, { once: true });
        image.addEventListener('error', step, { once: true });
      });
    })
  `;
}

ipcMain.handle('export:pdf', async (_event, payload) => {
  if (!mainWindow || !payload || typeof payload.html !== 'string') {
    return { ok: false, error: '无可导出的内容' };
  }
  const baseName = typeof payload.name === 'string' && payload.name
    ? payload.name.replace(/\.[^.]+$/, '')
    : 'document';
  const defaultDir = typeof payload.sourcePath === 'string' && payload.sourcePath
    ? path.dirname(payload.sourcePath)
    : app.getPath('documents');

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: '导出 PDF',
    defaultPath: path.join(defaultDir, `${baseName}.pdf`),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };

  let printWindow = null;
  try {
    printWindow = new BrowserWindow({
      show: false,
      width: 900,
      height: 1200,
      webPreferences: { sandbox: true },
    });
    await printWindow.loadFile(path.join(__dirname, 'src', 'print.html'));
    await printWindow.webContents.executeJavaScript(buildPrintScript(payload.html));
    const pdf = await printWindow.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { top: 0.55, bottom: 0.55, left: 0.6, right: 0.6 },
    });
    await fs.writeFile(filePath, pdf);
    return { ok: true, path: filePath };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    printWindow?.destroy();
  }
});

function buildMenu() {
  const template = [
    ...(process.platform === 'darwin'
      ? [{
          label: app.name,
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        }]
      : []),
    {
      label: '文件',
      submenu: [
        {
          label: '打开…',
          accelerator: 'CmdOrCtrl+O',
          click: () => mainWindow?.webContents.send('menu:open'),
        },
        {
          label: '打开文件夹…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => mainWindow?.webContents.send('menu:open-folder'),
        },
        { type: 'separator' },
        {
          label: '导出 PDF…',
          accelerator: 'CmdOrCtrl+Shift+E',
          click: () => mainWindow?.webContents.send('menu:export-pdf'),
        },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'copy' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: '全文搜索',
          accelerator: 'CmdOrCtrl+Shift+F',
          click: () => mainWindow?.webContents.send('menu:focus-search'),
        },
      ],
    },
    {
      label: '视图',
      submenu: [
        {
          id: 'sidebar-visible',
          label: '显示侧栏',
          type: 'checkbox',
          checked: true,
          accelerator: 'CmdOrCtrl+B',
          click: () => mainWindow?.webContents.send('menu:toggle-sidebar'),
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  registerAssetProtocol();
  buildMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
