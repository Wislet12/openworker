//! OpenWorker desktop shell.
//!
//! Tauri is a thin native window over the existing React SPA. It:
//!   1. picks a free localhost port and starts the Python `openworker-server` as a managed
//!      sidecar on that port (so it never clashes with a hand-run server on 8765);
//!   2. injects `window.__COWORKER_HTTP__` / `__COWORKER_WS__` before the SPA loads, so
//!      `api.ts` talks to the sidecar (single codebase — the browser build still hits 8765);
//!   3. lives in the system tray: closing the window hides it (keeps MyHelper + the scheduler
//!      running); only tray → Quit stops the sidecar;
//!   4. exposes native commands: folder picker, autostart (open-at-login), and keep-awake
//!      (caffeinate, so scheduled tasks fire while the Mac is idle);
//!   5. optionally starts the OpenWorker Companion — a Node service that adds Composio tools,
//!      Codex OAuth and voice to the STANDALONE app (JARVIS closed). It is strictly additive:
//!      no companion means the app behaves exactly as it always has.
//!
//! The sidecar inherits this process's environment, so a shell-launched `npm run tauri dev`
//! passes `OPENAI_API_KEY` through. A Finder-launched app has no shell env — there the key
//! comes from the SecretStore (Settings tab), see `coworker.providers.resolve_api_key`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
#[cfg(target_os = "windows")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ocw_stt::{Dictation, DownloadProgress};
use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;

/// The sidecar server child — killed on exit (orphaned servers have bitten us before).
struct ServerProcess(Mutex<Option<Child>>);
/// The active keep-awake guard while keep-awake is on (None when off). Dropping the guard
/// releases the hold (kills `caffeinate` on macOS, clears the execution state on Windows).
struct KeepAwake(Mutex<Option<KeepAwakeGuard>>);

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(8765)
}

/// A resolved entrypoint plus every path that was tried. A failed resolution has to be able to
/// say WHERE it looked — otherwise the window is a bare connection error and the packaging gap
/// behind it is invisible.
struct ResolvedPath {
    path: Option<PathBuf>,
    tried: Vec<PathBuf>,
}

/// The startup report is written in terms of the sidecar, so keep its own name for it.
type ServerBin = ResolvedPath;

/// First existing candidate, recording everything examined up to and including the hit.
/// Resolution stops there, so `tried` never lists paths the launcher would not have reached.
fn resolve_first(candidates: Vec<PathBuf>) -> ResolvedPath {
    let mut tried: Vec<PathBuf> = Vec::new();
    for candidate in candidates {
        if candidate.as_os_str().is_empty() || tried.contains(&candidate) {
            continue;
        }
        let found = candidate.is_file();
        tried.push(candidate.clone());
        if found {
            return ResolvedPath {
                path: Some(candidate),
                tried,
            };
        }
    }
    ResolvedPath { path: None, tried }
}

/// Path to the server entrypoint. Resolution order:
///   1. `COWORKER_SERVER_BIN` env override.
///   2. The bundled onedir sidecar shipped via Tauri `resources` (production): the
///      `sidecar/` folder lands in Contents/Resources on macOS and in the install dir
///      (next to the app exe) on Windows.
///   3. Legacy onefile slot: `openworker-server[.exe]` next to the app binary (pre-onedir
///      builds used Tauri externalBin).
///   4. Dev fallback: the repo venv and the PyInstaller onedir under `packaging/dist`,
///      relative to this crate (`src-tauri` → `platform/`).
///
/// Every candidate is absolute — derived from `current_exe()` or `CARGO_MANIFEST_DIR`, never
/// from the process CWD. A desktop shortcut's "Start in" directory must not be able to decide
/// whether the app finds its own server.
fn resolve_server_bin() -> ServerBin {
    let exe_name = if cfg!(windows) {
        "openworker-server.exe"
    } else {
        "openworker-server"
    };
    let mut tried = Vec::new();
    if let Ok(p) = std::env::var("COWORKER_SERVER_BIN") {
        tried.push(PathBuf::from(p));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // macOS: Contents/MacOS/<app> → Contents/Resources/sidecar/; Windows: resources
            // unpack next to the exe, so <install>/sidecar/.
            tried.push(dir.join("sidecar").join(exe_name));
            if let Some(parent) = dir.parent() {
                tried.push(parent.join("Resources").join("sidecar").join(exe_name));
                // Layouts that nest the shell one level below the payload (an installer that
                // drops the exe into bin/, the JARVIS resources tree) keep the onedir above.
                tried.push(parent.join("sidecar").join(exe_name));
            }
            tried.push(dir.join(exe_name)); // legacy onefile externalBin slot
        }
    }
    let platform = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let venv_bin = if cfg!(windows) { "Scripts" } else { "bin" };
    tried.push(platform.join(".venv").join(venv_bin).join(exe_name));
    tried.push(
        platform
            .join("packaging")
            .join("dist")
            .join("openworker-server")
            .join(exe_name),
    );
    let path = tried.iter().find(|candidate| candidate.exists()).cloned();
    ServerBin { path, tried }
}

/// The directories a bundled/companion payload can sit in, given the app executable. Windows
/// unpacks resources next to the exe; a macOS bundle puts them in `Contents/Resources`; an
/// installer that drops the shell into `bin/` keeps the payload one level up.
fn payload_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(dir.to_path_buf());
            if let Some(parent) = dir.parent() {
                roots.push(parent.join("Resources"));
                roots.push(parent.to_path_buf());
            }
        }
    }
    roots
}

/// Node runtime for the companion: `OPENWORKER_NODE_BIN` → a runtime bundled next to the app →
/// PATH → the stock installer locations. The last rung matters because a GUI launched from
/// Explorer/Finder inherits no login-shell PATH, so a perfectly normal Node install is invisible
/// to `Command::new("node")`. Every candidate is absolute — a desktop shortcut's "Start in"
/// directory must not decide whether the companion runs.
fn resolve_node_bin() -> ResolvedPath {
    let exe_name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(configured) = std::env::var("OPENWORKER_NODE_BIN") {
        if !configured.trim().is_empty() {
            candidates.push(PathBuf::from(configured));
        }
    }
    for root in payload_roots() {
        candidates.push(root.join("companion-runtime").join(exe_name));
    }
    if let Some(search) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&search).map(|dir| dir.join(exe_name)));
    }
    #[cfg(windows)]
    {
        for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Ok(base) = std::env::var(key) {
                candidates.push(PathBuf::from(base).join("nodejs").join(exe_name));
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let local = PathBuf::from(local);
            candidates.push(local.join("Programs").join("nodejs").join(exe_name));
            candidates.push(local.join("Volta").join("bin").join(exe_name));
            candidates.push(local.join("fnm_multishells").join(exe_name));
        }
    }
    #[cfg(not(windows))]
    {
        for base in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/opt/local/bin"] {
            candidates.push(PathBuf::from(base).join(exe_name));
        }
        if let Ok(home) = std::env::var("HOME") {
            candidates.push(PathBuf::from(&home).join(".volta/bin").join(exe_name));
            candidates.push(PathBuf::from(&home).join(".local/bin").join(exe_name));
        }
    }
    resolve_first(candidates)
}

