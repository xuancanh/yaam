//! PTY session engine: owns the live child processes, streams their output to
//! the frontend, and reaps them on exit. This is the domain logic behind the
//! session commands — the managed `SessionManager` state lives here.
use crate::util::expand_tilde;
use base64::Engine;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::process::Command;
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};

// ── remote terminal taps ─────────────────────────────────────────────────
// Rust owns the PTY bytes, so multi-device terminal sync happens HERE: each
// session keeps a bounded ring of recent raw output plus a broadcast channel.
// The remote server replays the ring to a connecting device and then streams
// live chunks — no desktop-webview round trip, so every screen stays in sync
// even while the desktop UI is busy.

// Bounded so a phone opening a terminal replays quickly: the whole ring is
// sent and parsed by the phone's xterm before the screen shows.
const TAP_RING_CAP: usize = 128 * 1024;
const TAP_CHANNEL_CAP: usize = 512;

struct SessionTap {
    generation: u64,
    ring: std::collections::VecDeque<u8>,
    /// terminal modes in effect where the ring starts (fed what it trims)
    start_modes: ModeTracker,
    tx: tokio::sync::broadcast::Sender<Vec<u8>>,
}

/// DEC private modes a replay has to restore. The ring is bounded, so the
/// `CSI ? 1049 h` (alternate screen) and mouse-tracking switches a long-running
/// TUI sent at startup are usually trimmed away; replayed without them, the
/// phone painted TUI frames into its normal buffer (scrollback full of stale
/// frames) and never saw mouse mode.
#[derive(Default, Clone)]
struct ModeTracker {
    /// 0 ground, 1 after ESC, 2 after CSI, 3 in `CSI ?` params
    state: u8,
    params: Vec<u8>,
    modes: std::collections::BTreeMap<u16, bool>,
}

/// Modes where the last one set wins (xterm keeps one of each group).
const MODE_GROUPS: &[&[u16]] = &[&[47, 1047, 1049], &[9, 1000, 1002, 1003], &[1005, 1006, 1015]];
const TRACKED_MODES: &[u16] = &[1, 7, 25, 47, 1047, 1049, 9, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004];

impl ModeTracker {
    fn feed(&mut self, bytes: impl IntoIterator<Item = u8>) {
        for b in bytes {
            self.state = match (self.state, b) {
                (_, 0x1b) => 1,
                (1, b'[') => 2,
                (1, b'c') => { self.modes.clear(); 0 } // RIS: full reset
                (2, b'?') => { self.params.clear(); 3 }
                (3, b'0'..=b'9' | b';') if self.params.len() < 32 => { self.params.push(b); 3 }
                (3, b'h' | b'l') => { self.apply(b == b'h'); 0 }
                _ => 0,
            };
        }
    }

    fn apply(&mut self, on: bool) {
        let params = std::mem::take(&mut self.params);
        for p in params.split(|&c| c == b';') {
            let Some(mode) = std::str::from_utf8(p).ok().and_then(|t| t.parse::<u16>().ok()) else { continue };
            if !TRACKED_MODES.contains(&mode) { continue; }
            if let Some(group) = MODE_GROUPS.iter().find(|g| g.contains(&mode)) {
                for m in group.iter() { self.modes.remove(m); }
            }
            self.modes.insert(mode, on);
        }
    }

    /// Escape sequences that recreate the tracked modes on a fresh terminal.
    fn prefix(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for (mode, on) in &self.modes {
            out.extend_from_slice(format!("\x1b[?{mode}{}", if *on { 'h' } else { 'l' }).as_bytes());
        }
        out
    }
}

fn taps() -> &'static Mutex<HashMap<String, SessionTap>> {
    static TAPS: OnceLock<Mutex<HashMap<String, SessionTap>>> = OnceLock::new();
    TAPS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn tap_start(id: &str, generation: u64) {
    taps().lock().unwrap().insert(id.to_string(), SessionTap {
        generation,
        ring: std::collections::VecDeque::new(),
        start_modes: ModeTracker::default(),
        tx: tokio::sync::broadcast::channel(TAP_CHANNEL_CAP).0,
    });
}

pub(crate) fn tap_push(id: &str, generation: u64, bytes: &[u8]) {
    let mut map = taps().lock().unwrap();
    let Some(tap) = map.get_mut(id).filter(|tap| tap.generation == generation) else { return };
    tap.ring.extend(bytes.iter().copied());
    let excess = tap.ring.len().saturating_sub(TAP_RING_CAP);
    if excess > 0 {
        let SessionTap { ring, start_modes, .. } = tap;
        start_modes.feed(ring.drain(..excess));
    }
    // no phone is streaming this session: skip the copy (the ring above is
    // what a later subscriber replays)
    if tap.tx.receiver_count() > 0 {
        let _ = tap.tx.send(bytes.to_vec());
    }
}

/// What a connecting device replays: the modes in effect where the ring
/// starts, then the ring from its first line or escape boundary (a trimmed
/// ring can start mid escape sequence, which would print as garbage).
fn tap_backlog(tap: &SessionTap) -> Vec<u8> {
    let trimmed = tap.ring.len() >= TAP_RING_CAP;
    let skip = if trimmed {
        tap.ring.iter().take(4096).position(|&b| b == b'\n' || b == 0x1b)
            .map(|i| if tap.ring[i] == b'\n' { i + 1 } else { i })
            .unwrap_or(0)
    } else {
        0
    };
    // the skipped head can finish a mode switch the trimmed part started
    let mut modes = tap.start_modes.clone();
    modes.feed(tap.ring.iter().take(skip).copied());
    let mut out = modes.prefix();
    out.extend(tap.ring.iter().skip(skip).copied());
    out
}

