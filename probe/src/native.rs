//! Checks whether a host-created WebView2 file-system handle stays readable
//! after restart, without requestPermission. Does not touch the original profile.

use serde_json::{json, Value};
use std::cell::RefCell;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::Duration;

use webview2_com::{
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    Microsoft::Web::WebView2::Win32::*, NavigationCompletedEventHandler,
};
use windows::{
    core::*,
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        System::{Com::*, LibraryLoader::*},
        UI::{HiDpi::*, WindowsAndMessaging::*},
    },
};

const PAGE: &str = include_str!("native_page.html");

static SAVED: AtomicBool = AtomicBool::new(false);
static WINDOW: AtomicIsize = AtomicIsize::new(0);
static DONE: Mutex<bool> = Mutex::new(false);
static DONE_CV: Condvar = Condvar::new();
static OUT: Mutex<Option<PathBuf>> = Mutex::new(None);
static NOTES: Mutex<Vec<String>> = Mutex::new(Vec::new());

thread_local! {
    static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
    static WEBVIEW: RefCell<Option<ICoreWebView2>> = const { RefCell::new(None) };
    static ENVIRONMENT: RefCell<Option<ICoreWebView2Environment>> = const { RefCell::new(None) };
}

fn main() {
    let command = env::args().nth(1).unwrap_or_else(|| "help".to_string());
    let code = match command.as_str() {
        "grant" => run("grant", true),
        "picked" => run("picked", true),
        "restore" => run("restore", false),
        "scan" => {
            println!("{}", serde_json::to_string_pretty(&scan_paths()).unwrap());
            0
        }
        _ => {
            eprintln!("usage: mdreader-native-probe grant|restore|scan");
            2
        }
    };
    std::process::exit(code);
}

fn local_mdreader() -> PathBuf {
    PathBuf::from(env::var_os("LOCALAPPDATA").expect("LOCALAPPDATA")).join("MDreader")
}

fn udf() -> PathBuf {
    local_mdreader().join("probe-native")
}

fn fixture_dir() -> PathBuf {
    local_mdreader().join("probe-fixtures")
}

fn out_dir() -> PathBuf {
    local_mdreader().join("probe-out")
}

fn run(phase: &str, fresh: bool) -> i32 {
    let _ = fs::create_dir_all(out_dir());
    let _ = fs::create_dir_all(fixture_dir());
    let sample = fixture_dir().join("sample.md");
    if !sample.is_file() {
        let _ = fs::write(&sample, "mdreader probe fixture\n");
    }
    if fresh {
        if udf().exists() {
            let _ = fs::remove_dir_all(udf());
        }
        let _ = fs::write(out_dir().join("native-path-scan.json"), serde_json::to_string_pretty(&scan_paths()).unwrap());
    }
    *OUT.lock().expect("out") = Some(out_dir().join(format!("native-{phase}.json")));
    if let Err(error) = serve() {
        save_failure(&format!("server: {error}"));
        return 2;
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let Some(hwnd) = create_window() else {
        save_failure("could not create the window");
        return 2;
    };
    WINDOW.store(hwnd.0 as isize, Ordering::SeqCst);
    unsafe { let _ = SetTimer(Some(hwnd), 1, 30_000, None); }
    let url = format!("http://localhost:4731/?phase={phase}");
    if let Err(error) = open_webview(hwnd, &udf(), &url, phase != "restore") {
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
    if SAVED.load(Ordering::SeqCst) { 0 } else { 2 }
}

fn scan_paths() -> Value {
    let browser = local_mdreader().join("browser");
    let prefs = browser.join("Default").join("Preferences");
    let prefs_text = fs::read_to_string(&prefs).unwrap_or_default();
    let picked = prefs_text.split("file_system_last_picked_directory").nth(1).map(|chunk| {
        chunk.split("\"path\":\"").nth(1).and_then(|rest| rest.split('"').next()).unwrap_or("").replace("\\\\", "\\")
    }).unwrap_or_default();
    let mut hits = Vec::new();
    if !picked.is_empty() {
        let idb = browser.join("Default").join("IndexedDB").join("http_localhost_4731.indexeddb.leveldb");
        if let Ok(entries) = fs::read_dir(&idb) {
            for entry in entries.flatten() {
                if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) { continue }
                let Ok(bytes) = fs::read(entry.path()) else { continue };
                hits.push(json!({
                    "file": entry.file_name().to_string_lossy(),
                    "utf8": contains_bytes(&bytes, picked.as_bytes()),
                    "utf16": contains_bytes(&bytes, &utf16_le(&picked)),
                    "escapedUtf8": contains_bytes(&bytes, picked.replace('\\', "\\\\").as_bytes()),
                }));
            }
        }
    }
    json!({
        "preferencesHaveLastPickedPath": !picked.is_empty(),
        "pickedPathBytes": picked.len(),
        "indexedDbHits": hits,
        "bindingsPresent": true,
    })
}

fn utf16_le(text: &str) -> Vec<u8> {
    text.encode_utf16().flat_map(|unit| unit.to_le_bytes()).collect()
}

fn contains_bytes(hay: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && hay.windows(needle.len()).any(|window| window == needle)
}

fn serve() -> std::io::Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", 4731)).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::AddrInUse, "Port 4731 is already in use.")
    })?;
    thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(stream) = conn else { continue };
            thread::spawn(|| { let _ = handle(stream); });
        }
    });
    Ok(())
}