/// The companion entrypoint: staged as `companion/server.mjs` beside the app, with the repo
/// checkout as the dev fallback (`src-tauri` → `integrations/openworker/`).
fn resolve_companion_script() -> ResolvedPath {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(configured) = std::env::var("OPENWORKER_COMPANION_SCRIPT") {
        if !configured.trim().is_empty() {
            candidates.push(PathBuf::from(configured));
        }
    }
    for root in payload_roots() {
        candidates.push(root.join("companion").join("server.mjs"));
    }
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../companion")
            .join("server.mjs"),
    );
    resolve_first(candidates)
}

/// Mirror of `coworker.secrets.state_dir()` so the shell and server agree on `desktop.json`.
/// Windows: `%APPDATA%\coworker`; POSIX: `~/.config/coworker`. `COWORKER_STATE_DIR` overrides.
fn state_dir() -> PathBuf {
    if let Ok(d) = std::env::var("COWORKER_STATE_DIR") {
        return PathBuf::from(d);
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("coworker");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".config").join("coworker")
}

fn desktop_prefs_path() -> PathBuf {
    state_dir().join("desktop.json")
}

fn log_path(name: &str) -> PathBuf {
    state_dir().join("logs").join(name)
}

/// A child's log file under `<state_dir>/logs`, fresh per launch with the previous
/// run kept as `.old`. None (→ /dev/null) only if the directory can't be created —
/// logging must never block startup.
fn launch_log_file(name: &str) -> Option<std::fs::File> {
    let dir = state_dir().join("logs");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(name);
    if path.exists() {
        let _ = std::fs::rename(&path, dir.join(format!("{name}.old")));
    }
    std::fs::File::create(&path).ok()
}

fn server_log_file() -> Option<std::fs::File> {
    launch_log_file("openworker-server.log")
}

/// Desktop-shell diagnostics must survive a GUI launch with no attached console.
/// Keep these separate from the sidecar log, which is replaced for every server launch.
fn desktop_log(message: &str) {
    let dir = state_dir().join("logs");
    if std::fs::create_dir_all(&dir).is_ok() {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("openworker-desktop.log"))
        {
            let _ = writeln!(file, "{message}");
        }
    }
}

/// Last `lines` lines of a child log. When the server dies at import time this is the only
/// artefact that says why, so the startup report carries it into the window.
fn log_tail(name: &str, lines: usize) -> String {
    let text = std::fs::read_to_string(log_path(name)).unwrap_or_default();
    if text.trim().is_empty() {
        return "(empty — the process produced no output)".to_owned();
    }
    let tail: Vec<&str> = text.lines().rev().take(lines).collect();
    tail.into_iter().rev().collect::<Vec<_>>().join("\n")
}

fn server_log_tail(lines: usize) -> String {
    log_tail("openworker-server.log", lines)
}

/// One loopback GET. The shell needs a liveness probe, not an HTTP client — pulling in a real
/// one for four lines of request would add minutes to every build.
fn http_ok(port: u16, path: &str, bearer: Option<&str>) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let auth = bearer
        .map(|token| format!("Authorization: Bearer {token}\r\n"))
        .unwrap_or_default();
    let request =
        format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth}Connection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut head = Vec::new();
    let mut chunk = [0u8; 64];
    while head.len() < 16 {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => head.extend_from_slice(&chunk[..n]),
        }
    }
    String::from_utf8_lossy(&head).starts_with("HTTP/1.1 200")
}

fn health_ok(port: u16) -> bool {
    http_ok(port, "/v1/health", None)
}

/// One loopback request with a body and a real response. Same reasoning as `http_ok` — the shell
/// needs two small calls, not an HTTP stack. The body is taken from `Content-Length`, which the
/// companion always sends: reading to EOF instead loses whole responses, because Node resets the
/// connection after the last write and a 93 KB WAV came back as ECONNRESET rather than bytes.
fn http_call(
    port: u16,
    method: &str,
    path: &str,
    bearer: &str,
    json_body: Option<String>,
) -> Result<(u16, Vec<u8>), String> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2))
        .map_err(|e| format!("The OpenWorker Companion is not reachable on 127.0.0.1:{port}: {e}"))?;
    // Synthesis shells out to the system speech engine; a first, cold voice is not instant.
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let body = json_body.unwrap_or_default();
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {bearer}\r\nConnection: close\r\n"
    );
    if !body.is_empty() {
        request.push_str("Content-Type: application/json\r\n");
        request.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    request.push_str("\r\n");
    request.push_str(&body);
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("The OpenWorker Companion refused the request: {e}"))?;

    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut head_end = None;
    let mut expected: Option<usize> = None;
    loop {
        if head_end.is_none() {
            head_end = raw.windows(4).position(|window| window == b"\r\n\r\n");
            if let Some(end) = head_end {
                expected = String::from_utf8_lossy(&raw[..end])
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())?
                    });
            }
        }
        // Stop the moment the declared body is complete — waiting for EOF is what turned a
        // perfectly good response into a connection reset.
        if let (Some(end), Some(length)) = (head_end, expected) {
            if raw.len() >= end + 4 + length {
                break;
            }
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => raw.extend_from_slice(&chunk[..read]),
            // A reset after the full body has landed is the peer hanging up, not a failure.
            Err(error) => {
                if head_end.is_some() && expected.is_none() {
                    break;
                }
                return Err(format!("The OpenWorker Companion stopped answering: {error}"));
            }
        }
    }

    let head_end =
        head_end.ok_or_else(|| "The OpenWorker Companion sent a malformed response.".to_owned())?;
    let status = String::from_utf8_lossy(&raw[..head_end])
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "The OpenWorker Companion sent no status line.".to_owned())?;
    Ok((status, raw[head_end + 4..].to_vec()))
}

/// The companion answers failures with `{"error":{"message":…}}` — 503 when a lane has no
/// backing dependency, 502 when synthesis itself failed. The GUI shows that message verbatim, so
/// carry it through rather than flattening it into something generic.
fn companion_error(status: u16, body: &[u8]) -> String {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|payload| {
            payload
                .get("error")?
                .get("message")?
                .as_str()
                .map(|message| message.to_owned())
        })
        .filter(|message| !message.trim().is_empty())
        .unwrap_or_else(|| format!("The OpenWorker Companion answered {status}."))
}

