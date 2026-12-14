//! Binds an existing library root to a native folder picker, then recreates
//! the read handle on later launches. The original browser profile is only read.

use serde_json::{json, Value};
use std::cell::RefCell;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::Mutex;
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
        System::Com::*,
        System::LibraryLoader::*,
        UI::HiDpi::*,
        UI::Shell::*,
        UI::WindowsAndMessaging::*,
    },
};

const PAGE: &str = include_str!("aplus_page.html");

static WINDOW: AtomicIsize = AtomicIsize::new(0);
static SAVED: AtomicBool = AtomicBool::new(false);
static PHASE: Mutex<String> = Mutex::new(String::new());
static LIBRARY: Mutex<Option<Value>> = Mutex::new(None);
static RESULT: Mutex<Option<Value>> = Mutex::new(None);
static PICKED: Mutex<Option<PathBuf>> = Mutex::new(None);

thread_local! {
    static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
    static WEBVIEW: RefCell<Option<ICoreWebView2>> = const { RefCell::new(None) };
    static ENVIRONMENT: RefCell<Option<ICoreWebView2Environment>> = const { RefCell::new(None) };
}

fn main() {
    let command = env::args().nth(1).unwrap_or_else(|| "help".to_string());
    let code = match command.as_str() {
        "bind" => run("bind"),
        "launch" => run("launch"),
        _ => {
            eprintln!("usage: mdreader-aplus bind|launch");
            2
        }
    };
    std::process::exit(code);
}

fn local_mdreader() -> PathBuf {
    PathBuf::from(env::var_os("LOCALAPPDATA").expect("LOCALAPPDATA")).join("MDreader")
}

fn udf() -> PathBuf {
    local_mdreader().join("probe-aplus")
}

fn out_dir() -> PathBuf {
    local_mdreader().join("probe-out")
}

fn paths_file() -> PathBuf {
    out_dir().join("aplus-roots.json")
}

fn run(phase: &str) -> i32 {
    let _ = fs::create_dir_all(out_dir());
    *PHASE.lock().expect("phase") = phase.to_string();
    let before = idb_hashes();
    if phase == "bind" {
        if profile_busy() {
            eprintln!("original profile is open");
            return 3;
        }
        if let Err(error) = copy_profile() {
            eprintln!("copy failed: {error}");
            return 3;
        }
    } else if !paths_file().is_file() {
        eprintln!("missing {}", paths_file().display());
        return 2;
    }
    if let Err(error) = serve() {
        eprintln!("server: {error}");
        return 2;
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let Some(hwnd) = create_window() else {
        eprintln!("window failed");
        return 2;
    };
    WINDOW.store(hwnd.0 as isize, Ordering::SeqCst);
    unsafe { let _ = SetTimer(Some(hwnd), 1, 60_000, None); }
    let url = format!("http://localhost:4731/?phase={phase}");
    if let Err(error) = open_webview(hwnd, &url) {
        eprintln!("webview: {error}");
        return 2;
    }
    unsafe {
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    let after = idb_hashes();
    let unchanged = before == after;
    let result = RESULT.lock().expect("result").clone();
    let report = json!({
        "phase": phase,
        "originalUnchanged": unchanged,
        "pickedFromDialog": PICKED.lock().expect("picked").clone().map(|path| path.display().to_string()),
        "page": result,
    });
    let path = out_dir().join(format!("aplus-{phase}.json"));
    let _ = fs::write(&path, serde_json::to_string_pretty(&report).unwrap());
    eprintln!("saved {} originalUnchanged={unchanged}", path.display());
    if !unchanged { return 3; }
    if phase == "bind" {
        let same = result.as_ref().and_then(|value| value.get("same")).and_then(|value| value.as_bool());
        if same == Some(true) {
            if let Some(picked) = PICKED.lock().expect("picked").clone() {
                let root_id = result.as_ref().and_then(|value| value.get("rootId")).and_then(|value| value.as_str()).unwrap_or("");
                let record = json!({ "roots": [{ "id": root_id, "path": picked }] });
                let _ = fs::write(paths_file(), serde_json::to_string_pretty(&record).unwrap());
            }
        } else {
            let _ = fs::remove_file(paths_file());
            return 2;
        }
    }
    if SAVED.load(Ordering::SeqCst) { 0 } else { 2 }
}

fn profile_busy() -> bool {
    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.Name + \"`t\" + $_.CommandLine }"])
        .output();
    let Ok(output) = output else { return true };
    let needle = local_mdreader().join("browser").to_string_lossy().to_ascii_lowercase();
    String::from_utf8_lossy(&output.stdout).lines().any(|line| {
        let mut parts = line.splitn(2, '\t');
        let name = parts.next().unwrap_or("");
        let command = parts.next().unwrap_or("");
        name.eq_ignore_ascii_case("MDreader.exe") || command.to_ascii_lowercase().contains(&needle)
    })
}

