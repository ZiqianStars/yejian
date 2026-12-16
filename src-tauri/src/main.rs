#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assets;
mod pdf;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::menu::{CheckMenuItem, ContextMenu, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager, WebviewWindow, Wry};
use tauri_plugin_dialog::DialogExt;

const MARKDOWN_EXTENSIONS: [&str; 5] = ["md", "markdown", "mdown", "mkd", "mdx"];
const SKIP_DIRECTORIES: [&str; 7] = ["node_modules", ".git", "dist", "build", "out", ".cache", ".next"];
const MAX_TREE_NODES: usize = 5000;
const MAX_SEARCH_FILES: usize = 2000;
const MAX_SEARCH_RESULTS: usize = 300;
const MAX_SEARCH_FILE_SIZE: u64 = 2 * 1024 * 1024;

static PDF_RESULT: Mutex<Option<serde_json::Value>> = Mutex::new(None);
static PENDING_TAB_PATH: Mutex<String> = Mutex::new(String::new());

/* ---------- 数据结构（字段与 Electron 版渲染逻辑对齐） ---------- */

#[derive(Serialize, Clone)]
struct DocumentPayload {
    path: String,
    name: String,
    content: String,
}

#[derive(Serialize, Clone)]
struct TreeEntry {
    #[serde(rename = "type")]
    kind: &'static str,
    name: String,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<TreeEntry>>,
}

#[derive(Serialize, Clone)]
struct FolderPayload {
    path: String,
    name: String,
    children: Vec<TreeEntry>,
}

#[derive(Serialize, Clone)]
struct SearchResult {
    path: String,
    name: String,
    line: usize,
    column: usize,
    text: String,
}

/* ---------- 基础工具 ---------- */

fn is_markdown(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| MARKDOWN_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn read_document_at(path: &Path) -> Option<DocumentPayload> {
    let real = canonical(path);
    let content = std::fs::read_to_string(&real).ok()?;
    Some(DocumentPayload {
        name: file_name_of(&real),
        path: real.display().to_string(),
        content,
    })
}

/* ---------- 文件读写 ---------- */

#[tauri::command]
fn read_document(path: String) -> Option<DocumentPayload> {
    read_document_at(Path::new(&path))
}

#[tauri::command]
fn read_documents(paths: Vec<String>) -> Vec<DocumentPayload> {
    paths
        .iter()
        .filter_map(|path| read_document_at(Path::new(path)))
        .collect()
}

/// 选取结果统一转成字符串路径（回调里用，避免在异步命令中直接持有 FilePath）
fn file_paths(picked: Option<Vec<tauri_plugin_dialog::FilePath>>) -> Vec<String> {
    picked
        .unwrap_or_default()
        .iter()
        .filter_map(|file| file.as_path().map(|path| path.display().to_string()))
        .collect()
}

// 注意：同步命令在 macOS 主线程执行，而 blocking_pick_* 会阻塞主线程等待
// run_on_main_thread 派发的对话框 → 死锁（对话框转圈、点击无响应）。
// 因此所有系统对话框命令都必须声明为 async，走非阻塞回调 + 异步通道取结果。
#[tauri::command]
async fn pick_documents(app: tauri::AppHandle) -> Vec<DocumentPayload> {
    let (tx, mut rx) = tauri::async_runtime::channel::<Vec<String>>(1);
    app.dialog()
        .file()
        .add_filter("Markdown", &MARKDOWN_EXTENSIONS)
        .pick_files(move |picked| {
            let _ = tx.blocking_send(file_paths(picked));
        });
    let paths = rx.recv().await.unwrap_or_default();
    paths
        .iter()
        .filter_map(|path| read_document_at(Path::new(path)))
        .collect()
}

/* ---------- 文件夹树 ---------- */

fn read_tree(dir: &Path, budget: &mut usize) -> Vec<TreeEntry> {
    if *budget == 0 {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut directories: Vec<(String, PathBuf)> = Vec::new();
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = file_name_of(&entry.path());
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            if name.starts_with('.') || SKIP_DIRECTORIES.contains(&name.as_str()) {
                continue;
            }
            directories.push((name, entry.path()));
        } else if file_type.is_file() && is_markdown(&name) {
            files.push((name, entry.path()));
        }
    }

    directories.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    files.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));

    let mut children = Vec::new();
    for (name, path) in directories {
        if *budget == 0 {
            break;
        }
        let sub_children = read_tree(&path, budget);
        if sub_children.is_empty() {
            continue;
        }
        *budget -= 1;
        children.push(TreeEntry {
            kind: "dir",
            name,
            path: path.display().to_string(),
            children: Some(sub_children),
        });
    }
    for (name, path) in files {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        children.push(TreeEntry {
            kind: "file",
            name,
            path: path.display().to_string(),
            children: None,
        });
    }
    children
}

