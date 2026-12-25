//! Composition root: register domain-managed state and command boundaries,
//! then run the Tauri app. Each domain owns its command handlers and logic.
mod domains;
mod setup;
mod util;

use domains::bedrock::BedrockState;
use domains::mcp::McpManager;
use domains::remote::RemoteManager;
use domains::search::ChatSearchState;
use domains::session::SessionManager;
use domains::watch::WatchManager;
use tauri::{Emitter, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// True when this process is a detached host/attach invocation (no Tauri).
pub fn detach_entry() -> bool {
    domains::detach::detach_entry()
}

#[cfg(unix)]
pub use domains::sandbox::check_write_sandbox;

/// The `yaam` command line (see domains::cli). Never boots the app.
pub fn cli_main(args: Vec<String>) -> i32 {
    domains::cli::main(args)
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Give the webview a chance to flush persisted state before teardown:
        // veto the OS close, tell the frontend, and let it destroy the window
        // once its flush settles (it applies its own timeout so a stuck flush
        // can't wedge the close). destroy() bypasses this event, so no loop.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // veto, then tell the frontend WHICH window was asked to close.
                // The event broadcasts to every window, so each one compares the
                // label to its own and only the closing window tears itself down
                // (main also closes its workspace satellites; satellites don't
                // touch main). See infrastructure/native/windows.ts.
                api.prevent_close();
                let _ = window.emit("close-requested", window.label());
            }
        })
        .manage(SessionManager::default())
        .manage(BedrockState::default())
        .manage(ChatSearchState::default())
        .manage(McpManager::default())
        .manage(RemoteManager::default())
        .manage(WatchManager::default())
        .manage(domains::power::PowerState::default())
        .manage(domains::preview::PreviewStore::default())
        .manage(domains::hooks::HookListener::default())
        .manage(domains::transcript::TranscriptManager::default())
        .manage(domains::opencode::OpencodeManager::default())
        .manage(domains::acp::AcpManager::default())
        // serve rich HTML previews on their own origin so they escape the app's
        // inherited CSP without weakening the privileged WebView (see preview.rs)
        .register_uri_scheme_protocol(
            domains::preview::PREVIEW_SCHEME,
            domains::preview::preview_protocol,
        )
        .invoke_handler(tauri::generate_handler![
            domains::session::spawn_session,
            domains::session::write_session,
            domains::session::resize_session,
            domains::session::kill_session,
            domains::session::live_sessions,
            domains::session::detect_cli_session,
            domains::git::git_diff,
            domains::git::git_snapshot,
            domains::github::github_pr,
            domains::github::github_pr_create,
            domains::git::git_snapshot_diff,
            domains::git::git_status,
            domains::git::git_file_diff,
            domains::git::git_file_diff_side,
            domains::git::git_stage,
            domains::git::git_unstage,
            domains::git::git_commit,
            domains::fs::list_dir,
            domains::fs::list_files_recursive,
            domains::fs::search_text,
            domains::fs::read_text_file,
            domains::fs::read_text_range,
            domains::fs::read_file_b64,
            domains::fs::write_text_file,
            domains::fs::create_dir,
            domains::fs::move_path,
            domains::fs::copy_path,
            domains::fs::delete_path,
            domains::fs::run_credential_command,
            domains::fs::exec_command,
            domains::state::save_state,
            domains::state::load_state,
            domains::state::load_state_backup,
            domains::state::preserve_state,
            domains::state::save_partition,
            domains::state::load_partition,
            domains::state::save_session,
            domains::state::remove_session,
            domains::state::load_sessions,
            domains::thread_history::thread_history_append,
            domains::thread_history::thread_history_read,
            domains::thread_history::thread_history_clear,
            domains::thread_history::thread_history_search,
            domains::thread_history::thread_history_prune,
            domains::worktree::worktree_create,
            domains::worktree::worktree_diff,
            domains::worktree::preflight::worktree_check,
            domains::worktree::worktree_merge,
            domains::worktree::worktree_remove,
            domains::sandbox::sandbox_wrapper,
            domains::mcp::mcp_stdio_start,
            domains::mcp::mcp_stdio_request,
            domains::mcp::mcp_stdio_notify,
            domains::mcp::mcp_stdio_stop,
            domains::icons::file_icon,
            domains::open::open_external,
            domains::power::keep_awake_set,
            domains::power::keep_awake_active,
            domains::open::open_devtools,
            domains::open::open_path,
            domains::preview::preview_stash,
            domains::preview::preview_clear,
            domains::detach::detached_spawn,
            domains::detach::detached_list,
            domains::detach::detached_kill,
            domains::remote::remote_attachment,
            domains::remote::remote_start,
            domains::remote::remote_stop,
            domains::remote::remote_publish,
            domains::remote::remote_active,
            domains::remote::remote_take_commands,
            domains::remote::remote_wait_commands,
            domains::remote::remote_push,
            domains::remote::remote_push_count,
            domains::remote::remote_pending_pairs,
            domains::remote::remote_approve_pair,
            domains::remote::remote_deny_pair,
            domains::remote::remote_set_devices,
            domains::remote::remote_respond,
            domains::search::chat_search_reindex,
            domains::search::chat_search_upsert,
            domains::search::chat_search_remove,
            domains::search::chat_search,
            domains::bedrock::bedrock_invoke,
            domains::secrets::secret_set,
            domains::secrets::secret_get,
            domains::secrets::secret_delete,
            domains::watch::watch_dir,
            domains::watch::unwatch_dir,
            domains::hooks::hooks_info,
            domains::hooks::kiro_hooks_install,
            domains::hooks::mcp_serve_respond,
            domains::cli::cli_skill_status,
            domains::osc::osc_resume_verify,
            domains::acp_host::acp_hosts_prune,
            domains::cli::cli_skill_install,
            domains::hooks::mcp_serve_set_peer_tools,
            domains::transcript::transcript_watch,
            domains::transcript::claude_transcript_exists,
            domains::transcript::transcript_unwatch,
            domains::transcript::discover_sessions,
            domains::opencode::free_port,
            domains::opencode::opencode_watch,
            domains::opencode::opencode_unwatch,
            domains::acp::gui_installed,
            domains::acp::gui_install,
            domains::acp::acp_task_stop,
            domains::acp::acp_child_history,
            domains::acp::acp_child_stop,
            domains::acp::acp_background_stop,
            domains::acp::acp_fork,
            domains::acp::acp_set_title,
            domains::acp::acp_answer_question,
            domains::acp::acp_rewind,
            domains::acp::acp_list_sessions,
            domains::acp::acp_goal,
            domains::acp::acp_window_boundary,
            domains::acp::acp_start,
            domains::acp::acp_prompt,
            domains::acp::acp_steer,
            domains::acp::acp_model,
            domains::acp::acp_cancel,
            domains::acp::acp_respond_permission,
            domains::acp::acp_stop,
        ])
        .setup(|app| setup::init(app))
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
