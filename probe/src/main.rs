//! Copies a closed MDreader browser profile and checks it under WebView2.
//! The original `%LOCALAPPDATA%\MDreader\browser` directory is never written.

use sha2::{Digest, Sha256};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use webview2_com::{
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    GetNonDefaultPermissionSettingsCompletedHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationCompletedEventHandler, PermissionRequestedEventHandler,
    SetPermissionStateCompletedHandler,
};
use windows::{
    core::*,
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        System::{Com::*, LibraryLoader::*},
        UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
};

const PAGE: &str = include_str!("page.html");
const ORIGIN: &str = "http://localhost:4731/";

static RESULT_SAVED: AtomicBool = AtomicBool::new(false);
static WINDOW: AtomicIsize = AtomicIsize::new(0);
static DIALOG_HWND: AtomicIsize = AtomicIsize::new(0);
static PERMISSIONS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static HOST_META: Mutex<Option<Value>> = Mutex::new(None);
static OUT_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static DONE: Mutex<bool> = Mutex::new(false);
static DONE_CV: Condvar = Condvar::new();

thread_local! {
    static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
}

fn main() {
    let mut args = env::args().skip(1);
    let command = args.next().unwrap_or_else(|| "help".to_string());
    let status = match command.as_str() {
        "copy" => copy_profiles(),
        "run" => run(args.collect()),
        "compare" => compare(),
        "verify" => verify_original(),
        _ => {
            eprintln!(
                "usage:\n  mdreader-probe copy\n  mdreader-probe run --host edge|webview --label NAME [--phase read|pick] [--timeout SECS]\n  mdreader-probe compare\n  mdreader-probe verify"
            );
            2
        }
    };
    std::process::exit(status);
}

fn local_mdreader() -> PathBuf {
    let base = env::var_os("LOCALAPPDATA").expect("LOCALAPPDATA is not set");
    PathBuf::from(base).join("MDreader")
}

fn browser_dir() -> PathBuf {
    local_mdreader().join("browser")
}

fn baseline_dir() -> PathBuf {
    local_mdreader().join("probe-baseline")
}

fn webview_udf() -> PathBuf {
    local_mdreader().join("probe-webview")
}

fn out_dir() -> PathBuf {
    local_mdreader().join("probe-out")
}

fn fixture_dir() -> PathBuf {
    local_mdreader().join("probe-fixtures")
}

fn assert_disposable(path: &Path) {
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
    let parent = path
        .parent()
        .and_then(|parent| parent.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if parent != "MDreader" || !matches!(name, "probe-baseline" | "probe-webview" | "probe-fixtures" | "probe-out") {
        panic!("refusing to modify {path:?}");
    }
    let browser = browser_dir();
    if path == browser || browser.starts_with(path) {
        panic!("refusing to modify the original profile");
    }
}

fn profile_busy() -> bool {
    let output = Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId.ToString() + \"`t\" + $_.Name + \"`t\" + $_.CommandLine }",
        ])
        .output();
    let output = match output {
        Ok(output) => output,
        Err(error) => {
            eprintln!("could not inspect processes: {error}");
            return true;
        }
    };
    if !output.status.success() {
        eprintln!("process query failed: {}", String::from_utf8_lossy(&output.stderr));
        return true;
    }
    let needle = browser_dir().to_string_lossy().to_ascii_lowercase();
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let mut parts = line.splitn(3, '\t');
        let pid = parts.next().unwrap_or("");
        let name = parts.next().unwrap_or("");
        let command = parts.next().unwrap_or("");
        let uses_profile = name.eq_ignore_ascii_case("MDreader.exe")
            || command.to_ascii_lowercase().contains(&needle);
        if uses_profile {
            eprintln!("profile is open in process {pid} {name}");
            return true;
        }
    }
    false
}

fn copy_profiles() -> i32 {
    if profile_busy() {
        eprintln!("MDreader or its browser profile is still open. Close it, then copy.");
        return 3;
    }
    let source = browser_dir();
    if !source.join("Default").is_dir() || !source.join("Local State").is_file() {
        eprintln!("original profile is missing: {}", source.display());
        return 3;
    }
    let _ = fs::create_dir_all(out_dir());
    if let Err(error) = write_original_hashes() {
        eprintln!("could not hash the original profile: {error}");
        return 3;
    }
    if let Err(error) = prepare_copy(&baseline_dir(), false) {
        eprintln!("baseline copy failed: {error}");
        return 3;
    }
    if let Err(error) = prepare_copy(&webview_udf(), true) {
        eprintln!("webview copy failed: {error}");
        return 3;
    }
    let fixture = fixture_dir();
    assert_disposable(&fixture);
    if let Err(error) = fs::create_dir_all(&fixture) {
        eprintln!("fixture directory failed: {error}");
        return 3;
    }
    let sample = fixture.join("sample.md");
    if let Err(error) = fs::write(&sample, "mdreader probe fixture\n") {
        eprintln!("fixture file failed: {error}");
        return 3;
    }
    let env = json!({
        "profileLastVersion": read_text(&source.join("Last Version")),
        "webview2Version": webview2_version(),
        "edgeVersion": edge_version(),
        "baseline": baseline_dir(),
        "webviewUdf": webview_udf(),
        "fixture": sample,
        "origin": ORIGIN,
    });
    if let Err(error) = fs::write(out_dir().join("environment.json"), serde_json::to_string_pretty(&env).unwrap()) {
        eprintln!("could not write environment.json: {error}");
        return 3;
    }
    println!("{}", serde_json::to_string_pretty(&env).unwrap());
    if verify_original() != 0 {
        return 3;
    }
    0
}