/// Poll `/v1/health` until it answers or the budget runs out. Windows cold starts page the
/// whole PyInstaller onedir off disk, so the budget is deliberately generous — it only ever
/// elapses when the sidecar is genuinely dead.
fn wait_for_health(port: u16, budget: Duration) -> bool {
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        if health_ok(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    false
}

/// Is anything listening where `url` points? Used only to catch a shell built without
/// `--features custom-protocol`, whose window is aimed at a Vite dev server that will never
/// exist outside `tauri dev`.
fn url_reachable(url: &tauri::Url) -> bool {
    use std::net::ToSocketAddrs;
    let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
        return false;
    };
    (host, port)
        .to_socket_addrs()
        .map(|addrs| {
            addrs
                .into_iter()
                .any(|addr| TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok())
        })
        .unwrap_or(false)
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

// -- the OpenWorker Companion ------------------------------------------------------------------
// A Node ESM service started beside the Python sidecar. It adds Composio tools, Codex OAuth as a
// model provider, voice mode and dictation to the STANDALONE app — the capabilities that
// otherwise only exist while JARVIS is running. Everything here is best-effort by contract: no
// Node, no script, or a companion that never reports ready leaves the app exactly as it is
// today. A companion problem is never a startup failure.

const COMPANION_LOG: &str = "openworker-companion.log";
const COMPANION_READY_PREFIX: &str = "COMPANION_READY ";

/// What the GUI is told about the companion. The bearer token is deliberately absent — the
/// companion hands it out itself (and writes it 0600 into the state directory), so it never
/// travels through a command that any page in the webview can invoke.
#[derive(Clone, Serialize)]
struct CompanionStatus {
    running: bool,
    port: Option<u16>,
    features: serde_json::Value,
    node_path: Option<String>,
    script_path: Option<String>,
    /// `"<kind>: <absolute path>"`, in probe order, up to and including the one that was used.
    candidates_tried: Vec<String>,
    last_error: Option<String>,
    log_path: String,
}

struct CompanionResolution {
    node: Option<PathBuf>,
    script: Option<PathBuf>,
    candidates: Vec<String>,
    gap: Option<String>,
}

fn resolve_companion() -> CompanionResolution {
    let node = resolve_node_bin();
    let script = resolve_companion_script();
    let mut candidates = Vec::new();
    candidates.extend(node.tried.iter().map(|p| format!("node: {}", p.display())));
    candidates.extend(
        script
            .tried
            .iter()
            .map(|p| format!("companion: {}", p.display())),
    );
    let gap = match (&node.path, &script.path) {
        (None, None) => Some(
            "no Node runtime and no companion/server.mjs were found; the standalone app runs \
             without Composio, Codex sign-in and voice"
                .to_owned(),
        ),
        (None, _) => Some(
            "no Node runtime was found — install Node, or point OPENWORKER_NODE_BIN at one"
                .to_owned(),
        ),
        (_, None) => Some(
            "companion/server.mjs is not staged next to the app (reinstall, or set \
             OPENWORKER_COMPANION_SCRIPT)"
                .to_owned(),
        ),
        _ => None,
    };
    CompanionResolution {
        node: node.path,
        script: script.path,
        candidates,
        gap,
    }
}

enum CompanionSignal {
    /// The JSON payload of the single `COMPANION_READY {...}` line.
    Ready(String),
    /// stdout closed before a ready line arrived — the companion died on startup.
    Ended,
}

/// Kill a child and everything it spawned. The companion shells out (the `codex` CLI, model
/// helpers) and on Windows a plain kill leaves those grandchildren running after the app is
/// gone — orphaned processes have bitten this project before.
fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

struct Companion {
    sidecar_port: u16,
    child: Mutex<Option<Child>>,
    status: Mutex<CompanionStatus>,
    /// Held shell-side only. Every companion route is bearer-gated, and handing the token to the
    /// webview would make it readable by any page loaded there — so the shell keeps it and
    /// exposes the two routes the GUI needs as commands instead.
    token: Mutex<Option<String>>,
}

impl Companion {
    /// Resolve up front, start later. A fatal sidecar failure means the companion never runs at
    /// all, and the startup report should still be able to say where its runtime would have come
    /// from instead of showing an empty section.
    fn new(sidecar_port: u16) -> Self {
        let resolution = resolve_companion();
        Companion {
            sidecar_port,
            child: Mutex::new(None),
            token: Mutex::new(None),
            status: Mutex::new(CompanionStatus {
                running: false,
                port: None,
                features: serde_json::json!({}),
                node_path: resolution.node.as_ref().map(|p| p.display().to_string()),
                script_path: resolution.script.as_ref().map(|p| p.display().to_string()),
                candidates_tried: resolution.candidates,
                last_error: Some(resolution.gap.unwrap_or_else(|| {
                    "not started yet — the companion waits for the server sidecar".to_owned()
                })),
                log_path: log_path(COMPANION_LOG).display().to_string(),
            }),
        }
    }

    fn status(&self) -> CompanionStatus {
        self.status.lock().unwrap().clone()
    }

    fn stop(&self) {
        *self.token.lock().unwrap() = None;
        if let Some(mut child) = self.child.lock().unwrap().take() {
            kill_tree(&mut child);
        }
    }

    /// Where to call the companion, or why you can't. Locks are taken one at a time — a guard
    /// held across another lock is how a deadlock gets written by accident.
    fn endpoint(&self) -> Result<(u16, String), String> {
        let (running, port, last_error) = {
            let status = self.status.lock().unwrap();
            (status.running, status.port, status.last_error.clone())
        };
        let token = self.token.lock().unwrap().clone();
        match (running, port, token) {
            (true, Some(port), Some(token)) => Ok((port, token)),
            _ => Err(last_error
                .unwrap_or_else(|| "The OpenWorker Companion is not running.".to_owned())),
        }
    }

    /// Spawn the companion and block until it reports ready. Only ever called off the UI thread:
    /// the ready budget is 30s and a slow first run (cold page-in, npm cache) can use it.
    fn start(&self) -> CompanionStatus {
        self.stop();
        let resolution = resolve_companion();
        let mut status = CompanionStatus {
            running: false,
            port: None,
            features: serde_json::json!({}),
            node_path: resolution.node.as_ref().map(|p| p.display().to_string()),
            script_path: resolution.script.as_ref().map(|p| p.display().to_string()),
            candidates_tried: resolution.candidates,
            last_error: resolution.gap,
            log_path: log_path(COMPANION_LOG).display().to_string(),
        };
        let (Some(node), Some(script)) = (resolution.node, resolution.script) else {
            desktop_log(&format!(
                "companion not started: {}",
                status.last_error.clone().unwrap_or_default()
            ));
            *self.status.lock().unwrap() = status.clone();
            return status;
        };

        let mut command = Command::new(&node);
        command
            .arg(&script)
            .arg("--state-dir")
            .arg(state_dir())
            .arg("--openworker")
            .arg(format!("http://127.0.0.1:{}", self.sidecar_port))
            // A piped stdin is the orphan guard: the companion exits on EOF, so an abrupt shell
            // death (crash, dev-watcher restart) closes the write end and takes it down with us.
            // The handle stays open exactly as long as the stored Child does.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        // The companion resolves its vendored modules from its own directory; anchoring it there
        // also keeps a shortcut's "Start in" out of the picture.
        if let Some(dir) = script.parent() {
            command.current_dir(dir);
        }
        let log = launch_log_file(COMPANION_LOG);
        match log.as_ref().and_then(|file| file.try_clone().ok()) {
            Some(errors) => {
                command.stderr(Stdio::from(errors));
            }
            None => {
                command.stderr(Stdio::null());
            }
        }
        // CREATE_NO_WINDOW: node is a console binary and this GUI app has no console, so without
        // it every launch flashes a terminal.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                status.last_error = Some(format!("could not start {}: {error}", node.display()));
                desktop_log(&format!(
                    "companion spawn failed: {}",
                    status.last_error.clone().unwrap_or_default()
                ));
                *self.status.lock().unwrap() = status.clone();
                return status;
            }
        };
        desktop_log(&format!(
            "companion starting: node={} script={} openworker=http://127.0.0.1:{}",
            node.display(),
            script.display(),
            self.sidecar_port
        ));

        let (tx, rx) = std::sync::mpsc::channel::<CompanionSignal>();
        if let Some(stdout) = child.stdout.take() {
            let mut sink = log;
            std::thread::spawn(move || {
                let mut announced = false;
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(sink) = sink.as_mut() {
                        let _ = writeln!(sink, "{line}");
                    }
                    if !announced {
                        if let Some(payload) = line.strip_prefix(COMPANION_READY_PREFIX) {
                            announced = true;
                            let _ = tx.send(CompanionSignal::Ready(payload.trim().to_owned()));
                        }
                    }
                }
                if !announced {
                    let _ = tx.send(CompanionSignal::Ended);
                }
            });
        }

        match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(CompanionSignal::Ready(payload)) => match serde_json::from_str::<serde_json::Value>(&payload) {
                Ok(ready) => {
                    let port = ready.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
                    let token = ready
                        .get("token")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_owned();
                    // Ready is the companion's own claim; one authenticated /health makes it a
                    // fact. A half-started companion is worse than none, so a failed probe is
                    // reported and the process is taken down rather than left half-alive.
                    let healthy = port != 0
                        && (0..6).any(|attempt| {
                            if attempt > 0 {
                                std::thread::sleep(Duration::from_millis(400));
                            }
                            http_ok(port, "/health", Some(&token))
                        });
                    if healthy {
                        status.running = true;
                        status.port = Some(port);
                        status.features = ready
                            .get("features")
                            .cloned()
                            .unwrap_or_else(|| serde_json::json!({}));
                        status.last_error = None;
                        *self.token.lock().unwrap() = Some(token);
                    } else {
                        status.last_error = Some(format!(
                            "the companion announced port {port} but /health never answered"
                        ));
                    }
                }
                Err(error) => {
                    status.last_error =
                        Some(format!("unreadable COMPANION_READY line: {error}"));
                }
            },
            Ok(CompanionSignal::Ended) => {
                status.last_error = Some(
                    "the companion exited before reporting ready; see openworker-companion.log"
                        .to_owned(),
                );
            }
            Err(_) => {
                status.last_error =
                    Some("the companion did not report ready within 30 seconds".to_owned());
            }
        }

        if status.running {
            desktop_log(&format!(
                "companion ready on port {}",
                status.port.unwrap_or(0)
            ));
            *self.child.lock().unwrap() = Some(child);
        } else {
            desktop_log(&format!(
                "companion unavailable: {}",
                status.last_error.clone().unwrap_or_default()
            ));
            kill_tree(&mut child);
        }
        *self.status.lock().unwrap() = status.clone();
        status
    }
}

