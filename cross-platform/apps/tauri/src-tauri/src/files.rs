//! File I/O for the IPC commands: plain path helpers (unit-tested without a runtime), native
//! open/save dialogs (`tauri-plugin-dialog`), and native vector-PDF export via `sumink-core`.

use serde::{Deserialize, Serialize};
use std::{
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

/// `{ path, name }` (contract `SavedFile`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SavedFile {
    pub path: String,
    pub name: String,
}

impl SavedFile {
    fn new(path: &Path) -> Self {
        Self {
            path: path.to_string_lossy().into_owned(),
            name: file_name(path),
        }
    }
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

/// Appends `.ext` (the filter's first extension) when the chosen name has no extension, e.g. a
/// Linux save dialog where the user typed `笔记`.
pub fn ensure_extension(path: PathBuf, extensions: &[String]) -> PathBuf {
    match extensions.first() {
        Some(ext) if path.extension().is_none() && !ext.is_empty() => {
            path.with_extension(ext.trim_start_matches('.'))
        }
        _ => path,
    }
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

/// Writes through a hidden temporary sibling and renames it over the target, so a crash or full
/// disk never leaves a half-written board behind. Every call uses its own temp file, so an
/// autosave and a manual save racing on the same board can never clobber each other's bytes.
pub fn write_bytes_file(path: &Path, bytes: &[u8]) -> Result<SavedFile, String> {
    let fail = |e: std::io::Error| format!("无法写入「{}」：{e}", file_name(path));
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let tmp = temp_sibling(dir, path);
    let result = (|| {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, path)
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

pub fn save_sibling_markdown(board_path: &Path, content: &str) -> Result<SavedFile, String> {
    if board_path.as_os_str().is_empty() {
        return Err("文稿尚未存储，无法确定 Markdown 的位置".into());
    }
    write_text_file(&sibling_markdown_path(board_path), content)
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
        Some(file) => Ok(Some(ensure_extension(into_path(file)?, extensions))),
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
    let target = ensure_extension(into_path(file)?, &["sumink".to_string()]);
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

        let md = save_sibling_markdown(&board, "# 标题\n").unwrap();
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
        assert!(save_sibling_markdown(Path::new(""), "x").is_err());
        fs::remove_dir_all(scratch("rw")).unwrap();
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
