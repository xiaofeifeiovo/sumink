//! Reference material (参考资料) for the ask / reference features: safe scanning of user-picked
//! files and folders, byte reads for the reader panel, `.sumink` naming next to a reference, the
//! per-document read-only ACP sandbox copy, and board-relative path helpers.
//!
//! Every function here is plain `std` I/O so it is unit-tested without a Tauri runtime; the
//! dialogs and IPC wrappers live in `files.rs` / `commands.rs`.
//!
//! Hard limits (shared with `web/src/platform/types.ts` `REFERENCE_LIMITS`):
//! symlinks are always skipped (never followed), folders are walked at most
//! [`MAX_SCAN_DEPTH`] levels below the picked root, at most [`MAX_SCAN_FILES`] files are kept,
//! each file is at most [`MAX_REFERENCE_BYTES`], and one document's sandbox copy is at most
//! [`MAX_SANDBOX_BYTES`].

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::files::file_name;

/// Allowed reference extensions (lower-case, no dot).
pub const REFERENCE_EXTENSIONS: [&str; 5] = ["pdf", "md", "markdown", "txt", "tex"];
pub const MAX_REFERENCE_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_SCAN_DEPTH: usize = 3;
pub const MAX_SCAN_FILES: usize = 40;
pub const MAX_SANDBOX_BYTES: u64 = 150 * 1024 * 1024;

/// Folder names never descended into (besides every hidden `.name`).
const IGNORED_DIRS: [&str; 3] = [".git", "node_modules", "__pycache__"];

// MARK: - DTOs (camelCase on the wire, see `platform/types.ts`)

/// One reference file: `kind` is `"pdf" | "markdown" | "text"`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceFileDto {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub sha256: String,
    /// `/`-separated path below the scanned folder root (folder scans only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
    /// The folder root this file was found under (folder scans only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceFolderDto {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceScanDto {
    pub files: Vec<ReferenceFileDto>,
    /// More eligible files existed than [`MAX_SCAN_FILES`].
    pub truncated: bool,
    /// Entries left out: symlinks, oversized / unreadable files, folders deeper than the limit,
    /// missing roots and the files past the cap.
    pub skipped_count: usize,
    /// Display paths of the skipped entries (capped, for the "已跳过" notice).
    pub skipped: Vec<String>,
}

/// One file to copy into the ACP sandbox: `relative_path` is where it lands below `ref/`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxEntry {
    pub ref_id: String,
    pub source_path: String,
    pub relative_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxFileDto {
    pub ref_id: String,
    pub relative_path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxDto {
    /// Canonical `…/Sumink-ACP/docs/p<pid>/<doc-hash>/ref` — the `sandboxDir` handed to ACP.
    pub sandbox_dir: String,
    pub files: Vec<SandboxFileDto>,
    /// Entries rejected (bad relative path, symlink, missing, oversized, over the total budget).
    pub skipped: Vec<String>,
    pub total_bytes: u64,
}

const MAX_SKIPPED_LISTED: usize = 50;

// MARK: - Kinds and hashing

/// `"pdf" | "markdown" | "text"` for an allowed reference extension (case-insensitive).
pub fn reference_kind(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "pdf" => Some("pdf"),
        "md" | "markdown" => Some("markdown"),
        "txt" | "tex" => Some("text"),
        _ => None,
    }
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// Streams the file through SHA-256 (no whole-file buffer).
pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("无法读取「{}」：{e}", file_name(path)))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("无法读取「{}」：{e}", file_name(path)))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

/// A regular, non-symlink file within the per-file size limit; returns its size.
fn checked_regular_file(path: &Path, max_bytes: u64) -> Result<u64, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("无法访问「{}」：{e}", file_name(path)))?;
    if meta.file_type().is_symlink() {
        return Err(format!("「{}」是符号链接，已拒绝读取", file_name(path)));
    }
    if !meta.is_file() {
        return Err(format!("「{}」不是普通文件", file_name(path)));
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "「{}」超过 {} MB 上限",
            file_name(path),
            max_bytes / (1024 * 1024)
        ));
    }
    Ok(meta.len())
}

/// Metadata + SHA-256 of one reference file (rejects symlinks, other extensions, > 50 MB).
pub fn describe_reference_file(path: &Path) -> Result<ReferenceFileDto, String> {
    let kind = reference_kind(path)
        .ok_or_else(|| format!("「{}」不是支持的参考资料类型", file_name(path)))?;
    let size = checked_regular_file(path, MAX_REFERENCE_BYTES)?;
    Ok(ReferenceFileDto {
        path: path.to_string_lossy().into_owned(),
        name: file_name(path),
        kind: kind.to_owned(),
        size,
        sha256: sha256_file(path)?,
        relative_path: None,
        root_path: None,
    })
}