fn handle(mut stream: TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(20)))?;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 8192];
    let header_end = loop {
        let n = stream.read(&mut tmp)?;
        if n == 0 { return Ok(()); }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") { break pos; }
    };
    let header = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let request = header.lines().next().unwrap_or("");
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
    if method == "POST" && path == "/result" {
        let mut length = 0usize;
        for line in header.lines() {
            if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap_or(0);
            }
        }
        let mut body = buf[header_end + 4..].to_vec();
        while body.len() < length {
            let n = stream.read(&mut tmp)?;
            if n == 0 { break; }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(length);
        save_page(&body);
        stream.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")?;
    }
    Ok(())
}

fn save_page(body: &[u8]) {
    if SAVED.swap(true, Ordering::SeqCst) { return; }
    let page: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({"parseError": true}));
    let report = json!({
        "notes": NOTES.lock().expect("notes").clone(),
        "page": page,
    });
    if let Some(path) = OUT.lock().expect("out").clone() {
        let _ = fs::write(&path, serde_json::to_string_pretty(&report).unwrap());
        eprintln!("saved {}", path.display());
    }
    finish();
}

fn save_failure(message: &str) {
    if SAVED.swap(true, Ordering::SeqCst) { return; }
    let report = json!({
        "notes": NOTES.lock().expect("notes").clone(),
        "page": { "fatal": message },
    });
    if let Some(path) = OUT.lock().expect("out").clone() {
        let _ = fs::write(&path, serde_json::to_string_pretty(&report).unwrap());
    }
    finish();
}

fn finish() {
    *DONE.lock().expect("done") = true;
    DONE_CV.notify_all();
    let hwnd = WINDOW.load(Ordering::SeqCst);
    if hwnd != 0 {
        unsafe { let _ = PostMessageW(Some(HWND(hwnd as *mut _)), WM_APP, WPARAM(0), LPARAM(0)); }
    }
}

fn note(text: impl Into<String>) {
    let text = text.into();
    eprintln!("{text}");
    NOTES.lock().expect("notes").push(text);
}

