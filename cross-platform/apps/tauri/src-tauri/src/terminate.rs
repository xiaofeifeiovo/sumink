//! ⌘Q, 「退出」 in the Dock, `osascript … to quit` and logging out all send `terminate:` to
//! `NSApplication`. tao's delegate only implements `applicationWillTerminate:`, so none of them
//! raises `RunEvent::ExitRequested`. This adds the missing `applicationShouldTerminate:`, which
//! puts the termination on hold while the frontend writes its autosave.

use block2::RcBlock;
use objc2::{
    class, ffi, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel, MainThreadMarker,
};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};
use tauri::{AppHandle, Runtime};

// `NSApplicationTerminateReply`
const TERMINATE_NOW: usize = 1;
const TERMINATE_LATER: usize = 2;

type Hold = Box<dyn Fn() -> bool + Send + Sync>;
static HOLD: OnceLock<Hold> = OnceLock::new();
/// AppKit was answered "later" and waits for `replyToApplicationShouldTerminate:`.
static REPLY_DUE: AtomicBool = AtomicBool::new(false);

extern "C-unwind" fn application_should_terminate(
    _this: *mut AnyObject,
    _cmd: Sel,
    _sender: *mut AnyObject,
) -> usize {
    if HOLD.get().is_some_and(|hold| hold()) {
        REPLY_DUE.store(true, Ordering::SeqCst);
        TERMINATE_LATER
    } else {
        TERMINATE_NOW
    }
}

fn shared_application() -> Retained<AnyObject> {
    // SAFETY: a class method without preconditions besides the main thread, checked by callers.
    unsafe { msg_send![class!(NSApplication), sharedApplication] }
}

/// Asks `hold` before every termination; `true` puts it off until [`leave`]. Call it once, on the
/// main thread, after the event loop has started. Returns whether the hook is in place.
pub fn install(hold: impl Fn() -> bool + Send + Sync + 'static) -> bool {
    if MainThreadMarker::new().is_none() || HOLD.set(Box::new(hold)).is_err() {
        return false;
    }
    // SAFETY: the function has the signature of `-applicationShouldTerminate:` spelled out in the
    // type encoding (`NSUInteger`, self, _cmd, object). Adding a method never replaces one the
    // class itself already has.
    unsafe {
        let delegate: Option<Retained<AnyObject>> = msg_send![&shared_application(), delegate];
        let Some(delegate) = delegate else {
            return false;
        };
        let imp: Imp = std::mem::transmute(
            application_should_terminate
                as extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize,
        );
        ffi::class_addMethod(
            delegate.class() as *const AnyClass as *mut AnyClass,
            sel!(applicationShouldTerminate:),
            imp,
            c"Q@:@".as_ptr(),
        )
        .as_bool()
    }
}

/// Ends the app: resumes the termination AppKit is waiting with, else exits the event loop.
pub fn leave<R: Runtime>(app: AppHandle<R>) {
    let block = RcBlock::new(move || {
        if REPLY_DUE.swap(false, Ordering::SeqCst) {
            // SAFETY: this block runs on the main queue.
            let _: () = unsafe {
                msg_send![&shared_application(), replyToApplicationShouldTerminate: true]
            };
        } else {
            app.exit(0);
        }
    });
    // Not `run_on_main_thread`: that runs inside tao's event callback, which resuming the
    // termination enters again.
    // SAFETY: `NSOperationQueue` accepts blocks from any thread and copies them; the captured
    // handle is `Send`.
    unsafe {
        let queue: Retained<AnyObject> = msg_send![class!(NSOperationQueue), mainQueue];
        let _: () = msg_send![&queue, addOperationWithBlock: &*block];
    }
}
