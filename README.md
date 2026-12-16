# 页见

页见是一个面向 macOS 的轻量 Markdown 阅读器，使用 **Tauri 2 + Rust + WKWebView** 构建。它专注于阅读体验：多标签、文件树、大纲、全文搜索、系统原生右键菜单，以及保留排版细节的 PDF 导出。

## 功能

- **多标签阅读**：同一窗口打开多个 Markdown 文件，支持中键关闭、标签右键菜单。
- **侧栏文件树**：打开文件夹浏览其中所有 Markdown 文件；自动跟随当前标签切换目录，可锁定、收起与刷新。
- **大纲面板**：按标题层级生成章节目录，点击跳转。
- **全文搜索**：搜索当前文件夹（或已打开文档），结果显示文件名、行号与上下文；支持上一个/下一个命中跨文件循环，并在正文中高亮定位。
- **PDF 导出**：A4 纸张、浅色打印样式、长代码折行、图片嵌入；通过预分页减少代码块、表格、图片跨页断裂。
- **最近打开**：空白启动页列出最近阅读的文件，文件失效时自动移除。
- **Obsidian 图片**：支持 `![[图片.png]]`、`![[图片.png|300]]`、相对路径与含空格/方括号的本地路径。
- **系统集成**：标签与正文的原生右键菜单、拖拽文件打开、外部链接用默认浏览器打开、深色模式跟随系统。
- **快捷键**：Ctrl+Tab 循环切换标签；菜单栏提供打开、打开文件夹、导出 PDF、侧栏、全文搜索等入口。

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `⌘O` | 打开文件 |
| `⇧⌘O` | 打开文件夹 |
| `⇧⌘E` | 导出 PDF |
| `⌘B` | 显示 / 隐藏侧栏 |
| `⇧⌘F` | 全文搜索 |
| `⌘R` | 重新加载界面 |
| `⌥⌘I` | 开发者工具（仅开发版） |
| `⌘W` | 关闭窗口 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 下一个 / 上一个标签 |
| `Esc` | 清空搜索 |

标签右键菜单：复制文件路径、关闭当前文件、关闭其他文件、关闭所有文件。正文右键菜单：复制、全选、服务。

## 目录结构

```text
.
├── src/                     # 前端（编译期内嵌进二进制）
│   ├── index.html
│   ├── app.js               # 标签、侧栏、大纲、搜索、PDF 导出、右键菜单
│   ├── styles.css
│   ├── markdown.css
│   ├── print.css            # PDF 导出专用样式
│   └── vendor/              # marked / DOMPurify / highlight.js
├── src-tauri/
│   ├── src/
│   │   ├── main.rs          # 命令、菜单栏、文件树、搜索、最近记录、对话框
│   │   ├── assets.rs        # yjasset:// 图片协议与路径解析
│   │   └── pdf.rs           # createPDF 切片 + A4 合成
│   ├── capabilities/default.json
│   └── tauri.conf.json
├── fixtures/                # 回归夹具（中文/空格/方括号路径、图片、打印样例）
└── package.json
```

## 开发

要求：macOS、Rust（rustup）、Node.js 18+。

```bash
npm install
npm run dev        # 等价于 npx tauri dev
```

如果终端提示 `cargo: command not found`，把 rustup 环境加入 shell：

```bash
echo '[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"' >> ~/.zshrc
exec zsh -l
```

前端资源在编译期内嵌，修改 `src/` 下的 JS/CSS 后需要重新执行 `npm run dev`（或 `cargo build`）才能生效。

构建二进制：

```bash
npm run build      # 等价于 npx tauri build
```

## 实现说明

### 系统对话框

所有会弹系统对话框的命令（打开文件、打开文件夹、导出 PDF 保存路径）都必须是 `async` 命令，并使用插件提供的**非阻塞回调 API**（`pick_files` / `pick_folder` / `save_file`）配合异步 channel 取结果。同步命令在 macOS 上运行于主线程，若调用 `blocking_pick_*`，主线程会等待一个同样需要主线程执行的对话框创建任务，形成死锁（表现为对话框转圈、界面无响应）。

事件监听（菜单事件、右键菜单回传、拖拽事件）依赖 `src-tauri/capabilities/default.json` 中的 `core:default` 权限；缺失时 `listen()` 会被静默拒绝。

### PDF 导出

本机 `NSPrintOperation` 打印子系统不可用，因此导出走 WKWebView 的 `createPDFWithConfiguration:completionHandler:`：按 A4 可打印区域（508.88 × 762.69 pt）逐页截取内容，再用 `CGPDFContext` 以 595.28 × 841.89 pt、边距 43.2 / 39.6 pt 合成为最终 PDF。JS 侧会在导出前测量块级元素位置并插入分页占位，减少代码块、表格与图片被页边界切开。

复杂度提示：导出是“调度后立即返回 + 前端轮询状态”的模式，避免在 JS `await invoke` 期间占用主线程造成互锁。

### 图片协议

前端把本地图片改写成 `yjasset://localhost/img?base=<文档目录>&wiki=<Obsidian 目标>` 或 `src=<相对路径>`。Rust 侧在 `assets.rs` 中按文档目录、Obsidian 仓库根、附件目录等顺序查找，支持中文、空格、方括号与 URL 编码路径；查找时会跳过 `node_modules`、`target` 等目录，避免扫描失控。

## 自检

仓库自带一个无头化的功能自检入口，覆盖文件树、图片解析、大纲、全文搜索与跳转、最近记录、标签切换、右键菜单构建与 PDF 导出：

```bash
cd src-tauri
YEJIAN_SELFTEST=1 YEJIAN_PDF_DIR=/tmp/yejian-pdf cargo run
```

进程会在标准输出打印 `SELFTEST_BEGIN` 与 `SELFTEST_END` 之间的 JSON 报告后自动退出。

## 已知限制

- 目前仅在 macOS 上验证；PDF 合成、剪贴板（`pbcopy`）与外链打开（`open`）依赖 macOS 系统能力。
- 原生右键菜单弹出后会阻塞主线程等待菜单关闭，这是系统菜单的正常行为，不影响对话框与阅读。