fn load_folder(dir: &Path) -> Option<FolderPayload> {
    let real = std::fs::canonicalize(dir).ok()?;
    let mut budget = MAX_TREE_NODES;
    let children = read_tree(&real, &mut budget);
    Some(FolderPayload {
        name: file_name_of(&real),
        path: real.display().to_string(),
        children,
    })
}

#[tauri::command]
fn read_folder(dir: String) -> Option<FolderPayload> {
    load_folder(Path::new(&dir))
}

// 同 pick_documents：对话框必须走非阻塞 API，不能阻塞主线程
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Option<FolderPayload> {
    let (tx, mut rx) = tauri::async_runtime::channel::<Vec<String>>(1);
    app.dialog().file().pick_folder(move |picked| {
        let paths: Vec<String> = picked
            .and_then(|file| file.as_path().map(|path| path.display().to_string()))
            .into_iter()
            .collect();
        let _ = tx.blocking_send(paths);
    });
    let dir = rx.recv().await.unwrap_or_default().into_iter().next()?;
    tauri::async_runtime::spawn_blocking(move || load_folder(Path::new(&dir)))
        .await
        .ok()
        .flatten()
}

/* ---------- 全文搜索 ---------- */

fn collect_markdown_files(dir: &Path, files: &mut Vec<PathBuf>, depth: usize) {
    if depth > 12 || files.len() >= MAX_SEARCH_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if files.len() >= MAX_SEARCH_FILES {
            return;
        }
        let name = file_name_of(&entry.path());
        if name.starts_with('.') {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            if SKIP_DIRECTORIES.contains(&name.as_str()) {
                continue;
            }
            collect_markdown_files(&entry.path(), files, depth + 1);
        } else if file_type.is_file() && is_markdown(&name) {
            files.push(entry.path());
        }
    }
}

fn make_snippet(line: &str, column: usize, length: usize) -> String {
    let chars: Vec<char> = line.chars().collect();
    let start = column.saturating_sub(36);
    let end = (column + length + 56).min(chars.len());
    if start >= end {
        return String::new();
    }
    let text: String = chars[start..end].iter().collect();
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        text.trim(),
        if end < chars.len() { "…" } else { "" }
    )
}

fn search_in_folder(dir: &Path, query: &str) -> Vec<SearchResult> {
    let needle = query.to_lowercase();
    let needle_len = query.chars().count();
    let mut files = Vec::new();
    collect_markdown_files(&canonical(dir), &mut files, 0);

    let mut results = Vec::new();
    'files: for file in files {
        if results.len() >= MAX_SEARCH_RESULTS {
            break;
        }
        let Ok(metadata) = std::fs::metadata(&file) else {
            continue;
        };
        if metadata.len() > MAX_SEARCH_FILE_SIZE {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&file) else {
            continue;
        };
        let name = file_name_of(&file);
        let path = file.display().to_string();
        for (index, line) in content.lines().enumerate() {
            if results.len() >= MAX_SEARCH_RESULTS {
                break 'files;
            }
            let lower = line.to_lowercase();
            let Some(byte_index) = lower.find(&needle) else {
                continue;
            };
            let column = lower[..byte_index].chars().count();
            results.push(SearchResult {
                path: path.clone(),
                name: name.clone(),
                line: index + 1,
                column,
                text: make_snippet(line, column, needle_len),
            });
        }
    }
    results
}