// MARK: - Scanning

fn is_ignored_name(name: &str) -> bool {
    name.starts_with('.') || IGNORED_DIRS.contains(&name)
}

struct Scan {
    out: ReferenceScanDto,
    seen: HashSet<PathBuf>,
}

impl Scan {
    fn skip(&mut self, path: &Path) {
        self.out.skipped_count += 1;
        if self.out.skipped.len() < MAX_SKIPPED_LISTED {
            self.out.skipped.push(path.to_string_lossy().into_owned());
        }
    }

    fn full(&self) -> bool {
        self.out.files.len() >= MAX_SCAN_FILES
    }

    /// Adds one candidate file (already known to have an allowed extension).
    fn add_file(&mut self, path: &Path, root: Option<&Path>) {
        let key = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if self.seen.contains(&key) {
            return;
        }
        if self.full() {
            self.out.truncated = true;
            self.skip(path);
            return;
        }
        match describe_reference_file(path) {
            Ok(mut dto) => {
                if let Some(root) = root {
                    dto.relative_path = path.strip_prefix(root).ok().map(slash_path);
                    dto.root_path = Some(root.to_string_lossy().into_owned());
                }
                self.seen.insert(key);
                self.out.files.push(dto);
            }
            Err(_) => self.skip(path),
        }
    }

    /// Depth-first, name-sorted walk; `depth` counts folders below the root (root = 0).
    fn walk(&mut self, root: &Path, dir: &Path, depth: usize) {
        let mut entries: Vec<_> = match fs::read_dir(dir) {
            Ok(rd) => rd.filter_map(|e| e.ok()).collect(),
            Err(_) => {
                self.skip(dir);
                return;
            }
        };
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if self.out.truncated {
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_ignored_name(&name) {
                continue;
            }
            let path = entry.path();
            // `DirEntry::file_type` does not follow symlinks.
            let Ok(file_type) = entry.file_type() else {
                self.skip(&path);
                continue;
            };
            if file_type.is_symlink() {
                if reference_kind(&path).is_some() || path.is_dir() {
                    self.skip(&path);
                }
                continue;
            }
            if file_type.is_dir() {
                if depth >= MAX_SCAN_DEPTH {
                    self.skip(&path);
                } else {
                    self.walk(root, &path, depth + 1);
                }
            } else if file_type.is_file() && reference_kind(&path).is_some() {
                self.add_file(&path, Some(root));
            }
        }
    }
}