fn prepare_copy(dest: &Path, webview_layout: bool) -> std::io::Result<()> {
    assert_disposable(dest);
    if dest.exists() {
        fs::remove_dir_all(dest)?;
    }
    let source = browser_dir();
    let (default_dest, state_dest) = if webview_layout {
        let root = dest.join("EBWebView");
        (root.join("Default"), root.join("Local State"))
    } else {
        (dest.join("Default"), dest.join("Local State"))
    };
    copy_dir(&source.join("Default"), &default_dest)?;
    fs::create_dir_all(state_dest.parent().unwrap())?;
    fs::copy(source.join("Local State"), &state_dest)?;
    if !webview_layout {
        for name in ["Last Version", "Last Browser"] {
            let from = source.join(name);
            if from.is_file() {
                fs::copy(&from, dest.join(name))?;
            }
        }
    }
    Ok(())
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if kind.is_dir() {
            copy_dir(&entry.path(), &to)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

fn idb_dir() -> PathBuf {
    browser_dir()
        .join("Default")
        .join("IndexedDB")
        .join("http_localhost_4731.indexeddb.leveldb")
}

fn write_original_hashes() -> std::io::Result<()> {
    let mut files = Vec::new();
    for entry in fs::read_dir(idb_dir())? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let bytes = fs::read(entry.path())?;
        let digest = Sha256::digest(&bytes);
        files.push(json!({
            "name": entry.file_name().to_string_lossy(),
            "length": bytes.len(),
            "sha256": hex_encode(&digest),
        }));
    }
    files.sort_by(|a, b| a["name"].as_str().unwrap_or("").cmp(b["name"].as_str().unwrap_or("")));
    fs::create_dir_all(out_dir())?;
    fs::write(
        out_dir().join("original-idb-sha256.json"),
        serde_json::to_string_pretty(&files).unwrap(),
    )
}

fn verify_original() -> i32 {
    let path = out_dir().join("original-idb-sha256.json");
    let saved = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) => {
            eprintln!("no hash record: {error}");
            return 3;
        }
    };
    let expected: Value = match serde_json::from_slice(&saved) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("hash record is not json: {error}");
            return 3;
        }
    };
    let mut files = Vec::new();
    let entries = match fs::read_dir(idb_dir()) {
        Ok(entries) => entries,
        Err(error) => {
            eprintln!("original IndexedDB is not readable: {error}");
            return 3;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let Ok(kind) = entry.file_type() else { continue };
        if !kind.is_file() {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else {
            eprintln!("could not read {}", entry.path().display());
            return 3;
        };
        files.push(json!({
            "name": entry.file_name().to_string_lossy(),
            "length": bytes.len(),
            "sha256": hex_encode(&Sha256::digest(&bytes)),
        }));
    }
    files.sort_by(|a, b| a["name"].as_str().unwrap_or("").cmp(b["name"].as_str().unwrap_or("")));
    if files == expected.as_array().cloned().unwrap_or_default() {
        println!("original IndexedDB unchanged");
        0
    } else {
        eprintln!("original IndexedDB changed");
        3
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0xf) as usize] as char);
    }
    out
}

fn read_text(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default().trim().to_string()
}

fn edge_version() -> String {
    read_text(&browser_dir().join("Last Version"))
}

fn webview2_version() -> String {
    let base = PathBuf::from(r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application");
    let Ok(entries) = fs::read_dir(&base) else {
        return String::new();
    };
    let mut versions: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.path().join("msedgewebview2.exe").is_file())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    versions.sort();
    versions.pop().unwrap_or_default()
}