#[tauri::command]
fn search_folder(dir: String, query: String) -> Vec<SearchResult> {
    let query = query.trim();
    if dir.is_empty() || query.is_empty() {
        return Vec::new();
    }
    search_in_folder(Path::new(&dir), query)
}

/* ---------- 最近打开 ---------- */

fn recents_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("recent-files.json"))
}

#[tauri::command]
fn recent_load(app: tauri::AppHandle) -> Vec<String> {
    let Some(path) = recents_path(&app) else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let parsed: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
    parsed.into_iter().take(20).collect()
}

#[tauri::command]
fn recent_save(app: tauri::AppHandle, paths: Vec<String>) -> bool {
    let Some(path) = recents_path(&app) else {
        return false;
    };
    let clean: Vec<String> = paths.into_iter().take(20).collect();
    let Some(parent) = path.parent() else {
        return false;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return false;
    }
    let payload = serde_json::to_string_pretty(&clean).unwrap_or_else(|_| "[]".to_string());
    std::fs::write(path, payload).is_ok()
}

/* ---------- 系统能力：剪贴板 / 外链 ---------- */

fn copy_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::io::Write;
        let mut child = std::process::Command::new("pbcopy")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .map_err(|error| error.to_string())?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(text.as_bytes()).map_err(|error| error.to_string())?;
        }
        child.wait().map_err(|error| error.to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Err("当前平台不支持".to_string())
    }
}

#[tauri::command]
fn copy_text(text: String) -> Result<(), String> {
    copy_to_clipboard(&text)
}

#[tauri::command]
fn open_external(url: String) {
    if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:")) {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(&url).spawn();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
    }
}

/* ---------- 原生右键菜单（弹出后经事件回传命令） ---------- */

fn build_tab_menu(
    app: &tauri::AppHandle,
    path: &str,
    can_close_others: bool,
) -> tauri::Result<Menu<Wry>> {
    let copy = MenuItem::with_id(app, "ctx:tab:copy", "复制文件路径", !path.is_empty(), None::<&str>)?;
    let separator_top = PredefinedMenuItem::separator(app)?;
    let close = MenuItem::with_id(app, "ctx:tab:close", "关闭当前文件", true, None::<&str>)?;
    let others = MenuItem::with_id(
        app,
        "ctx:tab:others",
        "关闭其他文件",
        can_close_others,
        None::<&str>,
    )?;
    let separator_bottom = PredefinedMenuItem::separator(app)?;
    let all = MenuItem::with_id(app, "ctx:tab:all", "关闭所有文件", true, None::<&str>)?;
    Menu::with_items(
        app,
        &[&copy, &separator_top, &close, &others, &separator_bottom, &all],
    )
}

fn build_edit_menu(app: &tauri::AppHandle, has_selection: bool) -> tauri::Result<Menu<Wry>> {
    let copy = MenuItem::with_id(app, "ctx:edit:copy", "复制", has_selection, Some("CmdOrCtrl+C"))?;
    let separator = PredefinedMenuItem::separator(app)?;
    let select_all =
        MenuItem::with_id(app, "ctx:edit:select-all", "全选", true, Some("CmdOrCtrl+A"))?;
    let separator_bottom = PredefinedMenuItem::separator(app)?;
    let services = PredefinedMenuItem::services(app, Some("服务"))?;
    Menu::with_items(
        app,
        &[&copy, &separator, &select_all, &separator_bottom, &services],
    )
}