/// The companion block of the startup report. Explicitly informational: a companion problem
/// costs the standalone app its Composio tools, Codex sign-in and voice, and nothing else.
/// Read next to a fatal sidecar failure it must not look like part of the failure.
fn companion_section(status: &CompanionStatus) -> String {
    let state = if status.running {
        format!(
            "Running on 127.0.0.1:{}.",
            status.port.map(|p| p.to_string()).unwrap_or_default()
        )
    } else {
        format!(
            "Not running — {}",
            status
                .last_error
                .clone()
                .unwrap_or_else(|| "no reason was recorded.".to_owned())
        )
    };
    let tried = status
        .candidates_tried
        .iter()
        .map(|candidate| {
            let target = candidate.split_once(": ").map(|(_, p)| p).unwrap_or(candidate);
            let mark = if Path::new(target).is_file() {
                "found"
            } else {
                "missing"
            };
            format!(
                "<li><span class=\"{mark}\">{mark}</span><code>{}</code></li>",
                escape_html(candidate)
            )
        })
        .collect::<Vec<_>>()
        .join("");
    format!(
        r#"<h2>Companion <span class="optional">optional — the app works without it</span></h2>
<p class="note">The companion adds Composio tools, Codex sign-in and voice to the standalone app.
Nothing else on this page depends on it, and OpenWorker itself is unaffected when it is missing.</p>
<p class="note">{state}</p>
<ul>{tried}</ul>
<h2>Companion log — openworker-companion.log</h2>
<pre>{log}</pre>"#,
        state = escape_html(&state),
        tried = tried,
        log = escape_html(&log_tail(COMPANION_LOG, 20)),
    )
}

