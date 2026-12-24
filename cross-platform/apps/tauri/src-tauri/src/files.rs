//! File I/O for the IPC commands: plain path helpers (unit-tested without a runtime), native
//! open/save dialogs (`tauri-plugin-dialog`), and native vector-PDF export via `sumink-core`.

use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
#[cfg(desktop)]
use tauri::Manager;
use tauri::Runtime;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};

/// `{ path, name, content }` (contract `NativeFile`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NativeFile {
    pub path: String,
    pub name: String,
    pub content: String,
}

/// `{ path, name, sha256? }` (contract `SavedFile`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SavedFile {
    pub path: String,
    pub name: String,
    /// Digest of what was written, for transcripts only ([`save_sibling_markdown`]): handed back
    /// with the next conversion it proves that nobody edited the file since.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

impl SavedFile {
    fn new(path: &Path) -> Self {
        Self {
            path: path.to_string_lossy().into_owned(),
            name: file_name(path),
            sha256: None,
        }
    }
}

/// What [`save_sibling_markdown`] has to know to never overwrite a file that is not its own.
#[derive(Debug, Clone, Default)]
pub struct SiblingMarkdownOptions {
    /// Files never written to, whatever else is asked: the attached references.
    pub avoid_paths: Vec<PathBuf>,
    /// The transcript the last conversion of this board wrote, with the `sha256` it returned.
    pub previous_path: Option<PathBuf>,
    pub previous_sha256: Option<String>,
    /// The user agreed to replace `<stem>.md`.
    pub overwrite: bool,
}

/// Contract `PdfExportOptions`: every field optional; missing ones keep
/// [`sumink_core::PdfLayoutOptions::default`] (A4 portrait, margin 36, min width 720, padding 8).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PdfExportOptions {
    #[serde(default)]
    pub overlay_images: Vec<sumink_core::BoardImage>,
    pub page_width: Option<f64>,
    pub page_height: Option<f64>,
    pub margin: Option<f64>,
    pub min_width: Option<f64>,
    pub padding: Option<f64>,
    pub title: Option<String>,
}

impl From<PdfExportOptions> for sumink_core::PdfLayoutOptions {
    fn from(o: PdfExportOptions) -> Self {
        let d = sumink_core::PdfLayoutOptions::default();
        sumink_core::PdfLayoutOptions {
            title: o.title,
            page_size: sumink_core::Size {
                width: o.page_width.unwrap_or(d.page_size.width),
                height: o.page_height.unwrap_or(d.page_size.height),
            },
            margin: o.margin.unwrap_or(d.margin),
            min_width: o.min_width.unwrap_or(d.min_width),
            padding: o.padding.unwrap_or(d.padding),
            overlay_images: o.overlay_images,
        }
    }
}

// MARK: - Path helpers

pub fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// `foo/bar.sumink` → `foo/bar.md` (the global-conversion transcript lives next to the board).
pub fn sibling_markdown_path(board_path: &Path) -> PathBuf {
    board_path.with_extension("md")
}

/// Appends the filter's first extension unless the name already ends in one of the filter's, e.g. a
/// Linux save dialog where the user typed `笔记`. What follows another dot is part of the name:
/// `笔记.v2` becomes `笔记.v2.sumink`.
pub fn ensure_extension(path: PathBuf, extensions: &[String]) -> PathBuf {
    let bare = |ext: &str| ext.trim_start_matches('.').to_owned();
    let Some(first) = extensions
        .first()
        .map(|e| bare(e))
        .filter(|e| !e.is_empty())
    else {
        return path;
    };
    let known = path
        .extension()
        .is_some_and(|own| extensions.iter().any(|e| own.eq_ignore_ascii_case(bare(e))));
    if known {
        return path;
    }
    let mut name = path.into_os_string();
    name.push(".");
    name.push(first);
    name.into()
}

/// The file a save panel's answer stands for. The panel only asked about replacing `chosen`: when
/// the extension added here leads to another file that exists, nothing is written.
fn save_target(chosen: PathBuf, extensions: &[String]) -> Result<PathBuf, String> {
    let target = ensure_extension(chosen.clone(), extensions);
    if target != chosen && fs::symlink_metadata(&target).is_ok() {
        return Err(format!(
            "「{}」已存在，请换一个名字，或在存储面板里直接选择它",
            file_name(&target)
        ));
    }
    Ok(target)
}