/// Live PTY input queues by session id, tagged with the session generation so
/// a late exit reaper never drops a relaunched session's entry. Each entry is
/// a sender clone: it must go when the session does, or the input writer
/// thread (which exits once every sender is gone) leaks.
type DirectInputs = HashMap<String, (u64, mpsc::SyncSender<Vec<u8>>)>;
fn direct_inputs() -> &'static Mutex<DirectInputs> {
    static INPUTS: OnceLock<Mutex<DirectInputs>> = OnceLock::new();
    INPUTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Non-blocking direct write into a live PTY's input channel, bypassing the
/// desktop React webview for fixed-byte remote terminal keys (Ctrl-C, Esc, etc.).
pub(crate) fn try_write_direct(id: &str, bytes: &[u8]) -> bool {
    let tx = direct_inputs().lock().unwrap().get(id).map(|(_, tx)| tx.clone());
    tx.is_some_and(|tx| tx.try_send(bytes.to_vec()).is_ok())
}

/// Ring backlog + live receiver for one session's raw terminal output.
pub fn tap_subscribe(id: &str) -> Option<(Vec<u8>, tokio::sync::broadcast::Receiver<Vec<u8>>)> {
    let map = taps().lock().unwrap();
    let tap = map.get(id)?;
    Some((tap_backlog(tap), tap.tx.subscribe()))
}

pub(crate) fn tap_remove(id: &str) {
    taps().lock().unwrap().remove(id);
}

fn tap_remove_generation(id: &str, generation: u64) {
    let mut map = taps().lock().unwrap();
    if map.get(id).map(|tap| tap.generation) == Some(generation) { map.remove(id); }
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Resolve a shell name with the user's login PATH without interpolating it
/// into shell code.
fn resolve_login_executable(executable: &str) -> Result<String, String> {
    let requested = expand_tilde(executable.trim());
    if requested.is_empty() {
        return Err("terminal shell is empty".to_string());
    }
    if requested.contains('/') {
        return std::path::Path::new(&requested)
            .is_file()
            .then_some(requested.clone())
            .ok_or_else(|| format!("terminal shell does not exist: {requested}"));
    }
    // Resolution runs a login shell (path_helper, the user's profile), once per
    // launch on the main thread: cache it, and bound it so a hanging profile
    // can't freeze the app. A cached path that vanished is re-resolved.
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, String>>> = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().unwrap().get(&requested).cloned() {
        if std::path::Path::new(&hit).is_file() {
            return Ok(hit);
        }
    }
    let out = crate::util::run_bounded(
        Command::new("/bin/sh")
            .args(["-lc", "command -v \"$1\""])
            .arg("yaam-shell-resolver")
            .arg(&requested),
        std::time::Duration::from_secs(10),
        16 * 1024,
    )
    .map_err(|e| format!("failed to resolve terminal shell `{requested}`: {e}"))?;
    let resolved = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .unwrap_or_default()
        .to_string();
    if out.code != Some(0) || resolved.is_empty() || !std::path::Path::new(&resolved).is_file() {
        return Err(format!(
            "terminal shell not found in login PATH: {requested}"
        ));
    }
    cache.lock().unwrap().insert(requested, resolved.clone());
    Ok(resolved)
}

/// Build a command invocation through the selected user shell. Without an
/// explicit selection, retain the legacy POSIX-sh fallback for old callers and
/// detached specs created by earlier releases.
pub(crate) fn command_launch_spec(
    command: &str,
    command_shell: Option<&str>,
) -> Result<(String, Vec<String>, Option<String>), String> {
    if let Some(shell) = command_shell.filter(|shell| !shell.trim().is_empty()) {
        let executable = resolve_login_executable(shell)?;
        return Ok((
            executable.clone(),
            vec!["-l".to_string(), "-i".to_string(), "-c".to_string(), command.to_string()],
            Some(executable),
        ));
    }
    Ok((
        "/bin/sh".to_string(),
        vec!["-lc".to_string(), command.to_string()],
        None,
    ))
}

/// Select the executable, arguments, and SHELL value for command or terminal mode.
fn session_launch_spec(
    command: &str,
    terminal_shell: Option<&str>,
    command_shell: Option<&str>,
) -> Result<(String, Vec<String>, Option<String>), String> {
    if let Some(shell) = terminal_shell.filter(|shell| !shell.trim().is_empty()) {
        let executable = resolve_login_executable(shell)?;
        return Ok((
            executable.clone(),
            vec!["-l".to_string(), "-i".to_string()],
            Some(executable),
        ));
    }
    command_launch_spec(command, command_shell)
}

struct SessionHandle {
    master: Box<dyn MasterPty + Send>,
    /// Input queue drained by the session's own writer thread. `write_session`
    /// is a sync command (it runs on the main thread, which keeps keystrokes
    /// in order), so it only enqueues: a child that stops draining stdin used
    /// to block the PTY write, and with it the whole UI and every kill.
    input: mpsc::SyncSender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// child pid, for graceful (SIGTERM→SIGKILL) shutdown of the process tree
    pid: Option<i32>,
    /// flipped by the reaper thread once `child.wait()` returns: the delayed
    /// force-kill checks this so it never SIGKILLs a pid the OS has already
    /// been free to recycle
    exited: Arc<std::sync::atomic::AtomicBool>,
    /// distinguishes a resumed session reusing the same id from the one whose
    /// exit thread is still in flight
    generation: u64,
}

/// Pending input chunks per session before `write` reports the child as not
/// reading (each chunk is at most the 1 MB command cap).
const INPUT_QUEUE_CAP: usize = 64;

/// Start the thread that owns a PTY writer and drains its input queue in
/// order. It exits when the session handle (the sender) is dropped, or on a
/// write error (the child is gone).
fn spawn_input_writer(mut writer: Box<dyn Write + Send>) -> mpsc::SyncSender<Vec<u8>> {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(INPUT_QUEUE_CAP);
    std::thread::spawn(move || {
        while let Ok(buf) = rx.recv() {
            if writer.write_all(&buf).and_then(|_| writer.flush()).is_err() {
                break;
            }
        }
    });
    tx
}

/// Grace period between the polite SIGTERM and the forced SIGKILL. CLIs use it to
/// flush their session/resume files instead of dying mid-write.
const SHUTDOWN_GRACE_MS: u64 = 2000;

/// Bounded depth of the per-session output queue between the PTY reader and the
/// emitter thread. It bounds memory only when the emitter itself falls behind:
/// `emit` never blocks (it queues a script eval on the event loop), so the real
/// throttle is the batching window below.
const OUTPUT_CHANNEL_CAP: usize = 256;

/// While output is streaming, the emitter collects for this long before sending
/// one event. Each event is a base64 + JSON + script eval on the main thread,
/// broadcast to every window: one per PTY read flooded the event loop during a
/// build or `cat`. An idle session's first chunk (a keystroke echo) is still
/// sent at once; batching only starts when the previous event was recent.
const OUTPUT_BATCH_WINDOW: std::time::Duration = std::time::Duration::from_millis(12);

/// Upper bound on how many bytes the emitter merges into a single IPC event when
/// output is backed up. Chunks that are already queued get coalesced so a burst
/// crosses the bridge as a few large events rather than thousands of tiny ones;
/// when the webview keeps up this is a no-op (one chunk in → one event out).
const OUTPUT_COALESCE_MAX_BYTES: usize = 64 * 1024;

/// Like `coalesce_output`, but keeps collecting until `deadline` (or
/// `max_bytes`, or the sender closing). Returns the merged buffer and whether
/// the sender is gone.
fn coalesce_until(
    first: Vec<u8>,
    rest: &mpsc::Receiver<Vec<u8>>,
    max_bytes: usize,
    deadline: std::time::Instant,
) -> (Vec<u8>, bool) {
    let mut merged = first;
    while merged.len() < max_bytes {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        match rest.recv_timeout(left) {
            Ok(chunk) => merged.extend_from_slice(&chunk),
            Err(mpsc::RecvTimeoutError::Timeout) => break,
            Err(mpsc::RecvTimeoutError::Disconnected) => return (merged, true),
        }
    }
    (merged, false)
}

/// Merge `first` with any chunks already waiting on `rest`, up to `max_bytes`.
/// Returns the merged buffer and the number of source chunks it consumed. It keeps
/// pulling ready chunks while the buffer is still under `max_bytes`, so the result
/// may overshoot by at most one chunk (each chunk is a single bounded PTY read).
/// Pulled out as a pure function so coalescing is unit-testable without a live PTY
/// or `AppHandle`.
fn coalesce_output(first: Vec<u8>, rest: &mpsc::Receiver<Vec<u8>>, max_bytes: usize) -> (Vec<u8>, usize) {
    let mut merged = first;
    let mut count = 1;
    while merged.len() < max_bytes {
        match rest.try_recv() {
            Ok(chunk) => {
                merged.extend_from_slice(&chunk);
                count += 1;
            }
            Err(_) => break,
        }
    }
    (merged, count)
}

/// Shut a session's process down gracefully: ask its process group to terminate
/// (SIGTERM), then force-kill after a grace period. On non-unix (or without a
/// pid) fall back to the immediate forced kill. Runs the force step on its own
/// thread so callers (kill / id-reuse replace) never block.
fn shutdown_process(
    pid: Option<i32>,
    exited: Arc<std::sync::atomic::AtomicBool>,
    mut killer: Box<dyn ChildKiller + Send + Sync>,
) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        // Identity snapshot taken while the child is still believed ours; the
        // delayed SIGKILL re-verifies it, so a pid recycled during the grace
        // period is never signaled. (Start-time identity is macOS-only; on
        // other unix the reaper's `exited` flag plus a liveness check bound
        // the window to check-to-signal.)
        let expected_start = crate::util::process_start_time(pid);
        unsafe {
            // signal the child and its process group; ESRCH (already gone) is harmless
            libc::kill(pid, libc::SIGTERM);
            libc::kill(-pid, libc::SIGTERM);
        }
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(SHUTDOWN_GRACE_MS));
            // Once the reaper's wait() has returned, the pid may belong to an
            // unrelated process — skip the SIGKILL entirely in that case.
            if !exited.load(std::sync::atomic::Ordering::Acquire)
                && crate::util::signal_unless_recycled(pid, expected_start, libc::SIGKILL)
            {
                unsafe { libc::kill(-pid, libc::SIGKILL); }
            }
            // No killer.kill() here: portable-pty's kill is a bare
            // kill(pid, SIGHUP), which after the grace period could hit an
            // unrelated process that reused the pid. The guarded SIGKILL above
            // already ended ours; dropping the handle is enough.
            drop(killer);
        });
        return;
    }
    let _ = killer.kill();
}