/// The in-window startup failure report. A webview that cannot reach its content shows the
/// browser's own "can't reach this page", which names neither the sidecar, nor the paths that
/// were tried, nor the log — a full debugging session was lost to exactly that on Windows.
fn diagnostic_page(
    headline: &str,
    detail: &str,
    server: &ServerBin,
    companion: &CompanionStatus,
) -> String {
    let tried = server
        .tried
        .iter()
        .map(|candidate| {
            let mark = if candidate.exists() { "found" } else { "missing" };
            format!(
                "<li><span class=\"{mark}\">{mark}</span><code>{}</code></li>",
                escape_html(&candidate.display().to_string())
            )
        })
        .collect::<Vec<_>>()
        .join("");
    let logs = state_dir().join("logs");
    format!(
        r#"<!doctype html><meta charset="utf-8"><title>OpenWorker — startup failed</title>
<style>
:root {{ color-scheme: dark; }}
body {{ margin: 0; padding: 48px 56px; font: 14px/1.6 -apple-system, "Segoe UI", system-ui, sans-serif;
        background: #101114; color: #e6e7ea; }}
h1 {{ font-size: 22px; margin: 0 0 6px; }}
p.detail {{ color: #b6b9c2; margin: 0 0 28px; max-width: 70ch; }}
h2 {{ font-size: 12px; letter-spacing: .08em; text-transform: uppercase; color: #8b8f9a;
      margin: 28px 0 10px; }}
span.optional {{ margin-left: 10px; padding: 2px 8px; border-radius: 999px; letter-spacing: .02em;
      text-transform: none; font-size: 10.5px; color: #cbd0da; background: #23262e;
      border: 1px solid #2e323c; }}
p.note {{ color: #b6b9c2; margin: 0 0 10px; max-width: 78ch; }}
ul {{ list-style: none; margin: 0; padding: 0; }}
li {{ padding: 5px 0; border-bottom: 1px solid #1e2027; }}
span.found {{ color: #6ee7a8; }}
span.missing {{ color: #6c7079; }}
li span {{ display: inline-block; width: 72px; font-size: 11px; text-transform: uppercase; }}
code {{ font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 12.5px; }}
pre {{ background: #17191f; border: 1px solid #23262e; border-radius: 8px; padding: 14px 16px;
       overflow: auto; font-size: 12.5px; margin: 0; white-space: pre-wrap; }}
</style>
<h1>{headline}</h1>
<p class="detail">{detail}</p>
<h2>Server candidates tried</h2>
<ul>{tried}</ul>
<h2>Sidecar log — openworker-server.log</h2>
<pre>{log_tail}</pre>
{companion}
<h2>Full logs</h2>
<pre>{logs}</pre>
"#,
        headline = escape_html(headline),
        detail = detail,
        tried = tried,
        log_tail = escape_html(&server_log_tail(40)),
        companion = companion_section(companion),
        logs = escape_html(&logs.display().to_string()),
    )
}

/// Serve one page from a throwaway localhost listener and hand back its URL. WebView2 blocks
/// top-level `data:` navigation, and the embedded assets are exactly what may be missing, so a
/// startup failure needs an origin of its own to render on.
fn serve_diagnostic(html: String) -> Option<tauri::Url> {
    let listener = TcpListener::bind("127.0.0.1:0").ok()?;
    let url = format!("http://{}/", listener.local_addr().ok()?).parse().ok()?;
    std::thread::spawn(move || {
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
            html.len()
        );
        // Reloads and the favicon fetch keep arriving for as long as the window is open, so
        // this serves the same page forever rather than accepting once.
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
            let _ = stream.read(&mut [0u8; 1024]);
            let _ = stream.write_all(response.as_bytes());
        }
    });
    Some(url)
}

fn read_keep_awake_pref() -> bool {
    std::fs::read_to_string(desktop_prefs_path())
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("keep_awake").and_then(|b| b.as_bool()))
        .unwrap_or(false)
}

fn write_keep_awake_pref(enabled: bool) {
    let path = desktop_prefs_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(
        &path,
        serde_json::json!({ "keep_awake": enabled }).to_string(),
    );
}

// -- keep-awake: hold off idle + system sleep so the scheduler keeps firing -------------------
// Cross-platform behind a uniform `start_keep_awake() -> Option<KeepAwakeGuard>`; dropping the
// guard releases the hold. macOS uses the built-in `caffeinate`; Windows uses the
// SetThreadExecutionState API (a dedicated thread holds ES_CONTINUOUS so the state survives
// regardless of which Tauri worker thread toggled it); other platforms are a no-op.

#[cfg(target_os = "macos")]
struct KeepAwakeGuard(Child);

#[cfg(target_os = "macos")]
impl Drop for KeepAwakeGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

#[cfg(target_os = "macos")]
fn start_keep_awake() -> Option<KeepAwakeGuard> {
    Command::new("caffeinate")
        .args(["-i", "-s"])
        .spawn()
        .ok()
        .map(KeepAwakeGuard)
}

#[cfg(target_os = "windows")]
extern "system" {
    fn SetThreadExecutionState(es_flags: u32) -> u32;
}

#[cfg(target_os = "windows")]
const ES_CONTINUOUS: u32 = 0x8000_0000;
#[cfg(target_os = "windows")]
const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

#[cfg(target_os = "windows")]
struct KeepAwakeGuard {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

#[cfg(target_os = "windows")]
impl Drop for KeepAwakeGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

#[cfg(target_os = "windows")]
fn start_keep_awake() -> Option<KeepAwakeGuard> {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let handle = std::thread::spawn(move || {
        // SetThreadExecutionState is thread-affine and the ES_CONTINUOUS hold is dropped when
        // the setting thread exits — so keep this thread alive, re-asserting periodically,
        // until asked to stop, then clear the hold from this same thread.
        unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
        while !stop_thread.load(Ordering::SeqCst) {
            unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
            std::thread::sleep(std::time::Duration::from_secs(30));
        }
        unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
    });
    Some(KeepAwakeGuard {
        stop,
        handle: Some(handle),
    })
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
struct KeepAwakeGuard;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn start_keep_awake() -> Option<KeepAwakeGuard> {
    // No portable built-in inhibitor on Linux; keep-awake is a no-op (the toggle still reflects
    // state so the UI behaves, but the OS sleep policy is left to the user).
    Some(KeepAwakeGuard)
}

// -- native commands (invoked from the SPA via window.__TAURI__.core.invoke) -----------------

/// Native macOS folder picker for the workspace gate.
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().pick_folder(move |p| {
        let _ = tx.send(p);
    });
    rx.recv().ok().flatten().map(|fp| fp.to_string())
}

#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> bool {
    let m = app.autolaunch();
    let _ = if enabled { m.enable() } else { m.disable() };
    m.is_enabled().unwrap_or(false)
}

#[tauri::command]
fn get_keep_awake(state: tauri::State<KeepAwake>) -> bool {
    state.0.lock().unwrap().is_some()
}

#[tauri::command]
fn set_keep_awake(state: tauri::State<KeepAwake>, enabled: bool) -> bool {
    let mut guard = state.0.lock().unwrap();
    if enabled {
        if guard.is_none() {
            *guard = start_keep_awake();
        }
    } else {
        // Dropping the taken guard releases the hold (kills caffeinate / clears the
        // Windows execution state).
        drop(guard.take());
    }
    let on = guard.is_some();
    write_keep_awake_pref(on);
    on
}

#[tauri::command]
fn start_window_drag(window: tauri::WebviewWindow) -> bool {
    window.start_dragging().is_ok()
}

#[tauri::command]
fn get_companion_status(state: tauri::State<Arc<Companion>>) -> CompanionStatus {
    state.status()
}

/// Restart the companion on demand — after installing Node, signing into Codex, or adding a
/// Composio key, all of which change `features` without anything else in the app noticing.
#[tauri::command]
async fn restart_companion(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<Companion>>,
) -> Result<CompanionStatus, String> {
    // Off the UI thread: start() blocks for up to 30s waiting on the ready line.
    let companion = state.inner().clone();
    let status = tauri::async_runtime::spawn_blocking(move || companion.start())
        .await
        .map_err(|e| format!("Companion restart stopped unexpectedly: {e}"))?;
    let _ = app.emit("companion-status", status.clone());
    Ok(status)
}

/// Synthesize one utterance, returning WAV bytes. A proxy rather than a direct fetch from the
/// GUI because the bearer token stays shell-side; the companion's own error message is passed
/// through untouched, since that string is what the voice UI shows the user.
#[tauri::command]
async fn companion_speech(
    state: tauri::State<'_, Arc<Companion>>,
    text: String,
    voice: Option<String>,
) -> Result<Vec<u8>, String> {
    let companion = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (port, token) = companion.endpoint()?;
        let body = serde_json::json!({ "text": text, "voice": voice }).to_string();
        let (status, payload) = http_call(port, "POST", "/v1/speech", &token, Some(body))?;
        if status != 200 {
            return Err(companion_error(status, &payload));
        }
        Ok(payload)
    })
    .await
    .map_err(|e| format!("Speech stopped unexpectedly: {e}"))?
}

/// The installed system voices the companion can speak with.
#[tauri::command]
async fn companion_voices(state: tauri::State<'_, Arc<Companion>>) -> Result<Vec<String>, String> {
    let companion = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (port, token) = companion.endpoint()?;
        let (status, payload) = http_call(port, "GET", "/v1/voices", &token, None)?;
        if status != 200 {
            return Err(companion_error(status, &payload));
        }
        let parsed: serde_json::Value = serde_json::from_slice(&payload)
            .map_err(|e| format!("The OpenWorker Companion sent an unreadable voice list: {e}"))?;
        Ok(parsed
            .get("voices")
            .and_then(|voices| voices.as_array())
            .map(|voices| {
                voices
                    .iter()
                    // Plain names today; tolerate an object in case the list ever grows a label.
                    .filter_map(|voice| {
                        voice
                            .as_str()
                            .or_else(|| voice.get("id").and_then(|id| id.as_str()))
                            .or_else(|| voice.get("name").and_then(|name| name.as_str()))
                            .map(|name| name.to_owned())
                    })
                    .collect()
            })
            .unwrap_or_default())
    })
    .await
    .map_err(|e| format!("Reading the companion's voices stopped unexpectedly: {e}"))?
}

// -- local dictation ---------------------------------------------------------------------------
// The actual microphone/model code lives in the Tauri-free `ocw-stt` crate. This shell owns the
// macOS permission prompt and translates the reusable API into React-friendly Tauri commands.

#[derive(Clone, Serialize)]
struct VoiceInputStatus {
    recording: bool,
    model_installed: bool,
    model_verified: bool,
    test_passed: bool,
    download_in_progress: bool,
    model_name: &'static str,
    model_bytes: u64,
    supported: bool,
    device_summary: String,
    compatibility_reason: Option<String>,
}

fn voice_input_status(dictation: &Dictation) -> VoiceInputStatus {
    let status = dictation.status();
    let (supported, device_summary, compatibility_reason) = voice_input_compatibility();
    VoiceInputStatus {
        recording: status.recording,
        model_installed: status.model_installed,
        model_verified: status.model_verified,
        test_passed: status.test_passed,
        download_in_progress: status.download_in_progress,
        model_name: status.model_name,
        model_bytes: status.model_bytes,
        supported,
        device_summary,
        compatibility_reason,
    }
}

#[cfg(target_os = "macos")]
fn voice_input_compatibility() -> (bool, String, Option<String>) {
    let version = Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_else(|| "unknown version".to_owned());
    let major = version
        .split('.')
        .next()
        .and_then(|part| part.parse::<u32>().ok())
        .unwrap_or(0);
    let apple_silicon = std::env::consts::ARCH == "aarch64";
    let supported = apple_silicon && major >= 12;
    let architecture = if apple_silicon {
        "Apple Silicon"
    } else {
        "Intel"
    };
    let summary = format!("macOS {version} · {architecture}");
    let reason = if !apple_silicon {
        Some("Voice Input currently requires an Apple Silicon Mac (M1 or newer).".to_owned())
    } else if major < 12 {
        Some("Voice Input requires macOS 12 or newer.".to_owned())
    } else {
        None
    };
    (supported, summary, reason)
}

#[cfg(target_os = "windows")]
fn voice_input_compatibility() -> (bool, String, Option<String>) {
    let version = Command::new("cmd")
        .args(["/C", "ver"])
        .output()
        .ok()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_else(|| "Windows (unknown version)".to_owned());
    let build = version
        .split(|character: char| !character.is_ascii_digit() && character != '.')
        .find(|part| part.matches('.').count() >= 2)
        .and_then(|part| part.split('.').nth(2))
        .and_then(|part| part.parse::<u32>().ok())
        .unwrap_or(0);
    // whisper-rs compiles and links on Windows-on-ARM — the ARM64 shell carries the whisper and
    // ggml objects like the x64 one does — so the gate is the Windows build floor, not the
    // architecture. The original x64-only test made dictation permanently unreachable on ARM64
    // hardware that runs it perfectly well.
    let arch = std::env::consts::ARCH;
    let architecture = match arch {
        "x86_64" => "x64",
        "aarch64" => "ARM64",
        other => other,
    };
    let sixty_four_bit = matches!(arch, "x86_64" | "aarch64");
    let supported = sixty_four_bit && build >= 19_045;
    let reason = if !sixty_four_bit {
        Some(format!(
            "Voice Input requires a 64-bit x64 or ARM64 Windows PC (this one is {arch})."
        ))
    } else if build < 19_045 {
        Some("Voice Input requires Windows 10 22H2 or Windows 11.".to_owned())
    } else {
        None
    };
    (supported, format!("{version} · {architecture}"), reason)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn voice_input_compatibility() -> (bool, String, Option<String>) {
    (
        false,
        format!("{} · {}", std::env::consts::OS, std::env::consts::ARCH),
        Some("Voice Input is currently supported on macOS and Windows.".to_owned()),
    )
}

#[tauri::command]
fn get_dictation_status(state: tauri::State<Arc<Dictation>>) -> VoiceInputStatus {
    voice_input_status(&state)
}

#[tauri::command]
async fn start_dictation(
    state: tauri::State<'_, Arc<Dictation>>,
) -> Result<VoiceInputStatus, String> {
    // Off the main thread: opening the input device blocks on macOS's one-time microphone
    // permission dialog (and CoreAudio device setup) — a sync command would freeze the UI
    // behind the system prompt.
    let (supported, _, reason) = voice_input_compatibility();
    if !supported {
        return Err(
            reason.unwrap_or_else(|| "Voice Input is not supported on this device.".to_owned())
        );
    }
    let dictation = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        dictation.start()?;
        Ok::<VoiceInputStatus, String>(voice_input_status(&dictation))
    })
    .await
    .map_err(|e| format!("Dictation failed to start: {e}"))?
}

#[tauri::command]
async fn stop_dictation(state: tauri::State<'_, Arc<Dictation>>) -> Result<String, String> {
    let dictation = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || dictation.stop_and_transcribe())
        .await
        .map_err(|e| format!("Dictation stopped unexpectedly: {e}"))?
}

#[tauri::command]
fn cancel_dictation(state: tauri::State<Arc<Dictation>>) {
    state.cancel();
}

#[tauri::command]
async fn download_dictation_model(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<Dictation>>,
) -> Result<VoiceInputStatus, String> {
    let dictation = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        dictation.install_default_model_with_progress(|progress: DownloadProgress| {
            let _ = app.emit("dictation-download-progress", progress);
        })?;
        Ok::<VoiceInputStatus, String>(voice_input_status(&dictation))
    })
    .await
    .map_err(|e| format!("Voice model download stopped unexpectedly: {e}"))?
}

#[tauri::command]
fn cancel_dictation_model_download(state: tauri::State<Arc<Dictation>>) {
    state.cancel_model_download();
}

#[tauri::command]
async fn verify_dictation_model(
    state: tauri::State<'_, Arc<Dictation>>,
) -> Result<VoiceInputStatus, String> {
    let dictation = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        dictation.verify_default_model()?;
        Ok::<VoiceInputStatus, String>(voice_input_status(&dictation))
    })
    .await
    .map_err(|e| format!("Voice model verification stopped unexpectedly: {e}"))?
}

#[tauri::command]
fn mark_dictation_test_passed(
    state: tauri::State<Arc<Dictation>>,
) -> Result<VoiceInputStatus, String> {
    state.mark_test_passed()?;
    Ok(voice_input_status(&state))
}

#[tauri::command]
fn delete_dictation_model(state: tauri::State<Arc<Dictation>>) -> Result<VoiceInputStatus, String> {
    state.delete_default_model()?;
    Ok(voice_input_status(&state))
}

/// Instantaneous mic loudness (0..1) while a dictation is recording — the composer polls
/// this to draw a real input-driven waveform instead of decorative bars (owner catch,
/// DMG #28 walkthrough).
#[tauri::command]
fn dictation_level(state: tauri::State<Arc<Dictation>>) -> f32 {
    state.input_level()
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

// --- Auto-update (tauri-plugin-updater) -------------------------------------------
// The GUI drives updates through these commands (same invoke bridge as everything
// else — no global plugin JS): check, background pre-download, install. Update
// artifacts are minisign-verified against the pubkey in tauri.conf.json before
// anything is installed; the manifest lives at the endpoints configured there
// (download.openworker.com → GitHub Releases).

#[derive(serde::Serialize)]
struct UpdateInfo {
    version: String,
    notes: String,
}

#[tauri::command]
async fn check_for_update(app: tauri::AppHandle) -> Result<Option<UpdateInfo>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    Ok(update.map(|u| UpdateInfo {
        version: u.version.clone(),
        notes: u.body.clone().unwrap_or_default(),
    }))
}

/// Update bytes pre-fetched by `download_update`, keyed by version. The GUI kicks the
/// download off as soon as a release is offered, so clicking "Restart to update" installs
/// from memory instead of sitting on a multi-minute download behind a spinner.
struct PendingUpdate(Mutex<Option<(String, Vec<u8>)>>);

#[tauri::command]
async fn download_update(
    app: tauri::AppHandle,
    pending: tauri::State<'_, PendingUpdate>,
) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Err("no update available".into());
    };
    // Periodic re-checks re-invoke this for the same release — the cached bytes stand.
    // (Guard scope stays sync: a std MutexGuard must not live across an await.)
    {
        let slot = pending.0.lock().unwrap();
        if slot.as_ref().map(|(v, _)| v == &update.version).unwrap_or(false) {
            return Ok(());
        }
    }
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    *pending.0.lock().unwrap() = Some((update.version.clone(), bytes));
    Ok(())
}

