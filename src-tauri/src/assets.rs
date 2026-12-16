//! 本地图片解析：对齐 Electron 版 yejian-asset:// 的解析规则
//! 支持 Obsidian ![[图片.jpg]]、相对路径、百分号编码、大小写不一致、附件目录同名查找

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use url::Url;

const SKIP_DIRS: [&str; 8] = [
    "node_modules",
    ".git",
    ".obsidian",
    ".workbuddy",
    ".Trash",
    ".cache",
    "target",
    "dist",
];
const SEARCH_BUDGET: usize = 2000;

static ATTACHMENT_CACHE: Mutex<Option<HashMap<String, Option<PathBuf>>>> = Mutex::new(None);

fn cache_get(key: &str) -> Option<Option<PathBuf>> {
    let guard = ATTACHMENT_CACHE.lock().ok()?;
    guard.as_ref()?.get(key).cloned()
}

fn cache_put(key: String, value: Option<PathBuf>) {
    if let Ok(mut guard) = ATTACHMENT_CACHE.lock() {
        guard.get_or_insert_with(HashMap::new).insert(key, value);
    }
}

pub fn is_image(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

pub fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("avif") => "image/avif",
        _ => "application/octet-stream",
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = &input[index + 1..index + 3];
            if let Ok(value) = u8::from_str_radix(hex, 16) {
                out.push(value);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn has_percent(input: &str) -> bool {
    let bytes = input.as_bytes();
    bytes.windows(3).any(|window| {
        window[0] == b'%' && window[1].is_ascii_hexdigit() && window[2].is_ascii_hexdigit()
    })
}

/// 逐级按真实大小写解析路径：兼容大小写不一致的引用
fn resolve_case_insensitive(target: &Path) -> Option<PathBuf> {
    if let Ok(real) = std::fs::canonicalize(target) {
        return Some(real);
    }

    let mut current = PathBuf::new();
    for component in target.components() {
        let segment = component.as_os_str().to_string_lossy().to_string();
        if current.as_os_str().is_empty() {
            current.push(component);
            continue;
        }
        let entries = std::fs::read_dir(&current).ok()?;
        let mut matched: Option<String> = None;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name == segment {
                matched = Some(name);
                break;
            }
            if matched.is_none() && name.to_lowercase() == segment.to_lowercase() {
                matched = Some(name);
            }
        }
        current.push(matched?);
    }
    std::fs::canonicalize(current).ok()
}

fn find_vault_root(start: &Path) -> Option<PathBuf> {
    let mut current = start.to_path_buf();
    loop {
        if current.join(".obsidian").exists() {
            return Some(current);
        }
        match current.parent() {
            Some(parent) => current = parent.to_path_buf(),
            None => return None,
        }
    }
}

fn preferred_dir(name: &str) -> bool {
    let lower = name.to_lowercase();
    ["附件", "attach", "asset", "image", "img", "media", "图片", "截图"]
        .iter()
        .any(|keyword| lower.contains(keyword))
}

fn find_attachment(vault_root: &Path, basename: &str) -> Option<PathBuf> {
    let key = format!("{}\u{0}{}", vault_root.display(), basename.to_lowercase());
    if let Some(cached) = cache_get(&key) {
        return cached;
    }

    let mut visited = 0usize;
    let mut queue: Vec<PathBuf> = vec![vault_root.to_path_buf()];
    let mut result = None;

    while !queue.is_empty() && visited < SEARCH_BUDGET {
        let mut next: Vec<PathBuf> = Vec::new();
        for dir in queue {
            visited += 1;
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(_) => continue,
            };
            let mut subdirs: Vec<PathBuf> = Vec::new();
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                if is_dir {
                    if SKIP_DIRS.contains(&name.as_str()) {
                        continue;
                    }
                    subdirs.push(entry.path());
                } else if name.to_lowercase() == basename.to_lowercase() {
                    result = Some(entry.path());
                }
            }
            if result.is_some() {
                break;
            }
            // 附件类目录提前，贴近 Electron 版的遍历顺序
            subdirs.sort_by_key(|dir| {
                let name = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                !preferred_dir(&name)
            });
            next.extend(subdirs);
        }
        if result.is_some() {
            break;
        }
        queue = next;
    }

    let value = result.and_then(|path| std::fs::canonicalize(path).ok());
    cache_put(key, value.clone());
    value
}

