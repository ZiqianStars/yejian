# 页见

一个基于 Electron 的极简多标签 Markdown 阅读器：本地文件直接打开、拖拽即读，正文按 GitHub 风格渲染，支持目录大纲、全文搜索与导出 PDF。

## 功能

- **多标签阅读**：同时打开多个 Markdown 文件，支持 `Ctrl/Cmd + Tab` 切换
- **文件树与大纲**：打开文件夹后可在侧栏浏览其中所有 Markdown 文件，或按当前文档的标题层级跳转
- **全文搜索**：在打开的文件夹内搜索关键词，结果可逐条定位
- **安全渲染**：marked 解析 + DOMPurify 过滤，highlight.js 提供代码高亮（含深色主题）
- **本地图片解析**：兼容相对路径、绝对路径、`file://`、URL 编码、大小写不一致，以及 Obsidian 风格的 `![[图片.png]]`
- **导出 PDF**：按当前渲染结果输出 A4 版式 PDF
- **阅读辅助**：最近打开记录、拖拽打开、侧栏锁定、深浅色适配

## 运行

需要 Node.js 22.12 或更高版本。

```bash
npm install
npm start
```

也可以在启动时直接指定文件或文件夹：

```bash
npm start -- README.md
npm start -- ./docs
```

仓库内的 `.npmrc` 将 Electron 二进制指向 npmmirror，网络正常时可自行删除。

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Cmd/Ctrl + O` | 打开 Markdown 文件 |
| `Cmd/Ctrl + Shift + O` | 打开文件夹 |
| `Cmd/Ctrl + Shift + F` | 聚焦全文搜索 |
| `Cmd/Ctrl + Shift + E` | 导出 PDF |
| `Cmd/Ctrl + B` | 显示 / 隐藏侧栏 |
| `Ctrl + Tab` / `Ctrl + Shift + Tab` | 切换到下一个 / 上一个标签 |

## 目录结构

```
main.js           主进程：窗口、菜单、文件读取、搜索、图片解析、PDF 导出
preload.js        预加载脚本：通过 contextBridge 暴露受限的 IPC API
src/index.html    主界面结构
src/app.js        渲染进程：标签、文件树、大纲、搜索、渲染与交互
src/styles.css    界面样式
src/markdown.css  正文排版样式
src/print.html    导出 PDF 使用的打印页面
src/print.css     打印样式
src/vendor/       内置前端依赖（marked、DOMPurify、highlight.js 及主题）
```

`src/vendor` 中的文件随仓库一起分发，应用启动时不访问网络。`package.json` 中同名依赖仅用于标明这些内置文件的版本来源。

## 说明

- 仅读取本地文件，不做修改，不联网（外链点击交由系统浏览器打开）
- 支持 `.md`、`.markdown`、`.mdown`、`.mkd`、`.mdx`

## 许可证

MIT