fn copy_profile() -> std::io::Result<()> {
    let source = local_mdreader().join("browser");
    let dest = udf();
    if dest.exists() { fs::remove_dir_all(&dest)?; }
    let root = dest.join("EBWebView");
    copy_dir(&source.join("Default"), &root.join("Default"))?;
    fs::copy(source.join("Local State"), root.join("Local State"))?;
    Ok(())
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() { copy_dir(&entry.path(), &to)?; }
        else if entry.file_type()?.is_file() { fs::copy(entry.path(), &to)?; }
    }
    Ok(())
}

fn idb_hashes() -> Vec<(String, String)> {
    let dir = local_mdreader().join("browser").join("Default").join("IndexedDB").join("http_localhost_4731.indexeddb.leveldb");
    let mut rows = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else { return rows };
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) { continue }
        let Ok(bytes) = fs::read(entry.path()) else { continue };
        rows.push((entry.file_name().to_string_lossy().into_owned(), format!("{}:{}", bytes.len(), simple_hash(&bytes))));
    }
    rows.sort();
    rows
}

fn simple_hash(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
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
    stream.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 8192];
    let header_end = loop {
        let n = stream.read(&mut tmp)?;
        if n == 0 { return Ok(()); }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") { break pos; }
    };
    let header = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut parts = header.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let path = target.split(['?', '#']).next().unwrap_or("/");
    if method == "GET" && (path == "/" || path == "/index.html") {
        let head = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", PAGE.len());
        stream.write_all(head.as_bytes())?;
        stream.write_all(PAGE.as_bytes())?;
        return Ok(());
    }
    if method == "POST" && (path == "/library" || path == "/result") {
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
        let parsed = serde_json::from_slice::<Value>(&body).unwrap_or_else(|_| json!({"parseError": true}));
        if path == "/library" {
            *LIBRARY.lock().expect("library") = Some(parsed);
            let hwnd = WINDOW.load(Ordering::SeqCst);
            if hwnd != 0 && PHASE.lock().expect("phase").as_str() == "bind" {
                unsafe { let _ = PostMessageW(Some(HWND(hwnd as *mut _)), WM_APP + 5, WPARAM(0), LPARAM(0)); }
            }
        } else {
            *RESULT.lock().expect("result") = Some(parsed);
            SAVED.store(true, Ordering::SeqCst);
            let hwnd = WINDOW.load(Ordering::SeqCst);
            if hwnd != 0 {
                unsafe { let _ = PostMessageW(Some(HWND(hwnd as *mut _)), WM_APP, WPARAM(0), LPARAM(0)); }
            }
        }
        stream.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")?;
    }
    Ok(())
}

