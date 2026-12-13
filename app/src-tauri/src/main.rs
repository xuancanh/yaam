// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Delegate the desktop binary entry point to the shared Tauri library bootstrap.
fn main() {
    #[cfg(unix)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--yaam-check-write-sandbox")) {
        std::process::exit(if app_lib::check_write_sandbox() { 0 } else { 94 });
    }
    // detached-session host/attach invocations reuse this binary — they must
    // never boot the full app
    if app_lib::detach_entry() {
        return;
    }
    app_lib::run();
}