#[derive(Default)]
pub struct SessionManager {
    sessions: Mutex<HashMap<String, SessionHandle>>,
    next_generation: std::sync::atomic::AtomicU64,
}

#[derive(Clone, Serialize)]
struct DataEvent {
    id: String,
    /// base64-encoded raw PTY bytes
    data: String,
}

#[derive(Clone, Serialize)]
struct ExitEvent {
    id: String,
    code: Option<i32>,
}

impl SessionManager {
    /// Spawn a command or direct terminal shell and stream PTY events to React.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn(
        &self,
        app: AppHandle,
        id: String,
        command: String,
        terminal_shell: Option<String>,
        command_shell: Option<String>,
        cwd: Option<String>,
        rows: Option<u16>,
        cols: Option<u16>,
    ) -> Result<(), String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.unwrap_or(24),
                cols: cols.unwrap_or(80),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;

        // Plain terminals run the selected shell directly. Commands run through
        // the separately selected shell as login+interactive so GUI launches load
        // the same PATH/toolchain setup as a real terminal.
        let (executable, args, shell_env) =
            session_launch_spec(&command, terminal_shell.as_deref(), command_shell.as_deref())?;
        let launch_label = if shell_env.is_some() {
            format!("{executable} -l -i")
        } else {
            command.clone()
        };
        let mut cmd = CommandBuilder::new(executable);
        cmd.args(args);
        cmd.env("TERM", "xterm-256color");
        for key in crate::util::PARENT_AGENT_ENV {
            cmd.env_remove(key);
        }
        for (key, value) in crate::util::session_env(&id) {
            cmd.env(key, value);
        }
        if let Some(shell) = shell_env {
            cmd.env("SHELL", shell);
        }
        if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
            let dir = expand_tilde(&dir);
            if !std::path::Path::new(&dir).is_dir() {
                return Err(format!("working directory does not exist: {dir}"));
            }
            cmd.cwd(dir);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("failed to spawn `{launch_label}`: {e}"))?;
        drop(pair.slave);

        // the child is already running: a failure past this point must reap
        // it, or it is leaked (no handle, no reaper)
        let pipes = pair
            .master
            .try_clone_reader()
            .and_then(|r| pair.master.take_writer().map(|w| (r, w)));
        let (mut reader, writer) = match pipes {
            Ok(p) => p,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.to_string());
            }
        };
        let input = spawn_input_writer(writer);
        let killer = child.clone_killer();
        let pid = child.process_id().map(|p| p as i32);
        let exited = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let generation = self
            .next_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        tap_start(&id, generation);
        direct_inputs().lock().unwrap().insert(id.clone(), (generation, input.clone()));
        {
            let mut sessions = self.sessions.lock().unwrap();
            // Reusing a live id: explicitly shut the old process down first.
            // Merely dropping the replaced handle leaks the child (dropping the
            // killer does not terminate it). The exit reaper for the old
            // generation then sees the newer handle and stays quiet.
            if let Some(old) = sessions.remove(&id) {
                shutdown_process(old.pid, old.exited, old.killer);
            }
            sessions.insert(
                id.clone(),
                SessionHandle {
                    master: pair.master,
                    input,
                    killer,
                    pid,
                    exited: exited.clone(),
                    generation,
                },
            );
        }

        // Stream raw PTY output to the frontend through a bounded queue. The reader
        // thread only reads and enqueues; a dedicated emitter thread coalesces any
        // backed-up chunks into one IPC event. The bounded channel means a webview
        // that can't keep up backpressures the reader (and thus the child) rather
        // than letting output buffer without limit.
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(OUTPUT_CHANNEL_CAP);
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    // send blocks when the queue is full — the desired backpressure.
                    // A closed receiver (emitter gone) means we should stop reading.
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        let app_out = app.clone();
        let id_out = id.clone();
        std::thread::spawn(move || {
            // recv blocks until the next chunk; then merge whatever else is already
            // queued into the same event. Exits when the reader drops its sender.
            let mut last_emit: Option<std::time::Instant> = None;
            while let Ok(first) = rx.recv() {
                let streaming = last_emit.is_some_and(|t| t.elapsed() < OUTPUT_BATCH_WINDOW * 4);
                let merged = if streaming {
                    coalesce_until(first, &rx, OUTPUT_COALESCE_MAX_BYTES, std::time::Instant::now() + OUTPUT_BATCH_WINDOW).0
                } else {
                    coalesce_output(first, &rx, OUTPUT_COALESCE_MAX_BYTES).0
                };
                last_emit = Some(std::time::Instant::now());
                // tee raw bytes to remote subscribers (mobile companion terminals)
                tap_push(&id_out, generation, &merged);
                let data = base64::engine::general_purpose::STANDARD.encode(&merged);
                let _ = app_out.emit(
                    "session-data",
                    DataEvent {
                        id: id_out.clone(),
                        data,
                    },
                );
            }
        });

        // reap the child and notify the frontend when it exits
        let app_exit = app;
        let id_exit = id;
        std::thread::spawn(move || {
            let code = child.wait().ok().map(|s| s.exit_code() as i32);
            // flip before any bookkeeping: a delayed force-kill from kill() or
            // an id-reuse replace consults this flag to stay off a recycled pid
            exited.store(true, std::sync::atomic::Ordering::Release);
            {
                let mut inputs = direct_inputs().lock().unwrap();
                if inputs.get(&id_exit).is_some_and(|(g, _)| *g == generation) {
                    inputs.remove(&id_exit);
                }
            }
            let mgr = app_exit.state::<SessionManager>();
            let mut sessions = mgr.sessions.lock().unwrap();
            // a stop + relaunch can reuse this id before we get here — never
            // remove (or report exit for) a newer session's handle
            let stale = sessions
                .get(&id_exit)
                .map(|h| h.generation != generation)
                .unwrap_or(false);
            if !stale {
                sessions.remove(&id_exit);
            }
            drop(sessions);
            if !stale {
                let tap_id = id_exit.clone();
                let _ = app_exit.emit("session-exit", ExitEvent { id: id_exit, code });
                // Keep the final screen briefly for a remote viewer, then
                // reclaim it. A generation check protects a quick relaunch.
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(300));
                    tap_remove_generation(&tap_id, generation);
                });
            }
        });

        Ok(())
    }

    /// Queue text for a session's PTY. Never blocks: the session's writer
    /// thread does the (possibly stalling) write, so a child that stops
    /// draining stdin wedges only its own input, never the caller.
    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let input = {
            let sessions = self.sessions.lock().unwrap();
            sessions.get(id).ok_or("no such session")?.input.clone()
        };
        input.try_send(data.as_bytes().to_vec()).map_err(|e| match e {
            mpsc::TrySendError::Full(_) => "the session is not reading its input".to_string(),
            mpsc::TrySendError::Disconnected(_) => "the session's input is closed".to_string(),
        })
    }

    /// Resize a session's PTY so terminal applications receive SIGWINCH.
    pub fn resize(&self, id: &str, rows: u16, cols: u16) -> Result<(), String> {
        let sessions = self.sessions.lock().unwrap();
        let handle = sessions.get(id).ok_or("no such session")?;
        handle
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())
    }

    /// Remove a managed session and shut its child down gracefully (SIGTERM,
    /// then SIGKILL after a grace period) so CLIs can flush session files.
    pub fn kill(&self, id: &str) {
        direct_inputs().lock().unwrap().remove(id);
        if let Some(handle) = self.sessions.lock().unwrap().remove(id) {
            shutdown_process(handle.pid, handle.exited, handle.killer);
        }
    }

    /// Ids of PTYs still registered with the manager.
    pub fn live_ids(&self) -> Vec<String> {
        self.sessions.lock().unwrap().keys().cloned().collect()
    }
}