/// Board file extensions, primary first. `.inkboard` is the legacy (pre-rename) extension and is
/// still opened for backward compatibility.
pub const BOARD_EXTENSIONS: [&str; 2] = ["sumink", "inkboard"];

/// True for a path that names a `.sumink` (or legacy `.inkboard`) file (case-insensitive extension).
pub fn is_board_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| BOARD_EXTENSIONS.iter().any(|b| e.eq_ignore_ascii_case(b)))
}

// MARK: - Read / write

pub fn read_text_file(path: &Path) -> Result<NativeFile, String> {
    let content =
        fs::read_to_string(path).map_err(|e| format!("无法读取「{}」：{e}", file_name(path)))?;
    Ok(NativeFile {
        path: path.to_string_lossy().into_owned(),
        name: file_name(path),
        content,
    })
}

/// Per-process counter that keeps concurrent writes to the same target on distinct temp files.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Hidden, unique temporary sibling of `path` (`.{name}.{pid}-{seq}.sumink-tmp`).
fn temp_sibling(dir: &Path, path: &Path) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(
        ".{}.{}-{seq}.sumink-tmp",
        file_name(path),
        std::process::id()
    ))
}

fn parent_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

/// The file a write to `path` must replace: the end of the chain when `path` is a symlink, which
/// may not exist yet, else `path` itself.
fn write_target(path: &Path) -> std::io::Result<PathBuf> {
    const MAX_LINKS: usize = 40;
    let mut target = path.to_path_buf();
    for _ in 0..MAX_LINKS {
        if !fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink()) {
            return Ok(target);
        }
        if let Ok(real) = fs::canonicalize(&target) {
            return Ok(real);
        }
        let link = fs::read_link(&target)?;
        target = parent_dir(&target).join(link);
    }
    Err(std::io::Error::other("符号链接层数过多"))
}

/// Writes through a hidden temporary sibling and renames it over the target, so a crash or full
/// disk never leaves a half-written board behind. Every call uses its own temp file, so an
/// autosave and a manual save racing on the same board can never clobber each other's bytes.
/// A symlink stays one (the file it points at is replaced) and an existing file keeps its
/// permissions.
pub fn write_bytes_file(path: &Path, bytes: &[u8]) -> Result<SavedFile, String> {
    let fail = |e: std::io::Error| format!("无法写入「{}」：{e}", file_name(path));
    let target = write_target(path).map_err(fail)?;
    let tmp = temp_sibling(parent_dir(&target), &target);
    let result = (|| {
        let mut file = fs::File::create(&tmp)?;
        // Before the content, so a private file is never readable by others for a moment. Windows
        // only has the read-only flag, and refuses to replace such a file anyway.
        #[cfg(unix)]
        if let Ok(meta) = fs::metadata(&target) {
            let _ = file.set_permissions(meta.permissions());
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, &target)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(fail(e));
    }
    Ok(SavedFile::new(path))
}

pub fn write_text_file(path: &Path, content: &str) -> Result<SavedFile, String> {
    write_bytes_file(path, content.as_bytes())
}

/// One spelling per file: canonical when it exists, else its canonical folder plus its name.
fn file_identity(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| {
        let dir = fs::canonicalize(parent_dir(path)).unwrap_or_else(|_| parent_dir(path).into());
        let name = path.file_name().unwrap_or_default();
        // The default file systems there ignore case.
        if cfg!(any(target_os = "macos", windows)) {
            dir.join(name.to_string_lossy().to_lowercase())
        } else {
            dir.join(name)
        }
    })
}

/// `<stem>.md`, `<stem>（转写）.md`, `<stem>（转写 2）.md`, … next to the board.
fn transcript_names(board_path: &Path) -> impl Iterator<Item = PathBuf> {
    let first = sibling_markdown_path(board_path);
    let stem = board_path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let dir = board_path.with_file_name("");
    let numbered = (1..1000).map(move |n| match n {
        1 => dir.join(format!("{stem}（转写）.md")),
        n => dir.join(format!("{stem}（转写 {n}）.md")),
    });
    std::iter::once(first).chain(numbered)
}