fn run(args: Vec<String>) -> i32 {
    let mut host = String::new();
    let mut label = String::new();
    let mut phase = "read".to_string();
    let mut timeout = 90u64;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--host" => host = args.get(index + 1).cloned().unwrap_or_default(),
            "--label" => label = args.get(index + 1).cloned().unwrap_or_default(),
            "--phase" => phase = args.get(index + 1).cloned().unwrap_or_default(),
            "--timeout" => timeout = args.get(index + 1).and_then(|value| value.parse().ok()).unwrap_or(90),
            _ => {}
        }
        index += 1;
    }
    if !matches!(host.as_str(), "edge" | "webview") || label.is_empty() || !matches!(phase.as_str(), "read" | "pick" | "pick-dir" | "pick-file" | "regrant") {
        eprintln!("run requires --host edge|webview --label NAME [--phase read|pick]");
        return 2;
    }
    if label.contains(['/', '\\', ':']) {
        eprintln!("label must be a plain file name");
        return 2;
    }
    fs::create_dir_all(out_dir()).ok();
    let out_path = out_dir().join(format!("{label}.json"));
    *OUT_PATH.lock().expect("out path") = Some(out_path);
    *HOST_META.lock().expect("meta") = Some(json!({
        "label": label,
        "host": host,
        "phase": phase,
        "profileLastVersion": edge_version(),
        "webview2Version": webview2_version(),
        "origin": ORIGIN.trim_end_matches('/'),
        "startedUnix": unix_now(),
    }));
    if let Err(error) = serve() {
        save_failure(&format!("server: {error}"));
        return 2;
    }
    let url = format!("{ORIGIN}?host={host}&label={label}&phase={phase}");
    let code = if host == "edge" {
        run_edge(&url, timeout)
    } else {
        run_webview(&url, timeout)
    };
    if host == "edge" {
        stop_marker("probe-baseline");
    } else {
        stop_marker("probe-webview");
    }
    code
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn serve() -> std::io::Result<()> {
    let listeners = bind_listeners()?;
    for listener in listeners {
        thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(stream) = conn else { continue };
                thread::spawn(move || {
                    let _ = handle(stream);
                });
            }
        });
    }
    Ok(())
}

fn bind_listeners() -> std::io::Result<Vec<TcpListener>> {
    let v4 = TcpListener::bind(("127.0.0.1", 4731)).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::AddrInUse, "Port 4731 is already in use.")
    })?;
    match TcpListener::bind(("::1", 4731)) {
        Ok(v6) => Ok(vec![v4, v6]),
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            drop(v4);
            Err(std::io::Error::new(std::io::ErrorKind::AddrInUse, "Port 4731 is already in use."))
        }
        Err(_) => Ok(vec![v4]),
    }
}

fn handle(mut stream: TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 8192];
    let header_end = loop {
        if buf.len() > 1024 * 1024 {
            return Ok(());
        }
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos;
        }
    };
    let header = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = header.lines();
    let request = lines.next().unwrap_or("");
    let mut parts = request.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let path = target.split(['?', '#']).next().unwrap_or("/");
    if method == "GET" && (path == "/" || path == "/index.html") {
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            PAGE.len()
        );
        stream.write_all(head.as_bytes())?;
        stream.write_all(PAGE.as_bytes())?;
        return Ok(());
    }
    if method == "POST" && path == "/clicked" {
        eprintln!("picker button clicked");
        let _ = fs::write(out_dir().join("picker-clicked.txt"), b"clicked");
        let response = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        stream.write_all(response.as_bytes())?;
        return Ok(());
    }
    if method == "POST" && path == "/result" {
        let mut length = 0usize;
        for line in header.lines() {
            if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        if length > 64 * 1024 * 1024 {
            return Ok(());
        }
        let mut body = buf[header_end + 4..].to_vec();
        while body.len() < length {
            let n = stream.read(&mut tmp)?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(length);
        save_page_body(&body);
        let response = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        stream.write_all(response.as_bytes())?;
        return Ok(());
    }
    let response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    stream.write_all(response.as_bytes())?;
    Ok(())
}

fn save_page_body(body: &[u8]) {
    if RESULT_SAVED.swap(true, Ordering::SeqCst) {
        return;
    }
    let page: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({ "parseError": true }));
    let meta = HOST_META.lock().expect("meta").clone().unwrap_or(json!({}));
    let permissions = PERMISSIONS.lock().expect("permissions").clone();
    let report = json!({
        "hostMeta": meta,
        "permissions": permissions,
        "page": page,
    });
    if let Some(path) = OUT_PATH.lock().expect("out path").clone() {
        let _ = fs::write(&path, serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string()));
        eprintln!("saved {}", path.display());
    }
    finish();
}

fn save_failure(message: &str) {
    if RESULT_SAVED.swap(true, Ordering::SeqCst) {
        return;
    }
    let meta = HOST_META.lock().expect("meta").clone().unwrap_or(json!({}));
    let report = json!({
        "hostMeta": meta,
        "permissions": PERMISSIONS.lock().expect("permissions").clone(),
        "page": { "fatal": message },
    });
    if let Some(path) = OUT_PATH.lock().expect("out path").clone() {
        let _ = fs::write(&path, serde_json::to_string_pretty(&report).unwrap());
        eprintln!("saved failure {}", path.display());
    }
    finish();
}

