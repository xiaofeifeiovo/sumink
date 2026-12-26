//! Native Chinese menu bar (desktop only). Custom items carry the contract's menu-action id and are
//! forwarded to the webview as `sumink://menu-action { action }`; editing items are the
//! platform's predefined ones so text fields keep working.
//!
//! Accelerators are attached on macOS only: there WKWebView sees a key equivalent first and the
//! menu fires only when the page does not handle it, while the web app binds the same shortcuts on
//! every platform — attaching them on Windows/Linux too could run an action twice.

use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem, MenuItemBuilder, MenuItemKind, SubmenuBuilder},
    AppHandle, Emitter, Runtime,
};

pub const MENU_ACTION_EVENT: &str = "sumink://menu-action";

/// Every contract `MenuAction`, in the order of `platform/types.ts`.
pub const MENU_ACTIONS: [&str; 19] = [
    "new",
    "new-in-folder",
    "new-from-reference",
    "open",
    "save",
    "save-as",
    "export-png",
    "export-pdf",
    "settings",
    "toggle-grid",
    "toggle-blocks",
    "toggle-reference-panel",
    "formula",
    "ask-selection",
    "ask-history",
    "document",
    "segment",
    "toggle-autocheck",
    "shortcuts",
];

#[derive(Clone, Serialize)]
pub struct MenuActionPayload {
    pub action: String,
}

fn item<R: Runtime>(
    app: &AppHandle<R>,
    id: &str,
    text: &str,
    accelerator: Option<&str>,
) -> tauri::Result<MenuItem<R>> {
    let builder = MenuItemBuilder::with_id(id, text);
    #[cfg(target_os = "macos")]
    let builder = match accelerator {
        Some(a) => builder.accelerator(a),
        None => builder,
    };
    #[cfg(not(target_os = "macos"))]
    let _ = accelerator;
    builder.build(app)
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let settings = item(app, "settings", "设置…", Some("CmdOrCtrl+,"))?;
    let file = SubmenuBuilder::new(app, "文件")
        .item(&item(app, "new", "新建", Some("CmdOrCtrl+N"))?)
        .item(&item(app, "new-in-folder", "在文件夹中新建空白笔记…", None)?)
        .item(&item(
            app,
            "new-from-reference",
            "基于参考资料新建…",
            Some("CmdOrCtrl+Shift+N"),
        )?)
        .item(&item(app, "open", "打开…", Some("CmdOrCtrl+O"))?)
        .separator()
        .item(&item(app, "save", "保存", Some("CmdOrCtrl+S"))?)
        .item(&item(app, "save-as", "另存为…", Some("CmdOrCtrl+Shift+S"))?)
        .separator()
        .item(&item(
            app,
            "export-png",
            "导出 PNG…",
            Some("CmdOrCtrl+Shift+E"),
        )?)
        .item(&item(
            app,
            "export-pdf",
            "导出矢量 PDF…",
            Some("CmdOrCtrl+Shift+P"),
        )?);
    // 「设置…」 belongs to the app menu, which only macOS has.
    #[cfg(not(target_os = "macos"))]
    let file = file.separator().item(&settings);
    let file = file.build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "显示")
        .item(&item(app, "toggle-grid", "显示背景网格", None)?)
        .item(&item(app, "toggle-blocks", "显示分块", None)?)
        .separator()
        .item(&item(app, "toggle-reference-panel", "参考资料面板", None)?)
        .build()?;
    let convert = SubmenuBuilder::new(app, "转换")
        .item(&item(app, "ask-selection", "对选区提问…", Some("CmdOrCtrl+K"))?)
        .item(&item(app, "ask-history", "问答记录", None)?)
        .separator()
        .item(&item(
            app,
            "formula",
            "选区转 LaTeX",
            Some("CmdOrCtrl+Shift+L"),
        )?)
        .item(&item(app, "document", "全局转换（画板 → Markdown）", None)?)
        .item(&item(app, "segment", "识别分块", None)?)
        .separator()
        .item(&item(app, "toggle-autocheck", "自动检查", None)?)
        .build()?;
    let help = SubmenuBuilder::new(app, "帮助")
        .item(&item(
            app,
            "shortcuts",
            "快捷键说明",
            Some("CmdOrCtrl+/"),
        )?)
        .build()?;

    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::new(app, "Sumink")
            .about(None)
            .separator()
            .item(&settings)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .quit()
            .build()?;
        let window = SubmenuBuilder::new(app, "窗口")
            .minimize()
            .maximize()
            .separator()
            .fullscreen()
            .close_window()
            .build()?;
        Menu::with_items(
            app,
            &[&app_menu, &file, &edit, &view, &convert, &window, &help],
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        Menu::with_items(app, &[&file, &edit, &view, &convert, &help])
    }
}

/// Forwards a custom menu item to the main window; predefined items never reach here.
pub fn handle_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if MENU_ACTIONS.contains(&id) {
        let _ = app.emit_to(
            crate::MAIN_WINDOW,
            MENU_ACTION_EVENT,
            MenuActionPayload {
                action: id.to_owned(),
            },
        );
    }
}

/// Enables / disables the custom item `id` wherever it sits in the menu bar.
pub fn set_enabled<R: Runtime>(app: &AppHandle<R>, id: &str, enabled: bool) -> tauri::Result<()> {
    if !MENU_ACTIONS.contains(&id) {
        return Ok(());
    }
    let Some(menu) = app.menu() else {
        return Ok(());
    };
    for top in menu.items()? {
        if let MenuItemKind::Submenu(sub) = top {
            if let Some(MenuItemKind::MenuItem(found)) = sub.get(id) {
                return found.set_enabled(enabled);
            }
        }
    }
    Ok(())
}