/// Collect candidate session files whose creation time falls in [since, until].
/// Creation time (not mtime) prevents an older, concurrently active session
/// from shadowing the file created by the process being detected.
fn files_in_window(
    dir: &std::path::Path,
    since_ms: u64,
    until_ms: u64,
    recurse: bool,
    matches: &dyn Fn(&std::path::Path) -> bool,
    out: &mut Vec<(u64, std::path::PathBuf)>,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        // the dirent's type, not path.is_dir(): no extra stat per entry
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() {
            if recurse {
                files_in_window(&path, since_ms, until_ms, true, matches, out);
            }
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let created = meta
            .created()
            .or_else(|_| meta.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
        // the time window before the matcher: some matchers read the file
        // (omp parses each session header)
        let Some(created) = created.filter(|c| *c >= since_ms && *c <= until_ms) else {
            continue;
        };
        if matches(&path) {
            out.push((created, path));
        }
    }
}

/// UTC calendar date of a ms timestamp (Howard Hinnant's civil_from_days).
fn civil_date(ms: u64) -> (i64, u32, u32) {
    let z = (ms / 86_400_000) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    (y, m, d)
}

/// Turn a session file path into the CLI's resume id for the given kind.
fn derive_session_id(kind: &str, path: &std::path::Path) -> Option<String> {
    let stem = path.file_stem()?.to_string_lossy().to_string();
    match kind {
        // ~/.codex/sessions/.../rollout-<ts>-<uuid>.jsonl -> trailing UUID
        "codex" if stem.len() >= 36 => Some(stem[stem.len() - 36..].to_string()),
        // ~/.omp/agent/sessions/<dir>/<ts>_<id>.jsonl -> the part after '_'
        "omp" => stem.rsplit_once('_').map(|(_, id)| id.to_string()).filter(|id| !id.is_empty()),
        // Claude and OpenCode use the complete file stem.
        _ => Some(stem),
    }
}

/// The `cwd` recorded in an Oh My Pi session header (`{"type":"session",...}`,
/// within the first few lines).
fn omp_session_cwd(path: &std::path::Path) -> Option<String> {
    use std::io::BufRead;
    let file = std::fs::File::open(path).ok()?;
    for line in std::io::BufReader::new(file).lines().take(5).map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if v.get("type").and_then(|t| t.as_str()) == Some("session") {
            return v.get("cwd").and_then(|c| c.as_str()).map(|c| c.to_string());
        }
    }
    None
}