fn create_window() -> Option<HWND> {
    unsafe {
        let class = w!("MDreaderAplusProbe");
        let instance = HINSTANCE(GetModuleHandleW(None).ok()?.0);
        let window_class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            lpszClassName: class,
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            ..Default::default()
        };
        RegisterClassW(&window_class);
        CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            w!("MDreader A prime"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            960,
            640,
            None,
            None,
            Some(instance),
            None,
        ).ok()
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_SIZE => {
            let mut rect = RECT::default();
            let _ = GetClientRect(hwnd, &mut rect);
            CONTROLLER.with(|slot| { if let Some(controller) = slot.borrow().as_ref() { let _ = controller.SetBounds(rect); } });
            LRESULT(0)
        }
        WM_TIMER => {
            if !SAVED.load(Ordering::SeqCst) {
                *RESULT.lock().expect("result") = Some(json!({"fatal": "timed out"}));
                SAVED.store(true, Ordering::SeqCst);
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
        message if message == WM_APP + 5 => {
            if let Err(error) = bind_from_picker(hwnd) {
                *RESULT.lock().expect("result") = Some(json!({"fatal": format!("picker: {error}")}));
                SAVED.store(true, Ordering::SeqCst);
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
        WM_APP | WM_CLOSE => {
            CONTROLLER.with(|slot| { if let Some(controller) = slot.borrow_mut().take() { let _ = controller.Close(); } });
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => { PostQuitMessage(0); LRESULT(0) }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

fn bind_from_picker(hwnd: HWND) -> windows::core::Result<()> {
    let root_id = LIBRARY.lock().expect("library").as_ref()
        .and_then(|value| value.pointer("/snapshot/roots/0/id"))
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    let path = pick_folder(hwnd)?;
    eprintln!("picker returned {}", path.display());
    *PICKED.lock().expect("picked") = Some(path.clone());
    post_handle(&root_id, &path)
}

fn pick_folder(owner: HWND) -> windows::core::Result<PathBuf> {
    unsafe {
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let mut options = dialog.GetOptions()?;
        options.0 |= FOS_PICKFOLDERS.0 | FOS_FORCEFILESYSTEM.0 | FOS_PATHMUSTEXIST.0;
        dialog.SetOptions(options)?;
        dialog.SetTitle(w!("MDreader 폴더 연결"))?;
        dialog.SetOkButtonLabel(w!("연결"))?;
        if let Some(seed) = env::var_os("MDREADER_PICK") {
            let wide = wide_path(Path::new(&seed));
            if let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(wide.as_ptr()), None) {
                let _ = dialog.SetFolder(&item);
            }
        }
        thread::spawn(|| drive_dialog());
        dialog.Show(Some(owner))?;
        let item = dialog.GetResult()?;
        let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
        let text = name.to_string().unwrap_or_default();
        CoTaskMemFree(Some(name.0 as *const _));
        Ok(PathBuf::from(text))
    }
}

fn drive_dialog() {
    thread::sleep(Duration::from_millis(700));
    let _ = std::process::Command::new("powershell").args([
        "-NoProfile",
        "-Command",
        "Add-Type -AssemblyName System.Windows.Forms; Start-Sleep -Milliseconds 300; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')",
    ]).status();
}

fn open_webview(hwnd: HWND, url: &str) -> windows::core::Result<()> {
    let wide = wide_path(&udf());
    let environment = {
        let (tx, rx) = std::sync::mpsc::channel();
        CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), PCWSTR(wide.as_ptr()), None, &handler)
                    .map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(move |error_code, environment| {
                error_code?;
                tx.send(environment.ok_or_else(|| Error::from(E_POINTER))).expect("env");
                Ok(())
            }),
        ).map_err(|error| hresult_error(&error))?;
        rx.recv().map_err(|_| Error::from(E_FAIL))??
    };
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
                tx.send(controller.ok_or_else(|| Error::from(E_POINTER))).expect("controller");
                Ok(())
            }),
        ).map_err(|error| hresult_error(&error))?;
        rx.recv().map_err(|_| Error::from(E_FAIL))??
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
    let launch = PHASE.lock().expect("phase").as_str() != "bind";
    unsafe {
        let mut token = 0i64;
        webview.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let success = args.as_ref().map(|args| {
                    let mut ok = BOOL(0);
                    let _ = args.IsSuccess(&mut ok);
                    ok.as_bool()
                }).unwrap_or(false);
                eprintln!("navigation success={success}");
                if launch && success {
                    if let Err(error) = post_saved_roots() {
                        eprintln!("recreate handles: {error}");
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        let address = HSTRING::from(url);
        webview.Navigate(PCWSTR(address.as_ptr()))?;
    }
    let _ = hwnd;
    Ok(())
}

fn post_saved_roots() -> windows::core::Result<()> {
    let bytes = fs::read(paths_file()).map_err(|error| Error::from(HRESULT::from_win32(error.raw_os_error().unwrap_or(1) as u32)))?;
    let saved: Value = serde_json::from_slice(&bytes).map_err(|_| Error::from(E_FAIL))?;
    let roots = saved.get("roots").and_then(|value| value.as_array()).cloned().unwrap_or_default();
    for root in roots {
        let id = root.get("id").and_then(|value| value.as_str()).unwrap_or("");
        let path = root.get("path").and_then(|value| value.as_str()).unwrap_or("");
        if id.is_empty() || path.is_empty() { continue; }
        post_handle(id, Path::new(path))?;
    }
    Ok(())
}

fn post_handle(root_id: &str, path: &Path) -> windows::core::Result<()> {
    let environment = ENVIRONMENT.with(|slot| slot.borrow().clone()).ok_or_else(|| Error::from(E_POINTER))?;
    let webview = WEBVIEW.with(|slot| slot.borrow().clone()).ok_or_else(|| Error::from(E_POINTER))?;
    let env14 = environment.cast::<ICoreWebView2Environment14>()?;
    let webview23 = webview.cast::<ICoreWebView2_23>()?;
    let wide = wide_path(path);
    let directory = unsafe {
        env14.CreateWebFileSystemDirectoryHandle(PCWSTR(wide.as_ptr()), COREWEBVIEW2_FILE_SYSTEM_HANDLE_PERMISSION_READ_ONLY)?
    };
    let mut items = [Some(directory.cast::<IUnknown>()?)];
    let mut collection: Option<ICoreWebView2ObjectCollection> = None;
    unsafe { env14.CreateObjectCollection(1, items.as_mut_ptr(), &mut collection)?; }
    let collection = collection.ok_or_else(|| Error::from(E_POINTER))?;
    let message = HSTRING::from(serde_json::json!({"kind": "rebind", "rootId": root_id}).to_string());
    unsafe { webview23.PostWebMessageAsJsonWithAdditionalObjects(PCWSTR(message.as_ptr()), &collection)?; }
    eprintln!("posted recreated handle for root {root_id}");
    Ok(())
}

fn hresult_error(error: &webview2_com::Error) -> Error {
    match error {
        webview2_com::Error::WindowsError(error) => Error::from(error.code()),
        _ => Error::from(E_FAIL),
    }
}

fn wide_path(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}
