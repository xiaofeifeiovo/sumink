//! Quitting waits for the frontend to write its pending autosave and secrets.
//!
//! The first close / exit signal is held back and announced as [`BEFORE_QUIT_EVENT`]. The app
//! leaves when the frontend answers with `confirm_quit_ready`, or after [`QUIT_FLUSH_TIMEOUT`].

use std::time::Duration;
use tokio::sync::watch;

pub const BEFORE_QUIT_EVENT: &str = "sumink://before-quit";
/// An unresponsive page must not keep the app from quitting.
pub const QUIT_FLUSH_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Running,
    Flushing,
    Ready,
}

/// What to do with a close / exit signal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitStep {
    /// Let it through: everything is written, or there is nobody to ask.
    Proceed,
    /// Hold it back and start the flush. Returned for the first signal only.
    Flush,
    /// Hold it back: a flush is already running and quits by itself.
    Wait,
}

pub struct QuitGate(watch::Sender<Phase>);

impl Default for QuitGate {
    fn default() -> Self {
        Self(watch::Sender::new(Phase::Running))
    }
}

impl QuitGate {
    /// `can_flush`: the frontend has loaded and its window still exists.
    pub fn begin(&self, can_flush: bool) -> QuitStep {
        if !can_flush {
            return QuitStep::Proceed;
        }
        let mut step = QuitStep::Proceed;
        self.0.send_if_modified(|phase| {
            step = match phase {
                Phase::Running => QuitStep::Flush,
                Phase::Flushing => QuitStep::Wait,
                Phase::Ready => QuitStep::Proceed,
            };
            let starts = step == QuitStep::Flush;
            if starts {
                *phase = Phase::Flushing;
            }
            starts
        });
        step
    }

    /// The frontend has written everything. Ignored unless a flush is running, so a stray call
    /// cannot make a later quit skip it.
    pub fn confirm(&self) {
        self.0.send_if_modified(|phase| {
            let flushing = *phase == Phase::Flushing;
            if flushing {
                *phase = Phase::Ready;
            }
            flushing
        });
    }

    /// Waits for [`Self::confirm`], at most `timeout`; `false` when it did not come. Either way
    /// the next signal goes through.
    pub async fn wait(&self, timeout: Duration) -> bool {
        let mut phase = self.0.subscribe();
        let confirmed = tokio::time::timeout(timeout, phase.wait_for(|p| *p == Phase::Ready))
            .await
            .is_ok();
        self.0.send_replace(Phase::Ready);
        confirmed
    }
}

#[cfg(desktop)]
pub use desktop::*;

#[cfg(desktop)]
mod desktop {
    use super::*;
    use crate::{AppState, MAIN_WINDOW};
    use tauri::{AppHandle, Emitter, Manager, Runtime};

    /// Handles one close / exit signal; `true` when the caller must hold it back. `leave` ends the
    /// app once the flush is over.
    pub fn hold_quit<R: Runtime>(
        app: &AppHandle<R>,
        leave: impl FnOnce(AppHandle<R>) + Send + 'static,
    ) -> bool {
        let state = app.state::<AppState>();
        let can_flush = state.frontend_ready() && app.get_webview_window(MAIN_WINDOW).is_some();
        match state.quit.begin(can_flush) {
            QuitStep::Proceed => false,
            QuitStep::Wait => true,
            QuitStep::Flush => {
                let _ = app.emit_to(MAIN_WINDOW, BEFORE_QUIT_EVENT, ());
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    app.state::<AppState>().quit.wait(QUIT_FLUSH_TIMEOUT).await;
                    leave(app);
                });
                true
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn leave<R: Runtime>(app: AppHandle<R>) {
        app.exit(0);
    }
    #[cfg(target_os = "macos")]
    pub use crate::terminate::leave;
}