#[tauri::command]
fn show_tab_menu(
    app: tauri::AppHandle,
    window: WebviewWindow,
    path: String,
    can_close_others: bool,
) -> Result<(), String> {
    *PENDING_TAB_PATH.lock().map_err(|error| error.to_string())? = path.clone();
    let menu = build_tab_menu(&app, &path, can_close_others).map_err(|error| error.to_string())?;
    menu.popup(window.as_ref().window())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn show_edit_menu(
    app: tauri::AppHandle,
    window: WebviewWindow,
    has_selection: bool,
) -> Result<(), String> {
    let menu = build_edit_menu(&app, has_selection).map_err(|error| error.to_string())?;
    menu.popup(window.as_ref().window())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn selftest_context_menu(app: tauri::AppHandle) -> serde_json::Value {
    let tab_items = match build_tab_menu(&app, "/tmp/demo.md", true) {
        Ok(menu) => menu.items().map(|items| items.len()).unwrap_or(0),
        Err(error) => {
            return serde_json::json!({ "ok": false, "error": error.to_string() });
        }
    };
    let edit_items = match build_edit_menu(&app, true) {
        Ok(menu) => menu.items().map(|items| items.len()).unwrap_or(0),
        Err(error) => {
            return serde_json::json!({ "ok": false, "error": error.to_string() });
        }
    };
    serde_json::json!({ "ok": true, "tabItems": tab_items, "editItems": edit_items })
}


/* ---------- 菜单栏 ---------- */

struct AppMenu {
    sidebar: CheckMenuItem<Wry>,
}

fn build_menu(app: &mut tauri::App<Wry>) -> tauri::Result<()> {
    let about = PredefinedMenuItem::about(app, Some("关于页见"), None)?;
    let app_separator = PredefinedMenuItem::separator(app)?;
    let hide = PredefinedMenuItem::hide(app, Some("隐藏页见"))?;
    let hide_others = PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?;
    let show_all = PredefinedMenuItem::show_all(app, Some("显示全部"))?;
    let app_separator_bottom = PredefinedMenuItem::separator(app)?;
    let quit = PredefinedMenuItem::quit(app, Some("退出页见"))?;
    let app_menu = Submenu::with_items(
        app,
        "页见",
        true,
        &[
            &about,
            &app_separator,
            &hide,
            &hide_others,
            &show_all,
            &app_separator_bottom,
            &quit,
        ],
    )?;

    let open = MenuItem::with_id(app, "menu:open", "打开…", true, Some("CmdOrCtrl+O"))?;
    let open_folder = MenuItem::with_id(
        app,
        "menu:open-folder",
        "打开文件夹…",
        true,
        Some("CmdOrCtrl+Shift+O"),
    )?;
    let file_separator = PredefinedMenuItem::separator(app)?;
    let export_pdf = MenuItem::with_id(
        app,
        "menu:export-pdf",
        "导出 PDF…",
        true,
        Some("CmdOrCtrl+Shift+E"),
    )?;
    let file_separator_bottom = PredefinedMenuItem::separator(app)?;
    let close_window = PredefinedMenuItem::close_window(app, Some("关闭窗口"))?;
    let file_menu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &open,
            &open_folder,
            &file_separator,
            &export_pdf,
            &file_separator_bottom,
            &close_window,
        ],
    )?;

    let copy = PredefinedMenuItem::copy(app, Some("复制"))?;
    let select_all = PredefinedMenuItem::select_all(app, Some("全选"))?;
    let edit_separator = PredefinedMenuItem::separator(app)?;
    let focus_search = MenuItem::with_id(
        app,
        "menu:focus-search",
        "全文搜索",
        true,
        Some("CmdOrCtrl+Shift+F"),
    )?;
    let edit_menu =
        Submenu::with_items(app, "编辑", true, &[&copy, &select_all, &edit_separator, &focus_search])?;

    let sidebar = CheckMenuItem::with_id(
        app,
        "menu:toggle-sidebar",
        "显示侧栏",
        true,
        true,
        Some("CmdOrCtrl+B"),
    )?;
    let view_separator = PredefinedMenuItem::separator(app)?;
    let reload = MenuItem::with_id(app, "menu:reload", "重新加载", true, Some("CmdOrCtrl+R"))?;
    // WebView 开发者工具只在 debug 构建可用（release 未启用 tauri 的 devtools feature）
    #[cfg(debug_assertions)]
    let devtools = MenuItem::with_id(
        app,
        "menu:devtools",
        "开发者工具",
        true,
        Some("Alt+CmdOrCtrl+I"),
    )?;
    let view_separator_bottom = PredefinedMenuItem::separator(app)?;
    let actual_size = PredefinedMenuItem::actual_size(app, Some("实际大小"))?;
    let zoom_in = PredefinedMenuItem::zoom_in(app, Some("放大"))?;
    let zoom_out = PredefinedMenuItem::zoom_out(app, Some("缩小"))?;
    let view_separator_end = PredefinedMenuItem::separator(app)?;
    let fullscreen = PredefinedMenuItem::fullscreen(app, Some("进入全屏"))?;
    let mut view_items: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = vec![&sidebar, &view_separator, &reload];
    #[cfg(debug_assertions)]
    view_items.push(&devtools);
    view_items.extend([
        &view_separator_bottom as &dyn tauri::menu::IsMenuItem<Wry>,
        &actual_size,
        &zoom_in,
        &zoom_out,
        &view_separator_end,
        &fullscreen,
    ]);
    let view_menu = Submenu::with_items(app, "视图", true, &view_items)?;

    let menu = Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &view_menu])?;
    app.set_menu(menu)?;
    app.manage(AppMenu { sidebar });
    Ok(())
}

