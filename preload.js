const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openFiles: () => ipcRenderer.invoke('dialog:open'),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  pathForFile: (file) => webUtils.getPathForFile(file),
  openFolder: () => ipcRenderer.invoke('folder:open'),
  readFolder: (dir) => ipcRenderer.invoke('folder:read', dir),
  searchFolder: (dir, query) => ipcRenderer.invoke('folder:search', { dir, query }),
  exportPdf: (payload) => ipcRenderer.invoke('export:pdf', payload),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  reportSidebarVisibility: (visible) => ipcRenderer.send('sidebar:state', visible),
  showTabMenu: (options) => ipcRenderer.invoke('tab:menu', options),
  showEditMenu: (options) => ipcRenderer.invoke('edit:menu', options),
  loadRecents: () => ipcRenderer.invoke('recent:load'),
  saveRecents: (paths) => ipcRenderer.invoke('recent:save', paths),

  onCycleTabs: (callback) => ipcRenderer.on('tabs:cycle', (_event, direction) => callback(direction)),
  onOpenRequest: (callback) => ipcRenderer.on('menu:open', () => callback()),
  onOpenPaths: (callback) => ipcRenderer.on('files:open', (_event, paths) => callback(paths)),
  onOpenFolderRequest: (callback) => ipcRenderer.on('menu:open-folder', () => callback()),
  onFolderLoad: (callback) => ipcRenderer.on('folder:load', (_event, dir) => callback(dir)),
  onExportPdfRequest: (callback) => ipcRenderer.on('menu:export-pdf', () => callback()),
  onToggleSidebar: (callback) => ipcRenderer.on('menu:toggle-sidebar', () => callback()),
  onFocusSearch: (callback) => ipcRenderer.on('menu:focus-search', () => callback()),
});
