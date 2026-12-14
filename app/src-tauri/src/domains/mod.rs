//! Backend domains. Each module keeps its managed state, business logic,
//! Tauri command boundary, and unit tests together.
pub mod acp;
pub mod bedrock;
pub mod fs;
pub mod git;
pub mod github;
pub mod hooks;
pub mod mcp;
pub mod open;
pub mod opencode;
pub mod power;
pub mod detach;
pub mod icons;
pub mod preview;
pub mod remote;
pub mod remote_push;
pub mod remote_ws;
pub mod sandbox;
pub mod search;
pub mod secrets;
pub mod session;
pub mod state;
pub mod thread_history;
pub mod transcript;
pub mod watch;
pub mod worktree;