/// Scans user-picked files and folders with the hard limits of this module. Never follows a
/// symlink (a symlinked root is skipped too); hidden entries, `.git` and `node_modules` are ignored.
pub fn scan_reference_sources(roots: &[PathBuf]) -> ReferenceScanDto {
    let mut scan = Scan {
        out: ReferenceScanDto::default(),
        seen: HashSet::new(),
    };
    for root in roots {
        if scan.out.truncated {
            scan.skip(root);
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(root) else {
            scan.skip(root);
            continue;
        };
        if meta.file_type().is_symlink() {
            scan.skip(root);
        } else if meta.is_dir() {
            scan.walk(root, root, 0);
        } else if meta.is_file() && reference_kind(root).is_some() {
            scan.add_file(root, None);
        } else {
            scan.skip(root);
        }
    }
    scan.out
}

/// Reads one reference file (regular, non-symlink, allowed extension, ≤ `max_bytes` capped at 50 MB).
pub fn read_reference_bytes(path: &Path, max_bytes: Option<u64>) -> Result<Vec<u8>, String> {
    if reference_kind(path).is_none() {
        return Err(format!("「{}」不是支持的参考资料类型", file_name(path)));
    }
    let limit = max_bytes
        .unwrap_or(MAX_REFERENCE_BYTES)
        .min(MAX_REFERENCE_BYTES);
    checked_regular_file(path, limit)?;
    let bytes = fs::read(path).map_err(|e| format!("无法读取「{}」：{e}", file_name(path)))?;
    if bytes.len() as u64 > limit {
        // Grew between the check and the read.
        return Err(format!("「{}」超过大小上限", file_name(path)));
    }
    Ok(bytes)
}

/// Picture extensions a native drop may read (lower-case, no dot).
pub const IMAGE_EXTENSIONS: [&str; 11] = [
    "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "avif", "tif", "tiff",
];
pub const MAX_IMAGE_BYTES: u64 = 25 * 1024 * 1024;

/// `true` for an allowed picture extension (case-insensitive).
pub fn is_image_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| IMAGE_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

/// Reads one dropped picture (regular, non-symlink, picture extension, ≤ `max_bytes` capped at 25 MB).
pub fn read_image_bytes(path: &Path, max_bytes: Option<u64>) -> Result<Vec<u8>, String> {
    if !is_image_path(path) {
        return Err(format!("「{}」不是支持的图片类型", file_name(path)));
    }
    let limit = max_bytes.unwrap_or(MAX_IMAGE_BYTES).min(MAX_IMAGE_BYTES);
    checked_regular_file(path, limit)?;
    let bytes = fs::read(path).map_err(|e| format!("无法读取「{}」：{e}", file_name(path)))?;
    if bytes.len() as u64 > limit {
        return Err(format!("「{}」超过大小上限", file_name(path)));
    }
    Ok(bytes)
}

// MARK: - Board naming

/// File name without its extension; a blank stem becomes 「未命名」.
fn clean_stem(stem: &str) -> String {
    let cleaned: String = stem
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "未命名".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// `<stem>.sumink` with path-unsafe characters replaced (no collision check).
pub fn board_file_name(stem: &str) -> String {
    format!("{}.sumink", clean_stem(stem))
}

/// `<stem>.sumink` in `dir`, falling back to `<stem> (2).sumink`, `<stem> (3).sumink`, … while a
/// file of that name exists. `ref_ext` (e.g. `"pdf"`) is stripped from `ref_stem` when the caller
/// passed a whole file name.
pub fn suggest_board_name(dir: &Path, ref_stem: &str, ref_ext: Option<&str>) -> String {
    let mut stem = ref_stem.trim().to_owned();
    if let Some(ext) = ref_ext.map(|e| e.trim_start_matches('.')).filter(|e| !e.is_empty()) {
        let suffix = format!(".{}", ext.to_ascii_lowercase());
        if stem.to_ascii_lowercase().ends_with(&suffix) {
            stem.truncate(stem.len() - suffix.len());
        }
    }
    let stem = clean_stem(&stem);
    let taken = |name: &str| fs::symlink_metadata(dir.join(name)).is_ok();
    let first = format!("{stem}.sumink");
    if !taken(&first) {
        return first;
    }
    (2..)
        .map(|n| format!("{stem} ({n}).sumink"))
        .find(|name| !taken(name))
        .expect("an unused name exists")
}

// MARK: - Relative paths

fn slash_path(path: &Path) -> String {
    path.components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

/// Lexically removes `.` and resolves `..` (never touches the file system, never follows links).
fn normalize_lexically(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `target` relative to the folder holding `board_path`, `/`-separated (`refs/a.pdf`,
/// `../papers/a.pdf`); `None` when either path is relative or they share no root (other drive).
pub fn compute_relative_path(board_path: &Path, target_path: &Path) -> Option<String> {
    if !board_path.is_absolute() || !target_path.is_absolute() {
        return None;
    }
    let base = normalize_lexically(board_path.parent()?);
    let target = normalize_lexically(target_path);
    let base: Vec<_> = base.components().collect();
    let target: Vec<_> = target.components().collect();
    // Different prefixes (Windows drives / UNC shares) cannot be expressed relatively.
    if base.first() != target.first() {
        return None;
    }
    let common = base
        .iter()
        .zip(target.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let mut parts: Vec<String> = Vec::new();
    for _ in common..base.len() {
        parts.push("..".into());
    }
    for c in &target[common..] {
        parts.push(c.as_os_str().to_string_lossy().into_owned());
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

fn exists_without_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| !m.file_type().is_symlink() && (m.is_file() || m.is_dir()))
}

/// Locates a reference recorded in a board: `rel_path` (relative to the board's folder) first,
/// then `abs_path`. Returns the first that exists as a regular file / folder (symlinks are not
/// accepted). Finding a path does **not** authorize it — the frontend decides that.
pub fn resolve_reference_path(
    board_path: Option<&Path>,
    rel_path: Option<&str>,
    abs_path: Option<&str>,
) -> Option<String> {
    if let (Some(board), Some(rel)) = (board_path, rel_path.filter(|r| !r.trim().is_empty())) {
        let rel = Path::new(rel);
        if !rel.is_absolute() && board.is_absolute() {
            if let Some(dir) = board.parent() {
                let candidate = normalize_lexically(&dir.join(rel));
                if exists_without_symlink(&candidate) {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
    }
    let abs = PathBuf::from(abs_path.filter(|a| !a.trim().is_empty())?);
    (abs.is_absolute() && exists_without_symlink(&abs)).then(|| abs.to_string_lossy().into_owned())
}

// MARK: - ACP sandbox

/// `$TMPDIR/Sumink-ACP/docs` — every document sandbox lives below it, those of other running
/// Sumink processes included. Never delete it: see [`process_sandbox_root`].
pub fn sandbox_root() -> PathBuf {
    std::env::temp_dir().join("Sumink-ACP").join("docs")
}

/// `$TMPDIR/Sumink-ACP/docs/p<pid>` — this process's own part of [`sandbox_root`]. Two windows of
/// the app opened as separate processes may work on the same document; neither may delete copies an
/// agent of the other is reading.
pub fn process_sandbox_root() -> PathBuf {
    sandbox_root().join(format!("p{}", std::process::id()))
}

/// Keeps `[A-Za-z0-9_-]`, at most 64 characters; `None` when nothing usable remains.
pub fn sanitize_doc_hash(doc_hash: &str) -> Option<String> {
    let s: String = doc_hash
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect();
    (!s.is_empty() && s.chars().any(|c| c.is_ascii_alphanumeric())).then_some(s)
}

/// A relative path made only of normal components (no `..`, `.`, root, drive prefix, hidden
/// segments) with an allowed reference extension.
pub fn safe_relative_path(raw: &str) -> Option<PathBuf> {
    let raw = raw.replace('\\', "/");
    if raw.is_empty() || raw.starts_with('/') || raw.contains('\0') {
        return None;
    }
    let mut out = PathBuf::new();
    for segment in raw.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.starts_with('.')
            || segment.contains(':')
        {
            return None;
        }
        out.push(segment);
    }
    if out
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return None;
    }
    reference_kind(&out)?;
    Some(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    version: u32,
    doc_hash: &'a str,
    note: &'static str,
    files: &'a [SandboxFileDto],
}

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{nanos}", std::process::id())
}

/// Whether `dir` already holds exactly this copy (same `manifest.json`, every file in place).
fn holds_same_copy(dir: &Path, manifest: &[u8], files: &[SandboxFileDto]) -> bool {
    fs::read(dir.join("manifest.json")).is_ok_and(|old| old == manifest)
        && files.iter().all(|f| {
            fs::symlink_metadata(dir.join(&f.relative_path))
                .is_ok_and(|m| m.is_file() && m.len() == f.size)
        })
}

/// Atomically (re)builds `<root>/<doc-hash>/ref/`: files are copied into a fresh staging folder
/// together with `manifest.json`, then swapped in with a rename. A folder that already holds the
/// same copy stays untouched: an agent answering an earlier question may be reading it. Bad entries
/// are skipped (listed in `skipped`), as are entries that would push the copy over
/// [`MAX_SANDBOX_BYTES`].
pub fn prepare_acp_sandbox_in(
    root: &Path,
    doc_hash: &str,
    entries: &[SandboxEntry],
) -> Result<SandboxDto, String> {
    let hash = sanitize_doc_hash(doc_hash).ok_or("文档标识无效，无法准备参考资料沙箱")?;
    let doc_dir = root.join(&hash);
    fs::create_dir_all(&doc_dir).map_err(|e| format!("无法创建参考资料沙箱：{e}"))?;
    let staging = doc_dir.join(format!(".ref-staging-{}", unique_suffix()));
    let result = (|| {
        fs::create_dir_all(&staging).map_err(|e| format!("无法创建参考资料沙箱：{e}"))?;
        let mut files = Vec::new();
        let mut skipped = Vec::new();
        let mut total = 0u64;
        let mut used = HashSet::new();
        for entry in entries {
            let label = || format!("{} ({})", entry.relative_path, entry.ref_id);
            let Some(rel) = safe_relative_path(&entry.relative_path) else {
                skipped.push(label());
                continue;
            };
            let key = slash_path(&rel).to_lowercase();
            if !used.insert(key) {
                skipped.push(label());
                continue;
            }
            let source = Path::new(&entry.source_path);
            if !source.is_absolute() || reference_kind(source).is_none() {
                skipped.push(label());
                continue;
            }
            let Ok(size) = checked_regular_file(source, MAX_REFERENCE_BYTES) else {
                skipped.push(label());
                continue;
            };
            if total + size > MAX_SANDBOX_BYTES {
                skipped.push(label());
                continue;
            }
            let bytes = match fs::read(source) {
                Ok(b) if b.len() as u64 == size => b,
                _ => {
                    skipped.push(label());
                    continue;
                }
            };
            let dest = staging.join(&rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("无法写入参考资料沙箱：{e}"))?;
            }
            fs::write(&dest, &bytes).map_err(|e| format!("无法写入参考资料沙箱：{e}"))?;
            if let Ok(meta) = fs::metadata(&dest) {
                let mut perms = meta.permissions();
                perms.set_readonly(true);
                let _ = fs::set_permissions(&dest, perms);
            }
            total += size;
            files.push(SandboxFileDto {
                ref_id: entry.ref_id.clone(),
                relative_path: slash_path(&rel),
                size,
                sha256: sha256_bytes(&bytes),
            });
        }
        let manifest = Manifest {
            version: 1,
            doc_hash: &hash,
            note: "Sumink 参考资料只读副本。文件按 refId 索引；请勿修改。",
            files: &files,
        };
        let json = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        let target = doc_dir.join("ref");
        if holds_same_copy(&target, &json, &files) {
            remove_tree(&staging);
        } else {
            fs::write(staging.join("manifest.json"), json)
                .map_err(|e| format!("无法写入参考资料沙箱：{e}"))?;
            if fs::symlink_metadata(&target).is_ok() {
                let old = doc_dir.join(format!(".ref-old-{}", unique_suffix()));
                fs::rename(&target, &old).map_err(|e| format!("无法替换参考资料沙箱：{e}"))?;
                remove_tree(&old);
            }
            fs::rename(&staging, &target).map_err(|e| format!("无法替换参考资料沙箱：{e}"))?;
        }
        let sandbox_dir = fs::canonicalize(&target).unwrap_or(target);
        Ok(SandboxDto {
            sandbox_dir: sandbox_dir.to_string_lossy().into_owned(),
            files,
            skipped,
            total_bytes: total,
        })
    })();
    if result.is_err() {
        remove_tree(&staging);
    }
    result
}

/// Deletes a tree whose files may be read-only (Windows refuses to delete read-only files).
fn remove_tree(path: &Path) {
    if fs::remove_dir_all(path).is_ok() || fs::symlink_metadata(path).is_err() {
        return;
    }
    fn writable(path: &Path) {
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return;
            }
            #[allow(clippy::permissions_set_readonly_false)]
            {
                let mut perms = meta.permissions();
                perms.set_readonly(false);
                let _ = fs::set_permissions(path, perms);
            }
            if meta.is_dir() {
                if let Ok(rd) = fs::read_dir(path) {
                    for e in rd.flatten() {
                        writable(&e.path());
                    }
                }
            }
        }
    }
    writable(path);
    let _ = fs::remove_dir_all(path);
}

/// Removes `<root>/<doc-hash>/` entirely; idempotent.
pub fn cleanup_acp_sandbox_in(root: &Path, doc_hash: &str) -> Result<(), String> {
    let hash = sanitize_doc_hash(doc_hash).ok_or("文档标识无效")?;
    let dir = root.join(hash);
    if fs::symlink_metadata(&dir).is_ok() {
        remove_tree(&dir);
    }
    Ok(())
}

/// Removes every document sandbox below `root` (app exit, with [`process_sandbox_root`]).
pub fn cleanup_all_sandboxes_in(root: &Path) {
    if fs::symlink_metadata(root).is_ok() {
        remove_tree(root);
    }
}

pub fn prepare_acp_sandbox(doc_hash: &str, entries: &[SandboxEntry]) -> Result<SandboxDto, String> {
    prepare_acp_sandbox_in(&process_sandbox_root(), doc_hash, entries)
}

pub fn cleanup_acp_sandbox(doc_hash: &str) -> Result<(), String> {
    cleanup_acp_sandbox_in(&process_sandbox_root(), doc_hash)
}

// MARK: - Reveal

/// Shows `path` in Finder / Explorer / the Linux file manager.
#[cfg(desktop)]
pub fn reveal_in_folder(path: &Path) -> Result<(), String> {
    use std::process::Command;
    if fs::symlink_metadata(path).is_err() {
        return Err(format!("找不到「{}」", file_name(path)));
    }
    let status = if cfg!(target_os = "macos") {
        Command::new("open").arg("-R").arg(path).status()
    } else if cfg!(target_os = "windows") {
        let mut arg = std::ffi::OsString::from("/select,");
        arg.push(path.as_os_str());
        // Explorer exits with 1 even on success; only a spawn failure is an error.
        return Command::new("explorer")
            .arg(arg)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法打开文件夹：{e}"));
    } else {
        let dir = if path.is_dir() {
            path.to_path_buf()
        } else {
            path.parent().map(Path::to_path_buf).unwrap_or_default()
        };
        Command::new("xdg-open").arg(dir).status()
    };
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("无法打开文件夹（{s}）")),
        Err(e) => Err(format!("无法打开文件夹：{e}")),
    }
}