#[tauri::command]
fn set_sidebar_checked(state: tauri::State<AppMenu>, visible: bool) -> Result<(), String> {
    state.sidebar.set_checked(visible).map_err(|error| error.to_string())
}

/* ---------- PDF 导出 ---------- */

// 同 pick_documents：保存对话框也必须走非阻塞 API，避免主线程死锁
#[tauri::command]
async fn pick_pdf_path(
    app: tauri::AppHandle,
    name: String,
    source_path: String,
) -> Option<String> {
    let source = PathBuf::from(&source_path);
    let default_dir = source
        .parent()
        .map(|dir| dir.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let file_name = format!(
        "{}.pdf",
        name.rsplit_once('.').map(|(base, _)| base).unwrap_or(&name)
    );

    let (tx, mut rx) = tauri::async_runtime::channel::<Vec<String>>(1);
    app.dialog()
        .file()
        .set_title("导出 PDF")
        .set_file_name(&file_name)
        .add_filter("PDF", &["pdf"])
        .set_directory(default_dir)
        .save_file(move |picked| {
            let paths: Vec<String> = picked
                .and_then(|file| file.as_path().map(|path| path.display().to_string()))
                .into_iter()
                .collect();
            let _ = tx.blocking_send(paths);
        });
    rx.recv().await.unwrap_or_default().into_iter().next()
}

#[tauri::command]
fn export_pdf_sliced(
    window: WebviewWindow,
    path: String,
    css_width: f64,
    css_height: f64,
) -> Result<serde_json::Value, String> {
    // 打印需要 Web 进程渲染，必须等 JS 先释放主线程；调度后立即返回，由前端轮询状态
    *PDF_RESULT.lock().unwrap() = None;
    let target = path.clone();
    std::thread::spawn(move || {
        let result = pdf::export_sliced(&window, &target, css_width, css_height)
            .unwrap_or_else(|error| serde_json::json!({ "ok": false, "error": error }));
        *PDF_RESULT.lock().unwrap() = Some(result);
    });
    Ok(serde_json::json!({ "ok": true, "scheduled": true, "path": path }))
}

#[tauri::command]
fn export_pdf_status() -> serde_json::Value {
    let guard = PDF_RESULT.lock().unwrap();
    match guard.as_ref() {
        Some(value) => serde_json::json!({ "done": true, "result": value }),
        None => serde_json::json!({ "done": false }),
    }
}

/* ---------- 自检 ---------- */

#[tauri::command]
fn selftest_config() -> serde_json::Value {
    let root = std::env::var("YEJIAN_PROTOTYPE_DIR").unwrap_or_else(|_| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|path| path.display().to_string())
            .unwrap_or_default()
    });
    let out_dir = std::env::var("YEJIAN_PDF_DIR").unwrap_or_else(|_| "/tmp".to_string());
    serde_json::json!({
        "enabled": std::env::var("YEJIAN_SELFTEST").map(|value| value == "1").unwrap_or(false),
        "fixtureDir": format!("{root}/fixtures/特殊路径库"),
        "fixtureDoc": format!("{root}/fixtures/特殊路径库/笔记/示例 文档 [1].md"),
        "printDoc": format!("{root}/fixtures/特殊路径库/笔记/打印测试.md"),
        "pdfDir": out_dir,
    })
}

