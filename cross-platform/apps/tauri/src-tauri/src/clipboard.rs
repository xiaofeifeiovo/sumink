//! Native clipboard for the webview. WKWebView (`tauri://localhost`) and WebView2 / Android
//! (`http://tauri.localhost`) may reject `navigator.clipboard.writeText`, so every 复制 button goes
//! through `clipboard_write_text` → `tauri-plugin-clipboard-manager`.
//!
//! Like [`crate::keychain::SecretStore`], the writer is injectable: tests install a
//! [`MemoryClipboard`] on `AppState` so they never touch the host's real clipboard.

use std::sync::Mutex;

/// Something that can put plain text on a clipboard.
pub trait ClipboardWriter: Send + Sync {
    fn write_text(&self, text: &str) -> Result<(), String>;
}

/// In-memory clipboard (tests): keeps every write, last one last.
#[derive(Default)]
pub struct MemoryClipboard {
    writes: Mutex<Vec<String>>,
}

impl MemoryClipboard {
    /// The most recent text written, if any.
    pub fn last(&self) -> Option<String> {
        self.writes.lock().unwrap().last().cloned()
    }

    /// Every text written, oldest first.
    pub fn writes(&self) -> Vec<String> {
        self.writes.lock().unwrap().clone()
    }
}

impl ClipboardWriter for MemoryClipboard {
    fn write_text(&self, text: &str) -> Result<(), String> {
        self.writes.lock().unwrap().push(text.to_owned());
        Ok(())
    }
}

/// Error shown when the clipboard plugin is not registered (should never happen in the app).
pub const CLIPBOARD_UNAVAILABLE: &str = "系统剪贴板不可用";

/// Localized error for a failed native clipboard write.
pub fn write_failed(error: impl std::fmt::Display) -> String {
    format!("无法写入剪贴板：{error}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_clipboard_keeps_writes_in_order() {
        let clipboard = MemoryClipboard::default();
        assert_eq!(clipboard.last(), None);
        clipboard.write_text("a").unwrap();
        clipboard.write_text("\\frac{a}{b}").unwrap();
        assert_eq!(clipboard.last().as_deref(), Some("\\frac{a}{b}"));
        assert_eq!(
            clipboard.writes(),
            vec!["a".to_string(), "\\frac{a}{b}".to_string()]
        );
    }
}