/// Drop the pre-fetched bundle. Invoked on "Later": a dismissed release would
/// otherwise pin tens of MB in memory for the rest of an app run that can last
/// weeks. Changing one's mind just re-downloads.
#[tauri::command]
fn clear_pending_update(pending: tauri::State<'_, PendingUpdate>) {
    *pending.0.lock().unwrap() = None;
}

#[tauri::command]
async fn install_update(
    app: tauri::AppHandle,
    pending: tauri::State<'_, PendingUpdate>,
) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Err("no update available".into());
    };
    // Pre-fetched bytes for this exact version install instantly; a stale or missing
    // cache falls back to the original blocking download-and-install.
    let cached = {
        let mut slot = pending.0.lock().unwrap();
        match slot.take() {
            Some((v, bytes)) if v == update.version => Some(bytes),
            _ => None,
        }
    };
    match cached {
        Some(bytes) => update.install(bytes).map_err(|e| e.to_string())?,
        None => update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|e| e.to_string())?,
    }
    // Windows never reaches here (the NSIS installer takes over and relaunches).
    // macOS: the .app was swapped in place — restart into the new version. The tray
    // Exit path's sidecar kill runs via RunEvent, so no orphaned openworker-server.
    app.restart();
}

pub fn run() {
    let port = free_port();
    let http = format!("http://127.0.0.1:{port}");
    let ws = format!("ws://127.0.0.1:{port}");
    // Debug-format yields a quoted JS string literal.
    let inject = format!(
        "window.__COWORKER_HTTP__={http:?};window.__COWORKER_WS__={ws:?};window.__OCW_PLATFORM__={:?};",
        std::env::consts::OS
    );

    tauri::Builder::default()
        // MUST be the first plugin: when a second launch happens (e.g. the user relaunches
        // while the window is closed-to-tray), this fires in the ALREADY-running instance to
        // surface its healthy window, and the second process exits before it can spawn a
        // duplicate sidecar — which previously left a window stuck on "Starting coworker…".
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .invoke_handler(tauri::generate_handler![
            pick_folder,
            get_autostart,
            set_autostart,
            get_keep_awake,
            set_keep_awake,
            start_window_drag,
            get_companion_status,
            restart_companion,
            companion_speech,
            companion_voices,
            get_dictation_status,
            start_dictation,
            stop_dictation,
            cancel_dictation,
            download_dictation_model,
            cancel_dictation_model_download,
            verify_dictation_model,
            mark_dictation_test_passed,
            delete_dictation_model,
            dictation_level,
            check_for_update,
            download_update,
            clear_pending_update,
            install_update
        ])
        .setup(move |app| {
            // 1. Start the Python server sidecar on the chosen port (inherits our env).
            let server = resolve_server_bin();
            // Resolved now, started only once the sidecar is healthy (it needs the sidecar's
            // port). Resolving here means a fatal startup report can still name the companion
            // paths instead of leaving that section blank.
            let companion = Arc::new(Companion::new(port));
            desktop_log(&format!(
                "OpenWorker desktop startup: sidecar={} port={port}",
                server
                    .path
                    .as_ref()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "<unresolved>".to_owned())
            ));
            // Set when the shell already knows the session cannot work. The window then opens
            // straight onto the report instead of a page that will never load.
            let mut startup_failure = None;
            let child = match server.path.as_ref() {
                Some(bin) => {
                    let mut server_cmd = Command::new(bin);
                    server_cmd
                        .args(["--host", "127.0.0.1", "--port", &port.to_string()])
                        // The sidecar self-exits if we die abruptly (dev-watcher restart, crash) —
                        // belt-and-suspenders alongside the RunEvent::ExitRequested kill below.
                        // The explicit PID matters: under PyInstaller onefile the python process is a
                        // *grandchild* (bootloader in between), so getppid() never points at us and a
                        // reparenting check alone leaks both processes on quit.
                        .env("COWORKER_EXIT_WITH_PARENT", "1")
                        .env("COWORKER_PARENT_PID", std::process::id().to_string())
                        // This GUI app has no console, so a console-subsystem child would inherit
                        // invalid std handles and crash a few seconds in when uvicorn writes its logs
                        // (the "Starting coworker…" freeze on Windows). Hand it real handles: the
                        // server's output goes to a log file so field issues are debuggable at all
                        // ("relay off, no messages" was undiagnosable with everything on /dev/null).
                        // One file per launch, previous run kept as .old.
                        .stdin(Stdio::null());
                    // The onedir sidecar loads `_internal/` beside its own exe, so anchor the
                    // child on that directory rather than inheriting whatever the shortcut's
                    // "Start in" happened to be.
                    if let Some(dir) = bin.parent() {
                        server_cmd.current_dir(dir);
                    }
                    match server_log_file() {
                        Some(log) => {
                            if let Ok(err_clone) = log.try_clone() {
                                server_cmd
                                    .stdout(Stdio::from(log))
                                    .stderr(Stdio::from(err_clone));
                            } else {
                                server_cmd.stdout(Stdio::from(log)).stderr(Stdio::null());
                            }
                        }
                        None => {
                            server_cmd.stdout(Stdio::null()).stderr(Stdio::null());
                        }
                    }
                    // CREATE_NO_WINDOW: the sidecar is a console binary; without this a console window
                    // would flash when the GUI app spawns it on Windows.
                    #[cfg(windows)]
                    {
                        use std::os::windows::process::CommandExt;
                        server_cmd.creation_flags(0x0800_0000);
                    }
                    match server_cmd.spawn() {
                        Ok(child) => Some(child),
                        Err(e) => {
                            desktop_log(&format!("failed to start server sidecar: {e}"));
                            startup_failure = Some(diagnostic_page(
                                "OpenWorker could not start its server",
                                &format!(
                                    "Launching <code>{}</code> failed: {}",
                                    escape_html(&bin.display().to_string()),
                                    escape_html(&e.to_string())
                                ),
                                &server,
                                &companion.status(),
                            ));
                            None
                        }
                    }
                }
                None => {
                    desktop_log("no server sidecar found; opening the startup diagnostic instead");
                    startup_failure = Some(diagnostic_page(
                        "OpenWorker could not find its server",
                        "The bundled <code>sidecar/</code> folder is missing next to the app \
                         executable. Reinstall OpenWorker, or point <code>COWORKER_SERVER_BIN</code> \
                         at a built <code>openworker-server</code>.",
                        &server,
                        &companion.status(),
                    ));
                    None
                }
            };
            app.manage(ServerProcess(Mutex::new(child)));
            app.manage(companion.clone());

            // Restore keep-awake from the last session.
            let ka = if read_keep_awake_pref() {
                start_keep_awake()
            } else {
                None
            };
            app.manage(KeepAwake(Mutex::new(ka)));
            app.manage(PendingUpdate(Mutex::new(None)));
            // Voice recordings are transient; only the explicitly installed local Whisper model
            // lives in the existing application state directory.
            app.manage(Arc::new(Dictation::new(state_dir().join("models"))));

            // 2. Build the window, injecting the sidecar endpoints before the SPA loads.
            //    Overlay title bar (macOS): traffic lights float over the edge-to-edge UI.
            let start_url = startup_failure
                .take()
                .and_then(serve_diagnostic)
                .map(WebviewUrl::External)
                .unwrap_or_else(|| WebviewUrl::App("index.html".into()));
            let reporting_failure = matches!(start_url, WebviewUrl::External(_));
            let mut builder = WebviewWindowBuilder::new(app, "main", start_url)
                .title("OpenWorker")
                .inner_size(1360.0, 900.0)
                .min_inner_size(980.0, 640.0)
                // Let the WEBVIEW receive OS file drags: Tauri's own drag-drop handler
                // otherwise intercepts them, so the composer's HTML5 onDrop (attach by
                // dragging a file in) never fired in the desktop shell — browser dev
                // worked, DMGs didn't. main.tsx guards against drops outside the
                // composer navigating the page.
                .disable_drag_drop_handler()
                .initialization_script(&inject);
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    // Nudge the traffic lights down + in so they sit vertically centered in a
                    // roomier top strip, aligned with the sidebar toggle and title rather than
                    // jammed against the top edge.
                    .traffic_light_position(tauri::LogicalPosition::new(19.0, 24.0));
            }
            let win = builder.build().map_err(|e| {
                desktop_log(&format!("failed to construct main webview window: {e}"));
                e
            })?;

            // Close-to-tray: hide instead of quitting so the sidecar keeps running.
            let w = win.clone();
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let _ = w.hide();
                    api.prevent_close();
                }
            });

            // 2b. Watch the startup off the UI thread. The SPA loads from local assets and only
            //     then talks to the sidecar over fetch, so a dead server reads as a window stuck
            //     on "Starting coworker…" and a shell with no assets reads as the browser's own
            //     connection error — neither says anything actionable. Replace the window with a
            //     real report in both cases.
            if !reporting_failure {
                let watch = win.clone();
                let dev_url = app.config().build.dev_url.clone();
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    // `tauri build` compiles with `tauri/custom-protocol`; a plain
                    // `cargo build --release` does not, and tauri's build script then leaves
                    // cfg(dev) on — the shell embeds no SPA and aims the window at the Vite
                    // devUrl, so every launch outside `tauri dev` is ERR_CONNECTION_REFUSED
                    // (the shipped 0.1.6 Windows build). Name that instead of showing it.
                    let dev_gap = tauri::is_dev()
                        && dev_url.as_ref().map(|u| !url_reachable(u)).unwrap_or(false);
                    let failure = if dev_gap {
                        Some(diagnostic_page(
                            "This OpenWorker build has no user interface",
                            "The shell was compiled in development mode, so it carries no bundled \
                             web assets and expects a Vite dev server that is not running. Rebuild \
                             it with <code>npm run tauri -- build --features custom-protocol</code> \
                             (add <code>--target &lt;triple&gt;</code> to cross-compile). The server \
                             sidecar itself is fine.",
                            &server,
                            &companion.status(),
                        ))
                    } else if !wait_for_health(port, Duration::from_secs(60)) {
                        Some(diagnostic_page(
                            "OpenWorker's server never came up",
                            &format!(
                                "The sidecar was started but <code>http://127.0.0.1:{port}/v1/health</code> \
                                 did not answer within 60 seconds. The log below is this launch's output."
                            ),
                            &server,
                            &companion.status(),
                        ))
                    } else {
                        // The sidecar answers, so its port is real — start the companion, which
                        // needs it. Whatever comes back is informational: the app is already
                        // fully usable at this point and stays that way if the companion fails.
                        let status = companion.start();
                        let _ = handle.emit("companion-status", status);
                        None
                    };
                    if let Some(html) = failure {
                        desktop_log("startup check failed; showing the in-window diagnostic");
                        if let Some(url) = serve_diagnostic(html) {
                            let _ = watch.navigate(url);
                            let _ = watch.show();
                        }
                    }
                });
            }

            // 3. System tray: Open / Settings / Quit.
            let open_i = MenuItem::with_id(app, "open", "Open OpenWorker", true, None::<&str>)?;
            let settings_i = MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_i, &settings_i, &quit_i])?;

            // A monochrome template icon (black + alpha, raw RGBA 44×44) so the menu bar tints
            // it for light/dark automatically — not the full-color app icon.
            let tray_icon = tauri::image::Image::new(include_bytes!("../icons/tray.rgba"), 44, 44);
            TrayIconBuilder::new()
                .tooltip("OpenWorker")
                .icon(tray_icon)
                .icon_as_template(true)
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "settings" => {
                        show_main(app);
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.eval(
                                "window.dispatchEvent(new CustomEvent('coworker:open-settings'))",
                            );
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the OpenWorker desktop app")
        .run(|app, event| {
            // Also on Exit: belt-and-suspenders in case a quit path reaches teardown without
            // a preceding ExitRequested (observed with macOS Cmd+Q under the tray setup).
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                if let Some(state) = app.try_state::<ServerProcess>() {
                    if let Some(mut child) = state.0.lock().unwrap().take() {
                        let _ = child.kill();
                    }
                }
                // Same guard for the companion — and a tree kill, because it shells out.
                if let Some(state) = app.try_state::<Arc<Companion>>() {
                    state.stop();
                }
                if let Some(state) = app.try_state::<KeepAwake>() {
                    // Dropping the guard releases the hold (caffeinate kill / execution-state clear).
                    drop(state.0.lock().unwrap().take());
                }
            }
        });
}