/// The last transcript, if it is still exactly what the last conversion wrote next to this board.
fn unmodified_transcript<'a>(
    board_path: &Path,
    options: &'a SiblingMarkdownOptions,
) -> Option<&'a Path> {
    let previous = options.previous_path.as_deref()?;
    let expected = options.previous_sha256.as_deref()?.trim();
    let real = fs::canonicalize(previous).ok()?;
    let same_dir = real.parent()? == fs::canonicalize(parent_dir(board_path)).ok()?;
    let markdown = previous
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    let ours = same_dir
        && markdown
        && real.is_file()
        && crate::references::sha256_file(&real).is_ok_and(|s| s.eq_ignore_ascii_case(expected));
    ours.then_some(previous)
}

/// Writes a board's transcript next to it without ever replacing a file that is not its own.
///
/// The last transcript is updated in place while nobody edited it. Otherwise it goes to
/// `<stem>.md`, or to the first free `<stem>（转写 n）.md` when that name belongs to somebody else;
/// `overwrite` allows replacing `<stem>.md`. Nothing ever replaces one of `avoid_paths`.
pub fn save_sibling_markdown(
    board_path: &Path,
    content: &str,
    options: &SiblingMarkdownOptions,
) -> Result<SavedFile, String> {
    if board_path.as_os_str().is_empty() {
        return Err("文稿尚未存储，无法确定 Markdown 的位置".into());
    }
    let avoid: HashSet<_> = options
        .avoid_paths
        .iter()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| file_identity(p))
        .collect();
    let avoided = |path: &Path| avoid.contains(&file_identity(path));
    let write = |path: &Path| {
        let mut saved = write_text_file(path, content)?;
        saved.sha256 = Some(crate::references::sha256_bytes(content.as_bytes()));
        Ok(saved)
    };

    if let Some(previous) = unmodified_transcript(board_path, options).filter(|p| !avoided(p)) {
        return write(previous);
    }
    let first = sibling_markdown_path(board_path);
    if options.overwrite && !avoided(&first) {
        return write(&first);
    }
    for path in transcript_names(board_path) {
        if avoided(&path) {
            continue;
        }
        // Creating the file claims the name: one that appeared a moment ago is not replaced.
        match fs::File::create_new(&path) {
            Ok(_) => {
                return write(&path).inspect_err(|_| {
                    let _ = fs::remove_file(&path);
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("无法写入「{}」：{e}", file_name(&path))),
        }
    }
    Err(format!("「{}」旁边的转写文件过多", file_name(board_path)))
}

// MARK: - PDF

/// Board JSON (`.sumink` file format) → vector PDF 1.4 bytes; `None` for an empty board.
pub fn export_pdf_native(
    board_json: &str,
    options: Option<PdfExportOptions>,
) -> Result<Option<Vec<u8>>, String> {
    let board = sumink_core::decode_json(board_json).map_err(|e| format!("文稿格式无效：{e}"))?;
    Ok(sumink_core::export_pdf(
        &board,
        options.unwrap_or_default().into(),
    ))
}

// MARK: - Dialogs

fn into_path(file: FilePath) -> Result<PathBuf, String> {
    file.into_path()
        .map_err(|e| format!("无法使用所选文件：{e}"))
}

fn filter_refs(extensions: &[String]) -> Vec<&str> {
    extensions
        .iter()
        .map(|e| e.trim_start_matches('.'))
        .collect()
}

fn file_dialog<R: Runtime>(app: &tauri::AppHandle<R>) -> FileDialogBuilder<R> {
    let dialog = app.dialog().file();
    #[cfg(desktop)]
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
        return dialog.set_parent(&window);
    }
    dialog
}

/// Native open panel for `.sumink` (and legacy `.inkboard`) files; `None` when cancelled.
pub async fn open_board_dialog<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<Option<NativeFile>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = file_dialog(app).add_filter("Sumink", &["sumink", "inkboard"]);
    dialog.pick_file(move |file| {
        let _ = tx.send(file);
    });
    match rx.await.map_err(|_| "打开面板已关闭".to_string())? {
        None => Ok(None),
        Some(file) => read_text_file(&into_path(file)?).map(Some),
    }
}