#[tauri::command]
fn trace(message: String) {
    println!("TRACE {message}");
    use std::io::Write;
    let _ = std::io::stdout().flush();
}

#[tauri::command]
fn selftest_report(app: tauri::AppHandle, payload: String) {
    println!("SELFTEST_BEGIN");
    println!("{payload}");
    println!("SELFTEST_END");
    use std::io::Write;
    let _ = std::io::stdout().flush();
    app.exit(0);
}

/* ---------- 入口 ---------- */

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("yjasset", |_app, request, responder| {
            let uri = request.uri().to_string();
            std::thread::spawn(move || {
                let response = match assets::handle(&uri) {
                    Ok((mime, body)) => tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(body)
                        .unwrap_or_default(),
                    Err(status) => tauri::http::Response::builder()
                        .status(status)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(Vec::new())
                        .unwrap_or_default(),
                };
                responder.respond(response);
            });
        })
        .setup(|app| {
            build_menu(app)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            match id {
                "menu:open" | "menu:open-folder" | "menu:export-pdf" | "menu:toggle-sidebar"
                | "menu:focus-search" | "menu:reload" => {
                    let _ = app.emit(id, ());
                }
                "menu:devtools" => {
                    #[cfg(debug_assertions)]
                    if let Some(window) = app.get_webview_window("main") {
                        window.open_devtools();
                    }
                }
                "ctx:tab:copy" => {
                    let path = PENDING_TAB_PATH.lock().map(|value| value.clone()).unwrap_or_default();
                    if !path.is_empty() {
                        let _ = copy_to_clipboard(&path);
                    }
                    let _ = app.emit("tab-menu:command", "copied-path");
                }
                "ctx:tab:close" => {
                    let _ = app.emit("tab-menu:command", "close");
                }
                "ctx:tab:others" => {
                    let _ = app.emit("tab-menu:command", "others");
                }
                "ctx:tab:all" => {
                    let _ = app.emit("tab-menu:command", "all");
                }
                "ctx:edit:copy" => {
                    let _ = app.emit("edit-menu:command", "copy");
                }
                "ctx:edit:select-all" => {
                    let _ = app.emit("edit-menu:command", "selectAll");
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            read_document,
            read_documents,
            pick_documents,
            read_folder,
            pick_folder,
            search_folder,
            recent_load,
            recent_save,
            copy_text,
            open_external,
            show_tab_menu,
            show_edit_menu,
            set_sidebar_checked,
            pick_pdf_path,
            export_pdf_sliced,
            export_pdf_status,
            selftest_config,
            selftest_context_menu,
            trace,
            selftest_report,
        ])
        .run(tauri::generate_context!())
        .expect("启动页见失败");
}