fn finish() {
    let mut done = DONE.lock().expect("done");
    *done = true;
    DONE_CV.notify_all();
    let hwnd = WINDOW.load(Ordering::SeqCst);
    if hwnd != 0 {
        unsafe {
            let _ = PostMessageW(Some(HWND(hwnd as *mut _)), WM_APP, WPARAM(0), LPARAM(0));
        }
    }
}

fn wait_for_result(timeout: Duration) -> bool {
    let guard = DONE.lock().expect("done");
    let (guard, _) = DONE_CV
        .wait_timeout_while(guard, timeout, |done| !*done)
        .expect("wait");
    *guard
}

fn run_edge(url: &str, timeout: u64) -> i32 {
    let edge = PathBuf::from(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe");
    if !edge.is_file() {
        save_failure("Microsoft Edge was not found");
        return 2;
    }
    let profile = baseline_dir();
    if !profile.join("Default").is_dir() {
        save_failure("baseline copy is missing; run copy first");
        return 2;
    }
    let mut profile_arg = std::ffi::OsString::from("--user-data-dir=");
    profile_arg.push(&profile);
    let spawned = Command::new(&edge)
        .arg(format!("--app={url}"))
        .arg(profile_arg)
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-sync")
        .arg("--disable-translate")
        .arg("--disable-features=Translate")
        .spawn();
    if let Err(error) = spawned {
        save_failure(&format!("could not launch Edge: {error}"));
        return 2;
    }
    if wait_for_result(Duration::from_secs(timeout)) {
        0
    } else {
        save_failure("timed out waiting for the Edge probe page");
        2
    }
}

fn stop_marker(marker: &str) {
    if marker != "probe-baseline" && marker != "probe-webview" {
        return;
    }
    let script = format!(
        "Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -and $_.CommandLine -like '*{marker}*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}"
    );
    let _ = Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .status();
    thread::sleep(Duration::from_millis(400));
}

fn run_webview(url: &str, timeout: u64) -> i32 {
    let udf = webview_udf();
    if !udf.join("EBWebView").join("Default").is_dir() {
        save_failure("webview copy is missing; run copy first");
        return 2;
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let hwnd = match create_window() {
        Some(hwnd) => hwnd,
        None => {
            save_failure("could not create the probe window");
            return 2;
        }
    };
    WINDOW.store(hwnd.0 as isize, Ordering::SeqCst);
    unsafe {
        let _ = SetTimer(Some(hwnd), 1, (timeout * 1000) as u32, None);
    }
    if let Err(error) = open_webview(hwnd, &udf, url) {
        save_failure(&format!("WebView2: {error}"));
        return 2;
    }
    unsafe {
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    if RESULT_SAVED.load(Ordering::SeqCst) { 0 } else { 2 }
}

fn create_window() -> Option<HWND> {
    unsafe {
        let class = w!("MDreaderProbe");
        let instance = HINSTANCE(GetModuleHandleW(None).ok()?.0);
        let window_class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            lpszClassName: class,
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            ..Default::default()
        };
        RegisterClassW(&window_class);
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            w!("MDreader Probe"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            960,
            720,
            None,
            None,
            Some(instance),
            None,
        )
        .ok()?;
        let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
        let _ = UpdateWindow(hwnd);
        Some(hwnd)
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_SIZE => {
            let mut rect = RECT::default();
            let _ = GetClientRect(hwnd, &mut rect);
            CONTROLLER.with(|slot| {
                if let Some(controller) = slot.borrow().as_ref() {
                    let _ = controller.SetBounds(rect);
                }
            });
            LRESULT(0)
        }
        WM_TIMER => {
            if !RESULT_SAVED.load(Ordering::SeqCst) {
                save_failure("timed out waiting for the WebView2 probe page");
            }
            LRESULT(0)
        }
        WM_APP | WM_CLOSE => {
            close_controller();
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

fn close_controller() {
    CONTROLLER.with(|slot| {
        if let Some(controller) = slot.borrow_mut().take() {
            unsafe {
                let _ = controller.Close();
            }
        }
    });
}

fn open_webview(hwnd: HWND, udf: &Path, url: &str) -> windows::core::Result<()> {
    let wide = wide_null(udf);
    let environment = {
        let (tx, rx) = std::sync::mpsc::channel();
        CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                CreateCoreWebView2EnvironmentWithOptions(
                    PCWSTR::null(),
                    PCWSTR(wide.as_ptr()),
                    None,
                    &handler,
                )
                .map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(move |error_code, environment| {
                error_code?;
                tx.send(environment.ok_or_else(|| windows::core::Error::from(E_POINTER)))
                    .expect("send environment");
                Ok(())
            }),
        )
        .map_err(|error| windows::core::Error::from(hresult_of(&error)))?;
        rx.recv().map_err(|_| windows::core::Error::from(E_FAIL))??
    };

    let controller = {
        let (tx, rx) = std::sync::mpsc::channel();
        CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                environment
                    .CreateCoreWebView2Controller(hwnd, &handler)
                    .map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(move |error_code, controller| {
                error_code?;
                tx.send(controller.ok_or_else(|| windows::core::Error::from(E_POINTER)))
                    .expect("send controller");
                Ok(())
            }),
        )
        .map_err(|error| windows::core::Error::from(hresult_of(&error)))?;
        rx.recv().map_err(|_| windows::core::Error::from(E_FAIL))??
    };

    let mut rect = RECT::default();
    unsafe {
        let _ = GetClientRect(hwnd, &mut rect);
        controller.SetBounds(rect)?;
        controller.SetIsVisible(true)?;
    }
    let webview = unsafe { controller.CoreWebView2()? };
    CONTROLLER.with(|slot| slot.replace(Some(controller)));

    unsafe {
        let mut token = 0i64;
        webview.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                {
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND(0);
                    args.PermissionKind(&mut kind)?;
                    let mut uri = PWSTR::null();
                    args.Uri(&mut uri)?;
                    let uri_text = if uri.0.is_null() {
                        String::new()
                    } else {
                        let text = uri.to_string().unwrap_or_default();
                        CoTaskMemFree(Some(uri.0 as *const _));
                        text
                    };
                    let allow = kind == COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE
                        && uri_text.trim_end_matches('/').starts_with("http://localhost:4731");
                    if allow {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                        let args2: ICoreWebView2PermissionRequestedEventArgs2 = args.cast()?;
                        args2.SetHandled(true)?;
                    }
                    if let Ok(mut list) = PERMISSIONS.lock() {
                        list.push(format!("kind={} uri={uri_text} allow={allow}", kind.0));
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        let regrant = url.contains("phase=regrant");
        webview.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
                if let Some(args) = args {
                    let mut success = BOOL(0);
                    args.IsSuccess(&mut success)?;
                    eprintln!("navigation success={}", success.as_bool());
                }
                if regrant {
                    if let Some(sender) = sender {
                        let note = queue_file_permission(&sender);
                        eprintln!("{note}");
                        if let Ok(mut list) = PERMISSIONS.lock() {
                            list.push(note);
                        }
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        let address = HSTRING::from(url);
        webview.Navigate(PCWSTR(address.as_ptr()))?;
    }
    if url.contains("phase=regrant") || url.contains("phase=pick") {
        let bits = hwnd.0 as isize;
        let pick = url.contains("phase=pick");
        let file = url.contains("pick-file");
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(if pick { 1500 } else { 3000 }));
            click_center(bits);
            if pick {
                thread::sleep(Duration::from_millis(1200));
                confirm_picker(file);
            }
        });
    }
    Ok(())
}

fn queue_file_permission(webview: &ICoreWebView2) -> String {
    let view: ICoreWebView2_13 = match webview.cast() {
        Ok(view) => view,
        Err(error) => return format!("webview13: {error}"),
    };
    let profile = match unsafe { view.Profile() } {
        Ok(profile) => profile,
        Err(error) => return format!("profile: {error}"),
    };
    let profile4: ICoreWebView2Profile4 = match profile.cast() {
        Ok(profile) => profile,
        Err(error) => return format!("profile4: {error}"),
    };
    let origin = Box::leak(wide_str("http://localhost:4731").into_boxed_slice());
    let handler = SetPermissionStateCompletedHandler::create(Box::new(|error_code| {
        let note = match error_code {
            Ok(()) => "set FILE_READ_WRITE completed".to_string(),
            Err(error) => format!("set FILE_READ_WRITE completed: {error}"),
        };
        eprintln!("{note}");
        if let Ok(mut list) = PERMISSIONS.lock() {
            list.push(note);
        }
        Ok(())
    }));
    let queued = unsafe {
        profile4.SetPermissionState(
            COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE,
            PCWSTR(origin.as_ptr()),
            COREWEBVIEW2_PERMISSION_STATE_ALLOW,
            &handler,
        )
    };
    thread_local! {
        static KEEP_HANDLER: RefCell<Option<ICoreWebView2SetPermissionStateCompletedHandler>> = const { RefCell::new(None) };
    }
    KEEP_HANDLER.with(|slot| {
        slot.replace(Some(handler));
    });
    match queued {
        Ok(()) => "set FILE_READ_WRITE queued".to_string(),
        Err(error) => format!("set FILE_READ_WRITE rejected: {error}"),
    }
}

fn origin_permission_notes(webview: &ICoreWebView2) -> Vec<String> {
    let mut notes = Vec::new();
    let view: ICoreWebView2_13 = match webview.cast() {
        Ok(view) => view,
        Err(error) => return vec![format!("webview13: {error}")],
    };
    let profile = match unsafe { view.Profile() } {
        Ok(profile) => profile,
        Err(error) => return vec![format!("profile: {error}")],
    };
    let profile4: ICoreWebView2Profile4 = match profile.cast() {
        Ok(profile) => profile,
        Err(error) => return vec![format!("profile4: {error}")],
    };
    notes.extend(list_permission_settings(&profile4, "before"));
    let kinds = [
        ("UNKNOWN", COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("MICROPHONE", COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("CAMERA", COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("GEOLOCATION", COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("NOTIFICATIONS", COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("CLIPBOARD_READ", COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("FILE_READ_WRITE", COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE, COREWEBVIEW2_PERMISSION_STATE_ALLOW),
        ("AUTOPLAY", COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("LOCAL_FONTS", COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
        ("WINDOW_MANAGEMENT", COREWEBVIEW2_PERMISSION_KIND_WINDOW_MANAGEMENT, COREWEBVIEW2_PERMISSION_STATE_DEFAULT),
    ];
    for (name, kind, state) in kinds {
        let profile = profile4.clone();
        let origin = wide_str("http://localhost:4731");
        let outcome = SetPermissionStateCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                profile
                    .SetPermissionState(kind, PCWSTR(origin.as_ptr()), state, &handler)
                    .map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(|error_code| {
                error_code?;
                Ok(())
            }),
        );
        notes.push(format!("set {name}: {outcome:?}"));
    }
    notes.extend(list_permission_settings(&profile4, "after"));
    notes
}

fn list_permission_settings(profile: &ICoreWebView2Profile4, label: &str) -> Vec<String> {
    let profile = profile.clone();
    let label_owned = label.to_string();
    let label_for_wait = label_owned.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let waited = GetNonDefaultPermissionSettingsCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            profile
                .GetNonDefaultPermissionSettings(&handler)
                .map_err(webview2_com::Error::WindowsError)
        }),
        Box::new(move |error_code, collection| {
            let mut found = Vec::new();
            if let Err(error) = error_code {
                found.push(format!("{label_owned} list: {error}"));
            } else if let Some(collection) = collection {
                unsafe {
                    let mut count = 0u32;
                    if let Err(error) = collection.Count(&mut count) {
                        found.push(format!("{label_owned} count: {error}"));
                    } else if count == 0 {
                        found.push(format!("{label_owned} list: empty"));
                    } else {
                        for index in 0..count {
                            match collection.GetValueAtIndex(index) {
                                Ok(setting) => found.push(format!("{label_owned} {}", describe_setting(&setting))),
                                Err(error) => found.push(format!("{label_owned} item: {error}")),
                            }
                        }
                    }
                }
            } else {
                found.push(format!("{label_owned} list: none"));
            }
            let _ = tx.send(found);
            Ok(())
        }),
    );
    match waited {
        Ok(()) => rx.recv().unwrap_or_else(|_| vec![format!("{label_for_wait} list: no result")]),
        Err(error) => vec![format!("{label_for_wait} list failed: {error}")],
    }
}

fn describe_setting(setting: &ICoreWebView2PermissionSetting) -> String {
    unsafe {
        let mut kind = COREWEBVIEW2_PERMISSION_KIND(0);
        let mut state = COREWEBVIEW2_PERMISSION_STATE(0);
        let mut origin = PWSTR::null();
        let _ = setting.PermissionKind(&mut kind);
        let _ = setting.PermissionState(&mut state);
        let _ = setting.PermissionOrigin(&mut origin);
        let origin_text = if origin.0.is_null() {
            String::new()
        } else {
            let text = origin.to_string().unwrap_or_default();
            CoTaskMemFree(Some(origin.0 as *const _));
            text
        };
        format!("kind={} state={} origin={origin_text}", kind.0, state.0)
    }
}

fn confirm_picker(file: bool) {
    let _ = file;
    DIALOG_HWND.store(0, Ordering::SeqCst);
    let mut titles = String::new();
    unsafe {
        let _ = EnumWindows(Some(collect_window), LPARAM(&mut titles as *mut String as isize));
    }
    let _ = fs::write(out_dir().join("picker-windows.txt"), &titles);
    eprintln!("{titles}");
    let hwnd = DIALOG_HWND.load(Ordering::SeqCst);
    if hwnd == 0 {
        eprintln!("no file dialog window found; not sending keys");
        return;
    }
    let controls = out_dir().join("picker-controls.txt");
    let script = format!(
        "$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new(); Add-Type -AssemblyName UIAutomationClient; $win = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]{hwnd}); if (-not $win) {{ 'NO WINDOW' | Set-Content -Encoding utf8 '{path}'; exit 0 }}; $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition); $lines = New-Object System.Collections.Generic.List[string]; foreach ($el in $all) {{ $lines.Add($el.Current.ControlType.ProgrammaticName + ' | ' + $el.Current.Name) }}; $lines | Set-Content -Encoding utf8 '{path}'; $wanted = if ('{kind}' -eq 'file') {{ '열기' }} else {{ '폴더 선택' }}; $button = $null; foreach ($el in $all) {{ if ($el.Current.Name -eq $wanted) {{ $button = $el }} }}; if ($button) {{ try {{ $button.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern).DoDefaultAction(); 'DEFAULT' | Add-Content -Encoding utf8 '{path}' }} catch {{ $rect = $button.Current.BoundingRectangle; $x = [int]($rect.X + $rect.Width / 2); $y = [int]($rect.Y + $rect.Height / 2); Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ProbeMouse {{ [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int x, int y); [DllImport(\"user32.dll\")] public static extern void mouse_event(int f, int x, int y, int d, int e); }}'; [ProbeMouse]::SetCursorPos($x, $y); [ProbeMouse]::mouse_event(2,0,0,0,0); [ProbeMouse]::mouse_event(4,0,0,0,0); \"CLICK $x $y\" | Add-Content -Encoding utf8 '{path}' }} }} else {{ 'NO BUTTON' | Add-Content -Encoding utf8 '{path}' }}",
        hwnd = hwnd,
        path = controls.display().to_string().replace('\'', "''"),
        kind = if file { "file" } else { "dir" }
    );
    let _ = Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .status();
}

unsafe extern "system" fn collect_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if IsWindowVisible(hwnd).as_bool() {
        let mut buf = [0u16; 256];
        let count = GetWindowTextW(hwnd, &mut buf);
        if count > 0 {
            let title = String::from_utf16_lossy(&buf[..count as usize]);
            if title.contains("폴더 선택") || title.contains("파일 선택") || title == "열기" || title.contains("파일 열기") {
                DIALOG_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
            }
            let slot = &mut *(lparam.0 as *mut String);
            slot.push_str(&title);
            slot.push('\n');
        }
    }
    BOOL(1)
}

fn click_center(bits: isize) {
    let hwnd = HWND(bits as *mut std::ffi::c_void);
    unsafe {
        let _ = SetForegroundWindow(hwnd);
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_ok() {
            let x = (rect.left + rect.right) / 2;
            let y = (rect.top + rect.bottom) / 2;
            let _ = SetCursorPos(x, y);
            mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
        }
    }
}

fn wide_str(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn hresult_of(error: &webview2_com::Error) -> HRESULT {
    match error {
        webview2_com::Error::WindowsError(error) => error.code(),
        _ => E_FAIL,
    }
}

fn wide_null(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn compare() -> i32 {
    let baseline_path = out_dir().join("baseline.json");
    let baseline = match load_json(&baseline_path) {
        Some(value) => value,
        None => {
            eprintln!("missing {}", baseline_path.display());
            return 2;
        }
    };
    let mut rounds = Vec::new();
    if let Ok(entries) = fs::read_dir(out_dir()) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("webview") && name.ends_with(".json") {
                if let Some(value) = load_json(&entry.path()) {
                    rounds.push((name, value));
                }
            }
        }
    }
    rounds.sort_by(|a, b| a.0.cmp(&b.0));
    let mut summary = json!({
        "baseline": summarize_page(&baseline),
        "rounds": [],
    });
    for (name, report) in &rounds {
        let diff = diff_reports(&baseline, report);
        println!("{name}");
        println!("{}", serde_json::to_string_pretty(&diff).unwrap());
        summary["rounds"].as_array_mut().unwrap().push(json!({ "file": name, "diff": diff, "page": summarize_page(report) }));
    }
    let path = out_dir().join("summary.json");
    let _ = fs::write(&path, serde_json::to_string_pretty(&summary).unwrap());
    println!("wrote {}", path.display());
    0
}

fn load_json(path: &Path) -> Option<Value> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn page<'a>(report: &'a Value) -> &'a Value {
    report.get("page").unwrap_or(report)
}

fn summarize_page(report: &Value) -> Value {
    let page = page(report);
    let snapshot = &page["snapshot"];
    json!({
        "fatal": page.get("fatal").cloned().unwrap_or(Value::Null),
        "dbError": page.get("dbError").cloned().unwrap_or(Value::Null),
        "db": page.get("db").cloned().unwrap_or(Value::Null),
        "apis": page.get("apis").cloned().unwrap_or(Value::Null),
        "observer": page.get("observer").cloned().unwrap_or(Value::Null),
        "playlist": snapshot["playlist"].as_array().map(|items| items.len()).unwrap_or(0),
        "favorites": snapshot["favorites"].as_array().map(|items| items.len()).unwrap_or(0),
        "roots": page["roots"].as_array().map(|items| items.len()).unwrap_or(0),
        "reads": page["reads"].as_array().map(|items| items.len()).unwrap_or(0),
        "ua": page.get("ua").cloned().unwrap_or(Value::Null),
        "permissions": report.get("permissions").cloned().unwrap_or(json!([])),
        "probeHandles": page.get("probeHandles").cloned().unwrap_or(Value::Null),
    })
}

fn diff_reports(baseline: &Value, other: &Value) -> Value {
    let left = page(baseline);
    let right = page(other);
    let left_snap = &left["snapshot"];
    let right_snap = &right["snapshot"];
    let reads = diff_reads(&left["reads"], &right["reads"]);
    json!({
        "fatal": right.get("fatal").cloned().unwrap_or(Value::Null),
        "dbError": right.get("dbError").cloned().unwrap_or(Value::Null),
        "apis": right.get("apis").cloned().unwrap_or(Value::Null),
        "observer": right.get("observer").cloned().unwrap_or(Value::Null),
        "playlist": left_snap["playlist"] == right_snap["playlist"],
        "favorites": left_snap["favorites"] == right_snap["favorites"],
        "currentId": left_snap["currentId"] == right_snap["currentId"],
        "mode": left_snap["mode"] == right_snap["mode"],
        "scroll": left_snap["scroll"] == right_snap["scroll"],
        "seen": left_snap["seen"] == right_snap["seen"],
        "roots": diff_roots(&left["roots"], &right["roots"]),
        "reads": reads,
        "probeHandles": right.get("probeHandles").cloned().unwrap_or(Value::Null),
    })
}

fn diff_roots(left: &Value, right: &Value) -> Value {
    let left = left.as_array().cloned().unwrap_or_default();
    let right = right.as_array().cloned().unwrap_or_default();
    let mut rows = Vec::new();
    for item in &right {
        let id = item["id"].as_str().unwrap_or("");
        let before = left.iter().find(|root| root["id"].as_str() == Some(id));
        rows.push(json!({
            "id": id,
            "name": item["name"].as_str().unwrap_or(""),
            "baselineQuery": before.and_then(|root| root["handle"]["query"].as_str()).unwrap_or(""),
            "query": item["handle"]["query"].as_str().unwrap_or(""),
            "kind": item["handle"]["kind"].as_str().unwrap_or(""),
            "present": item["handle"]["present"].as_bool().unwrap_or(false),
            "queryError": item["handle"].get("queryError").cloned().unwrap_or(Value::Null),
        }));
    }
    json!({ "baselineCount": left.len(), "count": right.len(), "rows": rows })
}

fn diff_reads(left: &Value, right: &Value) -> Value {
    let left = left.as_array().cloned().unwrap_or_default();
    let right = right.as_array().cloned().unwrap_or_default();
    let mut by_id = std::collections::BTreeMap::new();
    for item in &right {
        if let Some(id) = item["id"].as_str() {
            by_id.insert(id.to_string(), item.clone());
        }
    }
    let mut both_ok = 0;
    let mut hash_mismatch = 0;
    let mut regressed = 0;
    let mut both_failed = 0;
    let mut missing = 0;
    let mut regression_errors = std::collections::BTreeMap::<String, usize>::new();
    for item in &left {
        let Some(id) = item["id"].as_str() else { continue };
        let Some(other) = by_id.get(id) else {
            missing += 1;
            continue;
        };
        let left_ok = item["ok"].as_bool().unwrap_or(false);
        let right_ok = other["ok"].as_bool().unwrap_or(false);
        if left_ok && right_ok {
            if item["sha256"] == other["sha256"] && item["bytes"] == other["bytes"] {
                both_ok += 1;
            } else {
                hash_mismatch += 1;
            }
        } else if left_ok && !right_ok {
            regressed += 1;
            let name = other["error"].as_str().unwrap_or("unknown").to_string();
            *regression_errors.entry(name).or_default() += 1;
        } else if !left_ok && !right_ok {
            both_failed += 1;
        }
    }
    json!({
        "baseline": left.len(),
        "round": right.len(),
        "bothOk": both_ok,
        "hashMismatch": hash_mismatch,
        "regressed": regressed,
        "regressionErrors": regression_errors,
        "bothFailed": both_failed,
        "missing": missing,
    })
}