/// Native save panel; `None` when cancelled.
pub async fn save_dialog<R: Runtime>(
    app: &tauri::AppHandle<R>,
    suggested_name: &str,
    filter_name: &str,
    extensions: &[String],
) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = file_dialog(app).set_file_name(suggested_name);
    if !extensions.is_empty() {
        dialog = dialog.add_filter(filter_name, &filter_refs(extensions));
    }
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    match rx.await.map_err(|_| "存储面板已关闭".to_string())? {
        None => Ok(None),
        Some(file) => save_target(into_path(file)?, extensions).map(Some),
    }
}

// MARK: - Reference dialogs

/// Native multi-select panel for reference files (`.pdf` / `.md` / `.markdown` / `.txt` / `.tex`).
/// Each pick is described with size + SHA-256; files that fail the safety checks (symlink, > 50 MB)
/// are dropped and counted. Empty when cancelled.
pub async fn pick_reference_files<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<crate::references::ReferenceScanDto, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dialog = file_dialog(app).add_filter("参考资料", &crate::references::REFERENCE_EXTENSIONS);
    dialog.pick_files(move |files| {
        let _ = tx.send(files);
    });
    let picked = rx.await.map_err(|_| "打开面板已关闭".to_string())?;
    let paths = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .collect::<Vec<_>>();
    tauri::async_runtime::spawn_blocking(move || {
        crate::references::scan_reference_sources(&paths)
    })
    .await
    .map_err(|e| format!("内部错误：{e}"))
}

/// Native folder panel (desktop only); `None` when cancelled.
#[cfg(desktop)]
pub async fn pick_reference_folder<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<Option<crate::references::ReferenceFolderDto>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    file_dialog(app).pick_folder(move |folder| {
        let _ = tx.send(folder);
    });
    match rx.await.map_err(|_| "打开面板已关闭".to_string())? {
        None => Ok(None),
        Some(folder) => {
            let path = into_path(folder)?;
            Ok(Some(crate::references::ReferenceFolderDto {
                name: file_name(&path),
                path: path.to_string_lossy().into_owned(),
            }))
        }
    }
}