fn select_session_id(
    kind: &str,
    candidates: &mut [(u64, std::path::PathBuf)],
    exclude: &[String],
) -> Option<String> {
    candidates.sort_by_key(|(created, _)| *created);
    let mut seen = std::collections::HashSet::new();
    for (_, path) in candidates {
        let Some(id) = derive_session_id(kind, path) else {
            continue;
        };
        if seen.insert(id.clone()) && !exclude.contains(&id) {
            return Some(id);
        }
    }
    None
}

type SessionStoreSpec = (
    std::path::PathBuf,
    bool,
    Box<dyn Fn(&std::path::Path) -> bool>,
);

/// Detect the session id a CLI created after `since_ms`.
fn detect_cli_session_impl(
    kind: &str,
    cwd: Option<String>,
    since_ms: f64,
    exclude: &[String],
) -> Option<String> {
    let home = std::env::var("HOME").ok()?;
    let since = since_ms as u64;
    let until = since.saturating_add(180_000);

    let (dir, recurse, matcher): SessionStoreSpec = match kind {
        "claude" => (
            crate::util::claude_project_dir(&home, cwd.as_deref().unwrap_or("")),
            false,
            Box::new(|p| p.extension().and_then(|e| e.to_str()) == Some("jsonl")),
        ),
        // Oh My Pi: ~/.omp/agent/sessions/<encoded-cwd>/<ts>_<id>.jsonl (the
        // root moves with PI_CODING_AGENT_DIR). The cwd encoding isn't a
        // documented contract, so scan every project dir one level deep and
        // match the session header's recorded cwd instead.
        "omp" => {
            let root = std::env::var("PI_CODING_AGENT_DIR")
                .ok()
                .filter(|d| !d.is_empty())
                .map(|d| std::path::PathBuf::from(expand_tilde(&d)))
                .unwrap_or_else(|| std::path::PathBuf::from(&home).join(".omp/agent"))
                .join("sessions");
            let want = cwd.filter(|c| !c.is_empty()).map(|c| expand_tilde(&c));
            let mut candidates = Vec::new();
            if let Ok(dirs) = std::fs::read_dir(&root) {
                for d in dirs.flatten().filter(|d| d.path().is_dir()) {
                    files_in_window(&d.path(), since, until, false, &|p: &std::path::Path| {
                        p.extension().and_then(|e| e.to_str()) == Some("jsonl")
                            && want.as_deref().is_none_or(|w| omp_session_cwd(p).as_deref() == Some(w))
                    }, &mut candidates);
                }
            }
            return select_session_id(kind, &mut candidates, exclude);
        }
        // ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl: only the day folders
        // around the launch can hold it (the whole history was walked, three
        // times per launch). A day either side covers the local-date offset.
        "codex" => {
            let root = std::path::PathBuf::from(&home).join(".codex/sessions");
            let mut candidates = Vec::new();
            let day = 86_400_000u64;
            let mut seen = std::collections::HashSet::new();
            for t in [since.saturating_sub(day), since, until, until.saturating_add(day)] {
                let (y, m, d) = civil_date(t);
                let dir = root.join(format!("{y:04}")).join(format!("{m:02}")).join(format!("{d:02}"));
                if seen.insert(dir.clone()) {
                    files_in_window(&dir, since, until, false, &|p: &std::path::Path| {
                        p.extension().and_then(|e| e.to_str()) == Some("jsonl")
                    }, &mut candidates);
                }
            }
            return select_session_id(kind, &mut candidates, exclude);
        }
        // ses_*.json files sit in several storage folders (it varies by
        // version), but message/ and part/ hold 1e5+ per-message files that
        // can never match: walk everything except those
        "opencode" => {
            let root = std::path::PathBuf::from(&home).join(".local/share/opencode/storage");
            let matcher = |p: &std::path::Path| {
                p.extension().and_then(|e| e.to_str()) == Some("json")
                    && p.file_stem().and_then(|s| s.to_str()).is_some_and(|s| s.starts_with("ses_"))
            };
            let mut candidates = Vec::new();
            files_in_window(&root, since, until, false, &matcher, &mut candidates);
            if let Ok(dirs) = std::fs::read_dir(&root) {
                for d in dirs.flatten() {
                    let name = d.file_name();
                    if name == "message" || name == "part" || !d.file_type().is_ok_and(|t| t.is_dir()) {
                        continue;
                    }
                    files_in_window(&d.path(), since, until, true, &matcher, &mut candidates);
                }
            }
            return select_session_id(kind, &mut candidates, exclude);
        }
        _ => return None,
    };

    let mut candidates = Vec::new();
    files_in_window(&dir, since, until, recurse, &matcher, &mut candidates);
    select_session_id(kind, &mut candidates, exclude)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn spawn_session(
    app: AppHandle,
    state: State<'_, SessionManager>,
    id: String,
    command: String,
    terminal_shell: Option<String>,
    command_shell: Option<String>,
    cwd: Option<String>,
    rows: Option<u16>,
    cols: Option<u16>,
) -> Result<(), String> {
    if !valid_session_id(&id) { return Err("invalid session id".to_string()); }
    state.spawn(
        app, id, command, terminal_shell, command_shell, cwd,
        Some(rows.unwrap_or(24).clamp(1, 500)),
        Some(cols.unwrap_or(80).clamp(2, 1000)),
    )
}

#[tauri::command]
pub fn write_session(
    state: State<'_, SessionManager>,
    id: String,
    data: String,
) -> Result<(), String> {
    if !valid_session_id(&id) || data.len() > 1024 * 1024 {
        return Err("invalid session id or input exceeds 1 MB".to_string());
    }
    state.write(&id, &data)
}

#[tauri::command]
pub fn resize_session(
    state: State<'_, SessionManager>,
    id: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    if !valid_session_id(&id) { return Err("invalid session id".to_string()); }
    state.resize(&id, rows.clamp(1, 500), cols.clamp(2, 1000))
}

#[tauri::command]
pub fn kill_session(state: State<'_, SessionManager>, id: String) -> Result<(), String> {
    if !valid_session_id(&id) { return Err("invalid session id".to_string()); }
    state.kill(&id);
    // the ring stays through a plain exit (devices can still read the final
    // screen); an explicit kill/delete drops it
    tap_remove(&id);
    Ok(())
}

#[tauri::command]
pub fn live_sessions(state: State<'_, SessionManager>) -> Vec<String> {
    state.live_ids()
}

#[tauri::command]
pub async fn detect_cli_session(
    kind: String,
    cwd: Option<String>,
    since_ms: f64,
    exclude: Vec<String>,
) -> Result<Option<String>, String> {
    // walks CLI history directories: keep it off the main thread
    crate::util::blocking(move || Ok(detect_cli_session_impl(&kind, cwd, since_ms, &exclude))).await
}

#[cfg(test)]
mod tests {
    use super::{
        coalesce_output, derive_session_id, resolve_login_executable, select_session_id,
        session_launch_spec, tap_push, tap_remove, tap_start, tap_subscribe, valid_session_id, ModeTracker, TAP_RING_CAP,
        SessionHandle, SessionManager, INPUT_QUEUE_CAP,
    };
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;

    /// A live PTY session for write/lock tests, built without an AppHandle.
    /// `wedge` picks a child that never reads its stdin (`sleep`), so writes
    /// block once the PTY input queue fills; otherwise the child is `/bin/cat`,
    /// which drains normally. A reader thread drains the master output so tty
    /// echo can't back up.
    #[cfg(unix)]
    fn spawn_test_session(
        wedge: bool,
    ) -> (SessionHandle, Box<dyn portable_pty::Child + Send + Sync>) {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::Read;
        use super::spawn_input_writer;
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let cmd = if wedge {
            let mut cmd = CommandBuilder::new("/bin/sh");
            // raw-ish mode: canonical input would cap unterminated lines and
            // echo would bounce every byte back at the master
            cmd.args(["-c", "stty -echo -icanon; exec sleep 1000"]);
            cmd
        } else {
            CommandBuilder::new("/bin/cat")
        };
        let child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        });
        let input = spawn_input_writer(pair.master.take_writer().unwrap());
        let killer = child.clone_killer();
        let pid = child.process_id().map(|p| p as i32);
        (
            SessionHandle {
                master: pair.master,
                input,
                killer,
                pid,
                exited: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                generation: 0,
            },
            child,
        )
    }

    #[test]
    fn write_to_unknown_session_errors() {
        let mgr = SessionManager::default();
        assert_eq!(mgr.write("no-such", "x").unwrap_err(), "no such session");
    }

    #[cfg(unix)]
    #[test]
    fn write_to_live_session_succeeds() {
        let mgr = SessionManager::default();
        let (handle, mut child) = spawn_test_session(false);
        mgr.sessions.lock().unwrap().insert("s".to_string(), handle);
        mgr.write("s", "echo hi\n").unwrap();
        mgr.kill("s");
        let _ = child.wait();
    }

    /// A session whose child stops draining stdin must never block `write`
    /// (it runs on the main thread): the queue fills and `write` reports it.
    /// Other sessions' write / resize / kill stay prompt throughout.
    #[cfg(unix)]
    #[test]
    fn wedged_write_does_not_block_other_sessions() {
        use std::sync::Arc;
        let mgr = Arc::new(SessionManager::default());
        let (handle_a, mut child_a) = spawn_test_session(true);
        let (handle_b, mut child_b) = spawn_test_session(false);
        mgr.sessions.lock().unwrap().insert("wedged".to_string(), handle_a);
        mgr.sessions.lock().unwrap().insert("healthy".to_string(), handle_b);

        // The wedged child (`sleep`) never reads stdin. Keep writing 1 MB
        // chunks: each call must return immediately, and once the PTY buffer
        // and the queue are full it must say so instead of blocking.
        let chunk = "x".repeat(1024 * 1024);
        let started = std::time::Instant::now();
        let mut refused = false;
        for _ in 0..(INPUT_QUEUE_CAP * 4) {
            if mgr.write("wedged", &chunk).is_err() {
                refused = true;
                break;
            }
            // give the writer thread a moment to fill the PTY's own buffer
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert!(refused, "a never-read session accepted unbounded input");
        assert!(started.elapsed() < std::time::Duration::from_secs(10), "write blocked");

        let (done_tx, done_rx) = mpsc::channel();
        {
            let mgr = mgr.clone();
            std::thread::spawn(move || {
                mgr.write("healthy", "echo ok\n").unwrap();
                mgr.resize("healthy", 40, 120).unwrap();
                mgr.kill("healthy");
                done_tx.send(()).unwrap();
            });
        }
        done_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("healthy-session operations queued behind a wedged write");

        mgr.kill("wedged");
        let _ = child_a.wait();
        let _ = child_b.wait();
    }

    #[test]
    /// Resolve a guaranteed system shell through an explicit path.
    fn resolves_absolute_terminal_shell() {
        assert_eq!(resolve_login_executable("/bin/sh").unwrap(), "/bin/sh");
    }

    #[test]
    fn mode_tracker_keeps_the_last_mode_of_each_group() {
        let mut t = ModeTracker::default();
        t.feed(b"\x1b[?1049h\x1b[?1000;1006hjunk\x1b[?2004h\x1b[?1003h\x1b[?25l".iter().copied());
        assert_eq!(String::from_utf8(t.prefix()).unwrap(), "\x1b[?25l\x1b[?1003h\x1b[?1006h\x1b[?1049h\x1b[?2004h");
        // a mouse mode turned off wins over the earlier one turned on
        t.feed(b"\x1b[?1000l".iter().copied());
        assert!(!String::from_utf8(t.prefix()).unwrap().contains("1003h"));
        // split across feeds, then a full reset
        t.feed(b"\x1b[?10".iter().copied());
        t.feed(b"49l".iter().copied());
        assert!(String::from_utf8(t.prefix()).unwrap().contains("\x1b[?1049l"));
        t.feed(b"\x1bc".iter().copied());
        assert!(t.prefix().is_empty());
    }

    #[test]
    fn trimmed_backlog_restores_modes_and_starts_on_a_boundary() {
        let id = format!("tap-trim-{}", std::process::id());
        tap_start(&id, 7);
        tap_push(&id, 7, b"\x1b[?1049h\x1b[?1000h\x1b[?1006h");
        let frame = b"\x1b[Hframe line\r\n".repeat(TAP_RING_CAP / 10);
        tap_push(&id, 7, &frame);
        let (backlog, _rx) = tap_subscribe(&id).unwrap();
        let text = String::from_utf8_lossy(&backlog);
        assert!(text.starts_with("\x1b[?1000h\x1b[?1006h\x1b[?1049h"), "{}", &text[..40]);
        let body = &text["\x1b[?1000h\x1b[?1006h\x1b[?1049h".len()..];
        assert!(body.starts_with('\x1b') || body.starts_with("frame"), "{}", &body[..20]);
        assert!(backlog.len() <= TAP_RING_CAP + 64);
        tap_remove(&id);
    }

    #[test]
    fn backlog_keeps_a_mode_switch_split_by_the_trim() {
        let id = format!("tap-split-{}", std::process::id());
        tap_start(&id, 3);
        tap_push(&id, 3, b"\x1b[?1049h");
        // trims exactly the leading `ESC [`, so the ring starts at `?1049h`
        let mut filler = b"\n".to_vec();
        filler.resize(TAP_RING_CAP - 6, b'x');
        tap_push(&id, 3, &filler);
        let (backlog, _rx) = tap_subscribe(&id).unwrap();
        assert!(backlog.starts_with(b"\x1b[?1049hxx"), "{:?}", &backlog[..16]);
        tap_remove(&id);
    }

    #[test]
    fn tap_streams_exist_only_for_valid_live_session_generations() {
        let id = format!("tap-test-{}", std::process::id());
        tap_remove(&id);
        assert!(tap_subscribe(&id).is_none());
        tap_start(&id, 1);
        assert!(tap_subscribe(&id).is_some());
        tap_remove(&id);
        assert!(valid_session_id("session-abc_123"));
        assert!(!valid_session_id("../../escape"));
    }

    #[test]
    /// Reject a missing shell instead of silently falling back to another
    /// executable.
    fn rejects_missing_terminal_shell() {
        assert!(resolve_login_executable("yaam-shell-that-does-not-exist").is_err());
    }

    #[test]
    /// A wrapped command runs through `/bin/sh -lc` with no SHELL override.
    fn builds_wrapped_command_launch_spec() {
        let (exe, args, shell) = session_launch_spec("echo hi", None, None).unwrap();
        assert_eq!(exe, "/bin/sh");
        assert_eq!(args, vec!["-lc".to_string(), "echo hi".to_string()]);
        assert!(shell.is_none());
    }

    #[test]
    /// A terminal shell launches directly as a login+interactive shell.
    fn builds_direct_terminal_launch_spec() {
        let (exe, args, shell) = session_launch_spec("", Some("/bin/sh"), None).unwrap();
        assert_eq!(exe, "/bin/sh");
        assert_eq!(args, vec!["-l".to_string(), "-i".to_string()]);
        assert_eq!(shell.as_deref(), Some("/bin/sh"));
    }

    #[test]
    /// A selected command shell loads its login and interactive environment
    /// before executing the requested command.
    fn builds_selected_shell_command_launch_spec() {
        let (exe, args, shell) = session_launch_spec("echo hi", None, Some("/bin/sh")).unwrap();
        assert_eq!(exe, "/bin/sh");
        assert_eq!(args, vec!["-l", "-i", "-c", "echo hi"]);
        assert_eq!(shell.as_deref(), Some("/bin/sh"));
    }

    #[test]
    fn derives_session_ids_per_cli() {
        assert_eq!(
            derive_session_id(
                "codex",
                Path::new(
                    "/x/rollout-2026-03-29T22-06-43-019d3d23-176a-7663-baaa-fdc8cef1e988.jsonl"
                )
            ),
            Some("019d3d23-176a-7663-baaa-fdc8cef1e988".to_string()),
        );
        assert_eq!(
            derive_session_id("claude", Path::new("/x/abc-123-def.jsonl")),
            Some("abc-123-def".to_string()),
        );
        assert_eq!(
            derive_session_id("opencode", Path::new("/x/ses_1a8d3093dffeV2rBjv.json")),
            Some("ses_1a8d3093dffeV2rBjv".to_string()),
        );
        assert_eq!(
            derive_session_id(
                "omp",
                Path::new("/x/2026-10-15T14-45-37-007Z_01a14006-9a6f-7000-9dd8-0cf86cffe79a.jsonl")
            ),
            Some("01a14006-9a6f-7000-9dd8-0cf86cffe79a".to_string()),
        );
    }

    #[test]
    fn reads_the_omp_session_header_cwd() {
        let dir = std::env::temp_dir().join(format!("yaam-omp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("2026-10-15T14-45-37-007Z_abc.jsonl");
        std::fs::write(
            &file,
            "{\"type\":\"title\",\"title\":\"t\"}\n{\"type\":\"session\",\"id\":\"abc\",\"cwd\":\"/w/my_app\"}\n",
        )
        .unwrap();
        assert_eq!(super::omp_session_cwd(&file).as_deref(), Some("/w/my_app"));
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn selects_the_earliest_unclaimed_session() {
        let mut candidates = vec![
            (30, PathBuf::from("/x/third.jsonl")),
            (10, PathBuf::from("/x/first.jsonl")),
            (20, PathBuf::from("/x/second.jsonl")),
        ];
        let excluded = vec!["first".to_string()];

        assert_eq!(
            select_session_id("claude", &mut candidates, &excluded).as_deref(),
            Some("second")
        );
    }

    #[test]
    /// While streaming, chunks that arrive within the window join one event,
    /// and a closed sender still hands back what was collected.
    fn coalesce_until_collects_chunks_arriving_within_the_window() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(8);
        let sender = std::thread::spawn(move || {
            for c in [b"b", b"c"] {
                std::thread::sleep(std::time::Duration::from_millis(3));
                tx.send(c.to_vec()).unwrap();
            }
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(200);
        let (merged, closed) = super::coalesce_until(b"a".to_vec(), &rx, 64 * 1024, deadline);
        sender.join().unwrap();
        assert_eq!(merged, b"abc");
        assert!(closed);
    }

    #[test]
    /// When the webview keeps up, each chunk is emitted on its own — nothing to
    /// coalesce because the queue is empty by the time the emitter drains.
    fn coalesce_emits_single_chunk_when_queue_is_empty() {
        let (_tx, rx) = mpsc::sync_channel::<Vec<u8>>(4);
        let (merged, count) = coalesce_output(b"hello".to_vec(), &rx, 64 * 1024);
        assert_eq!(merged, b"hello");
        assert_eq!(count, 1);
    }

    #[test]
    /// A burst that is already queued gets merged into one buffer, in order.
    fn coalesce_merges_backed_up_chunks_in_order() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(8);
        tx.send(b"bb".to_vec()).unwrap();
        tx.send(b"cc".to_vec()).unwrap();
        let (merged, count) = coalesce_output(b"aa".to_vec(), &rx, 64 * 1024);
        assert_eq!(merged, b"aabbcc");
        assert_eq!(count, 3);
    }

    #[test]
    /// Coalescing stops once the buffer reaches the byte cap, leaving the rest
    /// queued for the next event (may overshoot by at most one chunk).
    fn coalesce_respects_the_byte_cap() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(8);
        tx.send(vec![b'b'; 3]).unwrap();
        tx.send(vec![b'c'; 3]).unwrap();
        // cap of 4: first chunk (3) is under the cap, pull one more (→6 ≥ 4, stop)
        let (merged, count) = coalesce_output(vec![b'a'; 3], &rx, 4);
        assert_eq!(count, 2);
        assert_eq!(merged.len(), 6);
        // the third chunk is still queued
        assert_eq!(rx.recv().unwrap(), vec![b'c'; 3]);
    }

    #[test]
    fn does_not_select_an_excluded_duplicate_id() {
        let id = "019d3d23-176a-7663-baaa-fdc8cef1e988";
        let mut candidates = vec![
            (10, PathBuf::from(format!("/x/rollout-a-{id}.jsonl"))),
            (20, PathBuf::from(format!("/x/rollout-b-{id}.jsonl"))),
        ];

        assert_eq!(
            select_session_id("codex", &mut candidates, &[id.to_string()]),
            None
        );
    }

    #[test]
    fn civil_date_matches_known_days() {
        assert_eq!(super::civil_date(0), (1970, 1, 1));
        assert_eq!(super::civil_date(1_709_164_800_000), (2024, 2, 29));
        assert_eq!(super::civil_date(1_795_305_600_000), (2026, 11, 22));
    }
}