fn create_window() -> Option<HWND> {
    unsafe {
        let class = w!("MDreaderNativeProbe");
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
            w!("MDreader Native Handle Probe"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            900,
            600,
            None,
            None,
            Some(instance),
            None,
        ).ok()?;
        let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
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
            if !SAVED.load(Ordering::SeqCst) { save_failure("timed out"); }
            LRESULT(0)
        }
        WM_APP | WM_CLOSE => {
            CONTROLLER.with(|slot| {
                if let Some(controller) = slot.borrow_mut().take() {
                    let _ = controller.Close();
                }
            });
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

fn open_webview(hwnd: HWND, udf: &Path, url: &str, grant: bool) -> windows::core::Result<()> {
    let wide = wide_path(udf);
    let environment = {
        let (tx, rx) = std::sync::mpsc::channel();
        CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), PCWSTR(wide.as_ptr()), None, &handler)
                    .map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(move |error_code, environment| {
                error_code?;
                tx.send(environment.ok_or_else(|| windows::core::Error::from(E_POINTER))).expect("env");
                Ok(())
            }),
        ).map_err(|error| windows::core::Error::from(hresult_of(&error)))?;
        rx.recv().map_err(|_| windows::core::Error::from(E_FAIL))??
    };
    let env14 = environment.cast::<ICoreWebView2Environment14>();
    note(match &env14 {
        Ok(_) => "ICoreWebView2Environment14: yes".to_string(),
        Err(error) => format!("ICoreWebView2Environment14: {error}"),
    });
    ENVIRONMENT.with(|slot| { slot.replace(Some(environment.clone())); });

    let controller = {
        let (tx, rx) = std::sync::mpsc::channel();
        let environment = environment.clone();
        CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                environment.CreateCoreWebView2Controller(hwnd, &handler).map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(move |error_code, controller| {
                error_code?;
                tx.send(controller.ok_or_else(|| windows::core::Error::from(E_POINTER))).expect("controller");
                Ok(())
            }),
        ).map_err(|error| windows::core::Error::from(hresult_of(&error)))?;
        rx.recv().map_err(|_| windows::core::Error::from(E_FAIL))??
    };
    let mut rect = RECT::default();
    unsafe {
        let _ = GetClientRect(hwnd, &mut rect);
        controller.SetBounds(rect)?;
        controller.SetIsVisible(true)?;
    }
    let webview = unsafe { controller.CoreWebView2()? };
    CONTROLLER.with(|slot| { slot.replace(Some(controller)); });
    WEBVIEW.with(|slot| { slot.replace(Some(webview.clone())); });
    let webview23 = webview.cast::<ICoreWebView2_23>();
    note(match &webview23 {
        Ok(_) => "ICoreWebView2_23: yes".to_string(),
        Err(error) => format!("ICoreWebView2_23: {error}"),
    });

    unsafe {
        let mut token = 0i64;
        webview.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let success = args.as_ref().map(|args| {
                    let mut ok = BOOL(0);
                    let _ = args.IsSuccess(&mut ok);
                    ok.as_bool()
                }).unwrap_or(false);
                note(format!("navigation success={success}"));
                if grant && success {
                    if let Err(error) = post_native_handles() {
                        note(format!("post handles: {error}"));
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        let address = HSTRING::from(url);
        webview.Navigate(PCWSTR(address.as_ptr()))?;
    }
    Ok(())
}

fn post_native_handles() -> windows::core::Result<()> {
    let environment = ENVIRONMENT.with(|slot| slot.borrow().clone()).ok_or_else(|| windows::core::Error::from(E_POINTER))?;
    let webview = WEBVIEW.with(|slot| slot.borrow().clone()).ok_or_else(|| windows::core::Error::from(E_POINTER))?;
    let env14 = environment.cast::<ICoreWebView2Environment14>()?;
    let webview23 = webview.cast::<ICoreWebView2_23>()?;
    let directory = native_directory();
    let file = fs::read_dir(&directory).ok().and_then(|entries| {
        entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).find(|path| {
            path.extension().and_then(|ext| ext.to_str()).map(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown")).unwrap_or(false)
        })
    }).unwrap_or_else(|| directory.join("demo.md"));
    let directory_path = wide_path(&directory);
    let file_path = wide_path(&file);
    let directory = unsafe {
        env14.CreateWebFileSystemDirectoryHandle(PCWSTR(directory_path.as_ptr()), COREWEBVIEW2_FILE_SYSTEM_HANDLE_PERMISSION_READ_ONLY)?
    };
    let file = unsafe {
        env14.CreateWebFileSystemFileHandle(PCWSTR(file_path.as_ptr()), COREWEBVIEW2_FILE_SYSTEM_HANDLE_PERMISSION_READ_ONLY)?
    };
    note(format!("host directory path={}", host_path(&directory)));
    note(format!("host file path={}", host_path(&file)));
    let mut items = [
        Some(directory.cast::<IUnknown>()?),
        Some(file.cast::<IUnknown>()?),
    ];
    let mut collection: Option<ICoreWebView2ObjectCollection> = None;
    unsafe { env14.CreateObjectCollection(items.len() as u32, items.as_mut_ptr(), &mut collection)?; }
    let collection = collection.ok_or_else(|| windows::core::Error::from(E_POINTER))?;
    let message = HSTRING::from(r#"{"kind":"native-handles"}"#);
    unsafe { webview23.PostWebMessageAsJsonWithAdditionalObjects(PCWSTR(message.as_ptr()), &collection)?; }
    note("posted directory and file handles");
    Ok(())
}

fn host_path(handle: &ICoreWebView2FileSystemHandle) -> String {
    unsafe {
        let mut path = PWSTR::null();
        if handle.Path(&mut path).is_err() || path.0.is_null() { return String::new(); }
        let text = path.to_string().unwrap_or_default();
        CoTaskMemFree(Some(path.0 as *const _));
        text
    }
}

fn hresult_of(error: &webview2_com::Error) -> HRESULT {
    match error {
        webview2_com::Error::WindowsError(error) => error.code(),
        _ => E_FAIL,
    }
}

fn native_directory() -> PathBuf {
    if env::args().any(|arg| arg == "picked") {
        if let Some(path) = last_picked_directory() {
            if path.is_dir() { return path; }
        }
    }
    PathBuf::from(r"D:\My_Programs\MDreader\samples")
}

fn last_picked_directory() -> Option<PathBuf> {
    let prefs = local_mdreader().join("browser").join("Default").join("Preferences");
    let text = fs::read_to_string(prefs).ok()?;
    let chunk = text.split("file_system_last_picked_directory").nth(1)?;
    let raw = chunk.split("\"path\":\"").nth(1)?.split('"').next()?;
    let path = PathBuf::from(raw.replace("\\\\", "\\"));
    path.is_dir().then_some(path)
}

fn wide_path(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}