/// Save panel opened in `suggested_dir` with a collision-free `<stem>.sumink` name
/// ([`crate::references::suggest_board_name`]); the chosen file is written at once. `None` when
/// cancelled.
pub async fn create_board_file<R: Runtime>(
    app: &tauri::AppHandle<R>,
    suggested_dir: Option<String>,
    suggested_name: &str,
    content: String,
) -> Result<Option<SavedFile>, String> {
    let stem = Path::new(suggested_name.trim())
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let dir = suggested_dir
        .filter(|d| !d.trim().is_empty())
        .map(PathBuf::from)
        .filter(|d| d.is_absolute() && d.is_dir());
    let name = match &dir {
        Some(d) => crate::references::suggest_board_name(d, &stem, None),
        None => crate::references::board_file_name(&stem),
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = file_dialog(app)
        .set_file_name(&name)
        .add_filter("Sumink", &["sumink"]);
    if let Some(d) = &dir {
        dialog = dialog.set_directory(d);
    }
    dialog.save_file(move |file| {
        let _ = tx.send(file);
    });
    let Some(file) = rx.await.map_err(|_| "存储面板已关闭".to_string())? else {
        return Ok(None);
    };
    let target = save_target(into_path(file)?, &["sumink".to_string()])?;
    tauri::async_runtime::spawn_blocking(move || write_text_file(&target, &content).map(Some))
        .await
        .map_err(|e| format!("内部错误：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sumink-desktop-test-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sibling_markdown_paths() {
        assert_eq!(
            sibling_markdown_path(Path::new("foo/bar.sumink")),
            PathBuf::from("foo/bar.md")
        );
        assert_eq!(
            sibling_markdown_path(Path::new("/Users/me/笔记/多元统计分析.sumink")),
            PathBuf::from("/Users/me/笔记/多元统计分析.md")
        );
        assert_eq!(
            sibling_markdown_path(Path::new("a/b.c/指数函数 线性组合.v2.sumink")),
            PathBuf::from("a/b.c/指数函数 线性组合.v2.md")
        );
        // Legacy `.inkboard` boards keep their transcript next to them too.
        assert_eq!(
            sibling_markdown_path(Path::new("/Users/me/笔记/旧白板.inkboard")),
            PathBuf::from("/Users/me/笔记/旧白板.md")
        );
        assert_eq!(
            sibling_markdown_path(Path::new("无扩展名")),
            PathBuf::from("无扩展名.md")
        );
    }

    #[test]
    fn extension_and_board_detection() {
        let exts = vec!["sumink".to_string()];
        assert_eq!(
            ensure_extension(PathBuf::from("/t/笔记"), &exts),
            PathBuf::from("/t/笔记.sumink")
        );
        assert_eq!(
            ensure_extension(PathBuf::from("/t/a.sumink"), &exts),
            PathBuf::from("/t/a.sumink")
        );
        assert_eq!(
            ensure_extension(PathBuf::from("/t/a"), &[]),
            PathBuf::from("/t/a")
        );
        // A dot in the name is not an extension of ours, and nothing of the name gets lost.
        let boards = vec!["sumink".to_string(), ".inkboard".to_string()];
        for (chosen, expected) in [
            ("/t/笔记.v2", "/t/笔记.v2.sumink"),
            ("/t/2026.12.24 讲义", "/t/2026.12.24 讲义.sumink"),
            ("/t/a.SUMINK", "/t/a.SUMINK"),
            ("/t/a.inkboard", "/t/a.inkboard"),
            ("/t/dir.sumink/笔记", "/t/dir.sumink/笔记.sumink"),
        ] {
            assert_eq!(
                ensure_extension(PathBuf::from(chosen), &boards),
                PathBuf::from(expected)
            );
        }
        assert_eq!(
            ensure_extension(PathBuf::from("/t/图.v2"), &[".png".to_string()]),
            PathBuf::from("/t/图.v2.png")
        );
        assert!(is_board_path(Path::new("/x/草稿.sumink")));
        assert!(is_board_path(Path::new("/x/草稿.SUMINK")));
        // Backward compatibility: legacy `.inkboard` boards are still recognised.
        assert!(is_board_path(Path::new("/x/旧草稿.inkboard")));
        assert!(is_board_path(Path::new("/x/旧草稿.INKBOARD")));
        assert!(!is_board_path(Path::new("/x/a.sumink-tmp")));
        assert!(!is_board_path(Path::new("/x/a.md")));
        assert!(!is_board_path(Path::new("--flag")));
    }

    #[test]
    fn write_read_roundtrip_in_nested_chinese_dirs() {
        let dir = scratch("rw").join("嵌套").join("目录");
        fs::create_dir_all(&dir).unwrap();
        let board = dir.join("测试 白板.sumink");
        let saved = write_text_file(&board, "{\"version\":2,\"strokes\":[]}").unwrap();
        assert_eq!(saved.name, "测试 白板.sumink");
        let read = read_text_file(&board).unwrap();
        assert_eq!(read.content, "{\"version\":2,\"strokes\":[]}");
        assert_eq!(read.name, "测试 白板.sumink");

        let md = save_sibling_markdown(&board, "# 标题\n", &Default::default()).unwrap();
        assert_eq!(md.name, "测试 白板.md");
        assert_eq!(
            fs::read_to_string(dir.join("测试 白板.md")).unwrap(),
            "# 标题\n"
        );

        // Overwrite keeps no temp file behind.
        write_bytes_file(&board, b"new").unwrap();
        assert_eq!(fs::read(&board).unwrap(), b"new");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".sumink-tmp"))
            .collect();
        assert!(leftovers.is_empty());

        assert!(read_text_file(&dir.join("缺失.sumink"))
            .unwrap_err()
            .contains("缺失.sumink"));
        assert!(write_text_file(&dir.join("不存在的目录").join("x.md"), "x").is_err());
        assert!(save_sibling_markdown(Path::new(""), "x", &Default::default()).is_err());
        fs::remove_dir_all(scratch("rw")).unwrap();
    }

    #[test]
    fn an_added_extension_never_leads_to_another_existing_file() {
        let dir = scratch("save-target");
        let exts = vec!["sumink".to_string()];
        fs::write(dir.join("笔记.v2.sumink"), "old").unwrap();
        // The panel asked about 「笔记.v2」, not about the file it would end up replacing.
        assert!(save_target(dir.join("笔记.v2"), &exts)
            .unwrap_err()
            .contains("笔记.v2.sumink"));
        assert_eq!(
            save_target(dir.join("笔记.v3"), &exts).unwrap(),
            dir.join("笔记.v3.sumink")
        );
        // Chosen by its full name: the panel did ask.
        assert_eq!(
            save_target(dir.join("笔记.v2.sumink"), &exts).unwrap(),
            dir.join("笔记.v2.sumink")
        );
        fs::remove_dir_all(dir).unwrap();
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn transcript_goes_to_a_free_sibling_and_updates_itself() {
        let dir = scratch("md-fresh");
        let board = dir.join("notes.sumink");
        let first = save_sibling_markdown(&board, "一", &Default::default()).unwrap();
        assert_eq!(first.name, "notes.md");
        assert_eq!(
            first.sha256.as_deref(),
            Some(crate::references::sha256_bytes("一".as_bytes()).as_str())
        );

        // Our own transcript, untouched since: updated in place, again and again.
        let mut last = first;
        for text in ["二", "三"] {
            let options = SiblingMarkdownOptions {
                previous_path: Some(last.path.clone().into()),
                previous_sha256: last.sha256.clone(),
                ..Default::default()
            };
            last = save_sibling_markdown(&board, text, &options).unwrap();
            assert_eq!(last.name, "notes.md");
            assert_eq!(fs::read_to_string(dir.join("notes.md")).unwrap(), text);
        }
        assert_eq!(names(&dir), ["notes.md"]);

        // The user edited it: their version stays, the new transcript gets a name of its own …
        fs::write(dir.join("notes.md"), "三，加上我的批注").unwrap();
        let options = SiblingMarkdownOptions {
            previous_path: Some(last.path.clone().into()),
            previous_sha256: last.sha256.clone(),
            ..Default::default()
        };
        let moved = save_sibling_markdown(&board, "四", &options).unwrap();
        assert_eq!(moved.name, "notes（转写）.md");
        assert_eq!(
            fs::read_to_string(dir.join("notes.md")).unwrap(),
            "三，加上我的批注"
        );
        // … and is the one updated from then on.
        let options = SiblingMarkdownOptions {
            previous_path: Some(moved.path.clone().into()),
            previous_sha256: moved.sha256.map(|s| s.to_uppercase()),
            ..Default::default()
        };
        assert_eq!(
            save_sibling_markdown(&board, "五", &options).unwrap().path,
            moved.path
        );
        assert_eq!(names(&dir), ["notes.md", "notes（转写）.md"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unknown_markdown_is_replaced_only_when_asked() {
        let dir = scratch("md-unknown");
        let board = dir.join("notes.sumink");
        fs::write(dir.join("notes.md"), "my own notes").unwrap();
        let write = |text: &str, options: SiblingMarkdownOptions| {
            save_sibling_markdown(&board, text, &options).unwrap().name
        };
        assert_eq!(write("a", Default::default()), "notes（转写）.md");
        assert_eq!(write("b", Default::default()), "notes（转写 2）.md");
        assert_eq!(write("c", Default::default()), "notes（转写 3）.md");
        // A previous path without its digest, or with a wrong one, proves nothing.
        for sha256 in [None, Some("0".repeat(64)), Some(String::new())] {
            let options = SiblingMarkdownOptions {
                previous_path: Some(dir.join("notes.md")),
                previous_sha256: sha256,
                ..Default::default()
            };
            assert!(write("d", options).starts_with("notes（转写 "));
        }
        assert_eq!(
            fs::read_to_string(dir.join("notes.md")).unwrap(),
            "my own notes"
        );
        assert_eq!(
            fs::read_to_string(dir.join("notes（转写）.md")).unwrap(),
            "a"
        );

        let overwrite = SiblingMarkdownOptions {
            overwrite: true,
            ..Default::default()
        };
        assert_eq!(write("e", overwrite), "notes.md");
        assert_eq!(fs::read_to_string(dir.join("notes.md")).unwrap(), "e");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn attached_references_are_never_written_to() {
        let dir = scratch("md-reference");
        let board = dir.join("notes.sumink");
        let reference = dir.join("notes.md");
        fs::write(&reference, "reference").unwrap();
        let sha256 = Some(crate::references::sha256_bytes(b"reference"));
        // Neither `overwrite` nor a matching digest makes an attached file fair game, and another
        // spelling of its path does not hide it.
        for avoid in [
            reference.clone(),
            dir.join("sub").join("..").join("notes.md"),
        ] {
            fs::create_dir_all(dir.join("sub")).unwrap();
            let options = SiblingMarkdownOptions {
                avoid_paths: vec![PathBuf::new(), avoid],
                previous_path: Some(reference.clone()),
                previous_sha256: sha256.clone(),
                overwrite: true,
            };
            let saved = save_sibling_markdown(&board, "transcript", &options).unwrap();
            assert_eq!(saved.name, "notes（转写）.md");
            assert_eq!(fs::read_to_string(&reference).unwrap(), "reference");
            fs::remove_file(saved.path).unwrap();
        }

        // Attached but missing right now (moved, unmounted): its name is still not taken over.
        fs::remove_file(&reference).unwrap();
        let options = SiblingMarkdownOptions {
            avoid_paths: vec![reference.clone(), dir.join("notes（转写）.md")],
            ..Default::default()
        };
        let saved = save_sibling_markdown(&board, "transcript", &options).unwrap();
        assert_eq!(saved.name, "notes（转写 2）.md");
        assert!(!reference.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_markdown_next_to_the_board_counts_as_its_transcript() {
        let dir = scratch("md-elsewhere");
        let board = dir.join("a").join("notes.sumink");
        fs::create_dir_all(dir.join("a")).unwrap();
        fs::create_dir_all(dir.join("b")).unwrap();
        let sha256 = Some(crate::references::sha256_bytes(b"same"));
        for previous in [
            dir.join("b").join("notes.md"),
            dir.join("a").join("notes.txt"),
        ] {
            fs::write(&previous, "same").unwrap();
            let options = SiblingMarkdownOptions {
                previous_path: Some(previous.clone()),
                previous_sha256: sha256.clone(),
                ..Default::default()
            };
            let saved = save_sibling_markdown(&board, "new", &options).unwrap();
            assert_eq!(saved.name, "notes.md");
            assert_eq!(fs::read_to_string(&previous).unwrap(), "same");
            fs::remove_file(saved.path).unwrap();
        }
        // A folder that cannot be written to is an error, not an endless search for a name.
        assert!(save_sibling_markdown(
            &dir.join("missing").join("x.sumink"),
            "x",
            &Default::default()
        )
        .is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_reference_protects_the_reference() {
        let dir = scratch("md-link");
        let board = dir.join("notes.sumink");
        let reference = dir.join("paper.md");
        fs::write(&reference, "reference").unwrap();
        std::os::unix::fs::symlink(&reference, dir.join("notes.md")).unwrap();
        let options = SiblingMarkdownOptions {
            avoid_paths: vec![reference.clone()],
            overwrite: true,
            ..Default::default()
        };
        let saved = save_sibling_markdown(&board, "transcript", &options).unwrap();
        assert_eq!(saved.name, "notes（转写）.md");
        assert_eq!(fs::read_to_string(&reference).unwrap(), "reference");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn writing_through_a_symlink_keeps_the_link_and_the_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = scratch("write-link");
        fs::create_dir_all(dir.join("vault")).unwrap();
        let real = dir.join("vault").join("真实.sumink");
        fs::write(&real, "old").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        // A chain of two links, the first one relative.
        symlink(&real, dir.join("second.sumink")).unwrap();
        let link = dir.join("link.sumink");
        symlink("second.sumink", &link).unwrap();

        let is_link = |p: &Path| fs::symlink_metadata(p).unwrap().file_type().is_symlink();
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let saved = write_text_file(&link, "new").unwrap();
        assert_eq!(saved.path, link.to_string_lossy());
        assert_eq!(saved.name, "link.sumink");
        assert!(is_link(&link) && is_link(&dir.join("second.sumink")) && !is_link(&real));
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
        assert_eq!(mode(&real), 0o600);
        assert_eq!(names(&dir.join("vault")), ["真实.sumink"]);

        // Plain files keep theirs too, read-only ones included.
        let plain = dir.join("plain.sumink");
        fs::write(&plain, "old").unwrap();
        for bits in [0o640, 0o444] {
            fs::set_permissions(&plain, fs::Permissions::from_mode(bits)).unwrap();
            write_text_file(&plain, "new").unwrap();
            assert_eq!(mode(&plain), bits);
        }

        // A dangling link gets its target created.
        fs::remove_file(&real).unwrap();
        write_text_file(&link, "again").unwrap();
        assert!(is_link(&link));
        assert_eq!(fs::read_to_string(&real).unwrap(), "again");

        // A loop is an error and leaves nothing behind.
        symlink("loop-b", dir.join("loop-a")).unwrap();
        symlink("loop-a", dir.join("loop-b")).unwrap();
        assert!(write_text_file(&dir.join("loop-a"), "x").is_err());
        assert_eq!(
            names(&dir),
            [
                "link.sumink",
                "loop-a",
                "loop-b",
                "plain.sumink",
                "second.sumink",
                "vault"
            ]
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn temp_siblings_are_unique_and_concurrent_writes_leave_no_leftovers() {
        let dir = scratch("concurrent");
        let board = dir.join("并发.sumink");
        let a = temp_sibling(&dir, &board);
        let b = temp_sibling(&dir, &board);
        assert_ne!(a, b);
        for tmp in [&a, &b] {
            let name = tmp.file_name().unwrap().to_string_lossy().into_owned();
            assert!(name.starts_with(".并发.sumink."), "{name}");
            assert!(name.ends_with(".sumink-tmp"), "{name}");
            assert!(!is_board_path(tmp));
        }

        let handles: Vec<_> = (0..8)
            .map(|i| {
                let board = board.clone();
                std::thread::spawn(move || {
                    for j in 0..10 {
                        write_text_file(&board, &format!("{{\"writer\":{i},\"pass\":{j}}}"))
                            .unwrap();
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        // Whatever writer won last, the board is one complete payload — never interleaved bytes.
        let content = fs::read_to_string(&board).unwrap();
        assert!(
            content.starts_with("{\"writer\":") && content.ends_with('}'),
            "{content}"
        );
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".sumink-tmp"))
            .collect();
        assert!(leftovers.is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn native_pdf_from_real_sample() {
        // The regression sample is a legacy `.inkboard` file: reading it also covers backward
        // compatibility with boards saved before the rename.
        let sample = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../test/test.inkboard"
        );
        let json = fs::read_to_string(sample).expect("test/test.inkboard sample");
        let pdf = export_pdf_native(&json, None)
            .unwrap()
            .expect("non-empty board exports");
        assert!(pdf.starts_with(b"%PDF-1.4"), "header: {:?}", &pdf[..8]);
        assert!(pdf.ends_with(b"%%EOF\n") || pdf.ends_with(b"%%EOF"));

        let titled = export_pdf_native(
            &json,
            Some(PdfExportOptions {
                title: Some("中文标题".into()),
                page_width: Some(842.0),
                page_height: Some(595.0),
                ..Default::default()
            }),
        )
        .unwrap()
        .unwrap();
        assert!(titled.starts_with(b"%PDF-1.4"));
        assert_ne!(titled, pdf);

        assert_eq!(
            export_pdf_native(r#"{"version":2,"strokes":[]}"#, None).unwrap(),
            None
        );
        assert!(export_pdf_native("not json", None).is_err());
    }

    #[test]
    fn native_pdf_from_overlay_images_alone() {
        let options: PdfExportOptions = serde_json::from_value(serde_json::json!({
            "overlayImages": [{
                "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "frame": { "x": 10, "y": 20, "width": 80, "height": 40 },
                "dataBase64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
            }]
        })).unwrap();
        assert_eq!(options.overlay_images.len(), 1);
        let pdf = export_pdf_native(r#"{"version":2,"strokes":[],"images":[]}"#, Some(options))
            .unwrap()
            .expect("overlay-only board exports");
        let text = String::from_utf8_lossy(&pdf);
        assert!(text.starts_with("%PDF-1.4"));
        assert!(text.contains("/Subtype /Image"));
        assert!(text.contains("/Im0 "));
        assert!(text.ends_with("%%EOF\n"));
    }

    #[test]
    fn pdf_options_deserialize_from_contract_shape() {
        let o: PdfExportOptions =
            serde_json::from_str(r#"{"pageWidth":100,"title":null}"#).unwrap();
        let layout: sumink_core::PdfLayoutOptions = o.into();
        assert_eq!(layout.page_size.width, 100.0);
        assert_eq!(
            layout.page_size.height,
            sumink_core::PdfLayoutOptions::default().page_size.height
        );
    }
}