fn find_nearby_image(relative: &str, base_dir: &Path) -> Option<PathBuf> {
    let basename = Path::new(relative)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())?;
    if !is_image(&basename) {
        return None;
    }

    let mut dir = base_dir.to_path_buf();
    for _ in 0..4 {
        if let Some(found) = resolve_case_insensitive(&dir.join(relative)) {
            return Some(found);
        }
        if let Some(found) = find_attachment(&dir, &basename) {
            return Some(found);
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => break,
        }
    }
    None
}

pub fn resolve_local(src: &str, base_dir: &Path) -> Option<PathBuf> {
    let mut target = src.trim().to_string();
    if target.starts_with('<') && target.ends_with('>') {
        target = target[1..target.len() - 1].to_string();
    }
    if target.starts_with("file://") {
        target = Url::parse(&target).ok().and_then(|url| url.to_file_path().ok())
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or(target);
    }
    if let Some(rest) = target.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            target = Path::new(&home).join(rest).to_string_lossy().to_string();
        }
    }

    let decoded = if has_percent(&target) { percent_decode(&target) } else { target.clone() };
    let mut candidates: Vec<PathBuf> = Vec::new();
    for variant in [decoded.clone(), target.clone()] {
        let candidate = Path::new(&variant);
        let absolute = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            base_dir.join(candidate)
        };
        if !candidates.contains(&absolute) {
            candidates.push(absolute);
        }
    }

    for candidate in &candidates {
        if let Some(found) = resolve_case_insensitive(candidate) {
            return Some(found);
        }
    }

    if !Path::new(&decoded).is_absolute() {
        if let Some(found) = find_nearby_image(&decoded, base_dir) {
            return Some(found);
        }
    }
    None
}

/// Obsidian 风格 ![[图片.png]]：文档目录 → 库根 → 库内按文件名
pub fn resolve_wiki(name: &str, base_dir: &Path) -> Option<PathBuf> {
    let name = name.trim();
    if name.is_empty() || !is_image(name) {
        return None;
    }

    if Path::new(name).is_absolute() {
        if let Some(found) = resolve_case_insensitive(Path::new(name)) {
            return Some(found);
        }
    } else if let Some(found) = resolve_local(name, base_dir) {
        return Some(found);
    }

    let vault_root = find_vault_root(base_dir)?;
    if !Path::new(name).is_absolute() {
        if let Some(found) = resolve_case_insensitive(&vault_root.join(name)) {
            return Some(found);
        }
    }
    find_attachment(&vault_root, Path::new(name).file_name()?.to_string_lossy().as_ref())
}

/// 处理 yjasset://localhost/img?base=..&src=..&wiki=..
pub fn handle(uri: &str) -> Result<(String, Vec<u8>), u16> {
    let url = Url::parse(uri).map_err(|_| 400u16)?;
    let mut base = String::new();
    let mut wiki: Option<String> = None;
    let mut src = String::new();
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "base" => base = value.to_string(),
            "wiki" => wiki = Some(value.to_string()),
            "src" => src = value.to_string(),
            _ => {}
        }
    }

    let base_dir = PathBuf::from(if base.is_empty() { "/" } else { &base });
    let resolved = match wiki {
        Some(name) => resolve_wiki(&name, &base_dir),
        None => resolve_local(&src, &base_dir),
    }
    .ok_or(404u16)?;

    let bytes = std::fs::read(&resolved).map_err(|_| 404u16)?;
    Ok((mime_for(&resolved).to_string(), bytes))
}

