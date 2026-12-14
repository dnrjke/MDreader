//! WebView2 window, one-time profile copy, and registered-folder handles.

use serde_json::{json, Value};
use std::cell::RefCell;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use webview2_com::{
    AcceleratorKeyPressedEventHandler, CreateCoreWebView2ControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationCompletedEventHandler, NavigationStartingEventHandler, NewWindowRequestedEventHandler,
    WebMessageReceivedEventHandler,
};
use std::result::Result;
use windows::core::{w, BOOL, Error, HSTRING, IUnknown, Interface, PCWSTR, PWSTR};
use windows::{
    Win32::Foundation::*,
    Win32::Graphics::Gdi::*,
    Win32::System::Com::*,
    Win32::System::LibraryLoader::*,
    Win32::System::Threading::*,
    Win32::UI::HiDpi::*,
    Win32::UI::Input::KeyboardAndMouse::*,
    Win32::UI::Shell::*,
    Win32::UI::WindowsAndMessaging::*,
};

const ORIGIN: &str = "http://localhost:4731";

static CLOSING: AtomicBool = AtomicBool::new(false);
static NATIVE: AtomicBool = AtomicBool::new(false);
static PENDING: Mutex<Option<PathBuf>> = Mutex::new(None);

thread_local! {
    static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
    static WEBVIEW: RefCell<Option<ICoreWebView2>> = const { RefCell::new(None) };
    static ENVIRONMENT: RefCell<Option<ICoreWebView2Environment>> = const { RefCell::new(None) };
}

pub fn primary_instance() -> bool {
    unsafe {
        let name = wide("Local\\MDreader.Single");
        let handle = CreateMutexW(None, true, PCWSTR(name.as_ptr()));
        if handle.is_err() { return true; }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let ready = wide("Local\\MDreader.Ready");
            if let Ok(event) = OpenEventW(SYNCHRONIZATION_SYNCHRONIZE, false, PCWSTR(ready.as_ptr())) {
                let _ = WaitForSingleObject(event, 60_000);
            }
            if let Ok(hwnd) = FindWindowW(w!("MDreaderHost"), None) {
                let _ = PostMessageW(Some(hwnd), WM_APP + 2, WPARAM(0), LPARAM(0));
            }
            return false;
        }
        let ready = wide("Local\\MDreader.Ready");
        let _ = CreateEventW(None, true, false, PCWSTR(ready.as_ptr()));
        true
    }
}

pub fn prepare_profile() -> Result<(), String> {
    let marker = mdreader_dir().join("migration.json");
    if marker.is_file() { return Ok(()); }
    let browser = mdreader_dir().join("browser");
    if !browser.join("Default").is_dir() {
        write_json(&marker, &json!({"complete": true, "kind": "empty"}))?;
        return Ok(());
    }
    release_previous_reader(&browser);
    let dest = webview_dir();
    if dest.exists() {
        return Err("The WebView2 data folder already exists and has not been migrated. It was left untouched.".into());
    }
    let temp = mdreader_dir().join("migration-tmp");
    if temp.exists() { let _ = fs::remove_dir_all(&temp); }
    copy_dir(&browser.join("Default"), &temp.join("EBWebView").join("Default")).map_err(|e| e.to_string())?;
    fs::copy(browser.join("Local State"), temp.join("EBWebView").join("Local State")).map_err(|e| e.to_string())?;
    if !temp.join("EBWebView").join("Default").join("IndexedDB").exists() && browser.join("Default").join("IndexedDB").exists() {
        let _ = fs::remove_dir_all(&temp);
        return Err("The profile copy did not include the saved library.".into());
    }
    fs::rename(&temp, &dest).map_err(|e| e.to_string())?;
    if !dest.join("EBWebView").join("Default").is_dir() {
        return Err("The migrated profile is not in the expected place.".into());
    }
    write_json(&marker, &json!({"complete": true, "kind": "copied"}))
}

pub fn run() -> Result<(), String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let hwnd = create_window().map_err(|error| error.to_string())?;
    open_webview(hwnd).map_err(|error| format!("WebView2 runtime is unavailable.\n{error}"))?;
    unsafe {
        let ready = wide("Local\\MDreader.Ready");
        if let Ok(event) = OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(ready.as_ptr())) {
            let _ = SetEvent(event);
        }
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    Ok(())
}

fn mdreader_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("MDreader")
}

fn webview_dir() -> PathBuf { mdreader_dir().join("webview") }
fn roots_file() -> PathBuf { mdreader_dir().join("roots.json") }
fn theme_file() -> PathBuf { mdreader_dir().join("window-theme") }

fn profile_holders(browser: &Path) -> Vec<u32> {
    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.ProcessId.ToString() + \"`t\" + $_.CommandLine }"])
        .output();
    let Ok(output) = output else { return Vec::new() };
    let needle = browser.to_string_lossy().to_ascii_lowercase();
    let self_pid = std::process::id();
    String::from_utf8_lossy(&output.stdout).lines().filter_map(|line| {
        let mut parts = line.splitn(2, '\t');
        let pid: u32 = parts.next()?.trim().parse().ok()?;
        let command = parts.next().unwrap_or("");
        if pid == self_pid || !command.to_ascii_lowercase().contains(&needle) { None }
        else { Some(pid) }
    }).collect()
}

fn other_reader_pids(browser: &Path) -> Vec<u32> {
    let mut pids = profile_holders(browser);
    let output = std::process::Command::new("powershell")
        .args(["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'MDreader.exe' } | ForEach-Object { $_.ProcessId }"])
        .output();
    let self_pid = std::process::id();
    if let Ok(output) = output {
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            if let Ok(pid) = line.trim().parse::<u32>() {
                if pid != self_pid && !pids.contains(&pid) { pids.push(pid); }
            }
        }
    }
    pids
}

fn release_previous_reader(browser: &Path) {
    let holders = other_reader_pids(browser);
    if holders.is_empty() && !port_open() { return; }
    unsafe {
        let _ = EnumWindows(Some(close_owned_window), LPARAM(&holders as *const Vec<u32> as isize));
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    while std::time::Instant::now() < deadline {
        if other_reader_pids(browser).is_empty() && !port_open() { return; }
        thread::sleep(Duration::from_millis(200));
    }
    for pid in other_reader_pids(browser) {
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let _ = TerminateProcess(handle, 0);
            }
        }
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(4);
    while std::time::Instant::now() < deadline {
        if other_reader_pids(browser).is_empty() && !port_open() { return; }
        thread::sleep(Duration::from_millis(200));
    }
}

unsafe extern "system" fn close_owned_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let pids = &*(lparam.0 as *const Vec<u32>);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pids.contains(&pid) && IsWindowVisible(hwnd).as_bool() {
        let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
    }
    BOOL(1)
}

fn port_open() -> bool {
    std::net::TcpStream::connect_timeout(
        &"127.0.0.1:4731".parse().unwrap(),
        Duration::from_millis(200),
    ).is_ok()
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() { copy_dir(&entry.path(), &to)?; }
        else if entry.file_type()?.is_file() { fs::copy(entry.path(), to)?; }
    }
    Ok(())
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    fs::write(path, serde_json::to_string_pretty(value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn load_roots() -> Vec<(String, PathBuf)> {
    let Ok(bytes) = fs::read(roots_file()) else { return Vec::new() };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else { return Vec::new() };
    value.get("roots").and_then(|item| item.as_array()).map(|rows| {
        rows.iter().filter_map(|row| {
            let id = row.get("id")?.as_str()?.to_string();
            let path = PathBuf::from(row.get("path")?.as_str()?);
            Some((id, path))
        }).collect()
    }).unwrap_or_default()
}

fn save_roots(rows: &[(String, PathBuf)]) {
    let roots: Vec<_> = rows.iter().map(|(id, path)| json!({"id": id, "path": path})).collect();
    let _ = write_json(&roots_file(), &json!({"roots": roots}));
}

fn create_window() -> windows::core::Result<HWND> {
    unsafe {
        let class = w!("MDreaderHost");
        let instance = HINSTANCE(GetModuleHandleW(None)?.0);
        let window_class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            lpszClassName: class,
            hCursor: LoadCursorW(None, IDC_ARROW)?,
            ..Default::default()
        };
        RegisterClassW(&window_class);
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            w!("MDreader"),
            WS_POPUP | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU | WS_CLIPCHILDREN | WS_VISIBLE,
            80, 60, 1200, 800,
            None, None, Some(instance), None,
        )?;
        apply_caption_theme(hwnd);
        let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
        Ok(hwnd)
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        WM_NCCALCSIZE if wparam.0 != 0 => LRESULT(0),
        WM_GETMINMAXINFO => {
            let info = lparam.0 as *mut MINMAXINFO;
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            let mut monitor_info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(monitor, &mut monitor_info).as_bool() {
                let work = monitor_info.rcWork;
                let area = monitor_info.rcMonitor;
                (*info).ptMaxPosition.x = work.left - area.left;
                (*info).ptMaxPosition.y = work.top - area.top;
                (*info).ptMaxSize.x = work.right - work.left;
                (*info).ptMaxSize.y = work.bottom - work.top;
            }
            LRESULT(0)
        }
        WM_NCHITTEST => hit_test(hwnd, lparam),
        WM_SIZE => {
            let mut rect = RECT::default();
            let _ = GetClientRect(hwnd, &mut rect);
            CONTROLLER.with(|slot| { if let Some(controller) = slot.borrow().as_ref() { let _ = controller.SetBounds(rect); } });
            post_json(&json!({"command": "window", "maximized": IsZoomed(hwnd).as_bool()}));
            LRESULT(0)
        }
        message if message == WM_APP + 3 => { finish_close(hwnd); LRESULT(0) }
        message if message == WM_APP + 2 => {
            post_json(&json!({"command": "new-tab"}));
            let _ = ShowWindow(hwnd, SW_RESTORE);
            let _ = SetForegroundWindow(hwnd);
            LRESULT(0)
        }
        WM_CLOSE => { begin_close(hwnd); LRESULT(0) }
        WM_DESTROY => { PostQuitMessage(0); LRESULT(0) }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

fn saved_theme() -> String {
    fs::read_to_string(theme_file()).unwrap_or_default().trim().to_string()
}

fn theme_night(theme: &str) -> bool {
    matches!(theme, "gray" | "dim" | "dark")
}

fn apply_caption_theme(hwnd: HWND) {
    let theme = saved_theme();
    let dark = theme_night(&theme);
    let immersive: i32 = if dark { 1 } else { 0 };
    let color: u32 = match theme.as_str() {
        "sepia" => 0x00dceaf3,
        "gray" => 0x00403e3e,
        "dim" => 0x0028211c,
        "dark" => 0x00141414,
        _ => 0x00e8eaec,
    };
    unsafe {
        let _ = DwmSetWindowAttribute(hwnd, 20, &immersive as *const i32 as *const _, 4);
        let _ = DwmSetWindowAttribute(hwnd, 34, &color as *const u32 as *const _, 4);
        let _ = DwmSetWindowAttribute(hwnd, 35, &color as *const u32 as *const _, 4);
    }
}

#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(hwnd: HWND, attr: u32, value: *const std::ffi::c_void, size: u32) -> i32;
}

fn hit_test(hwnd: HWND, lparam: LPARAM) -> LRESULT {
    unsafe {
        if IsZoomed(hwnd).as_bool() { return LRESULT(HTCLIENT as isize); }
        let x = (lparam.0 as i16) as i32;
        let y = ((lparam.0 >> 16) as i16) as i32;
        let mut rect = RECT::default();
        let _ = GetWindowRect(hwnd, &mut rect);
        let dpi = GetDpiForWindow(hwnd).max(96);
        let border = (8 * dpi / 96) as i32;
        let left = x < rect.left + border;
        let right = x >= rect.right - border;
        let top = y < rect.top + border;
        let bottom = y >= rect.bottom - border;
        let hit = if top && left { HTTOPLEFT } else if top && right { HTTOPRIGHT } else if bottom && left { HTBOTTOMLEFT }
            else if bottom && right { HTBOTTOMRIGHT } else if left { HTLEFT } else if right { HTRIGHT } else if top { HTTOP }
            else if bottom { HTBOTTOM } else { HTCLIENT };
        LRESULT(hit as isize)
    }
}

fn begin_close(hwnd: HWND) {
    if CLOSING.swap(true, Ordering::SeqCst) { return; }
    post_json(&json!({"command": "flush"}));
    let bits = hwnd.0 as isize;
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1500));
        unsafe { let _ = PostMessageW(Some(HWND(bits as *mut _)), WM_APP + 3, WPARAM(0), LPARAM(0)); }
    });
}

fn finish_close(hwnd: HWND) {
    unsafe {
        CONTROLLER.with(|slot| { if let Some(controller) = slot.borrow_mut().take() { let _ = controller.Close(); } });
        let _ = DestroyWindow(hwnd);
    }
}

fn open_webview(hwnd: HWND) -> windows::core::Result<()> {
    let folder = wide_path(&webview_dir());
    let environment = {
        let (tx, rx) = std::sync::mpsc::channel();
        CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| unsafe {
                CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), PCWSTR(folder.as_ptr()), None, &handler)
                    .map_err(webview2_com::Error::WindowsError)
            }),
            Box::new(move |error_code, environment| {
                error_code?;
                tx.send(environment.ok_or_else(|| Error::from(E_POINTER))).expect("env");
                Ok(())
            }),
        ).map_err(|error| host_error(&error))?;
        rx.recv().map_err(|_| Error::from(E_FAIL))??
    };
    NATIVE.store(environment.cast::<ICoreWebView2Environment14>().is_ok(), Ordering::SeqCst);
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
        ).map_err(|error| host_error(&error))?;
        rx.recv().map_err(|_| Error::from(E_FAIL))??
    };
    if let Ok(controller2) = controller.cast::<ICoreWebView2Controller2>() {
        let (r, g, b) = theme_color();
        let _ = unsafe { controller2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 255, R: r, G: g, B: b }) };
    }
    let mut rect = RECT::default();
    unsafe {
        let _ = GetClientRect(hwnd, &mut rect);
        controller.SetBounds(rect)?;
        controller.SetIsVisible(true)?;
    }
    let webview = unsafe { controller.CoreWebView2()? };
    if webview.cast::<ICoreWebView2_23>().is_err() { NATIVE.store(false, Ordering::SeqCst); }
    if let Ok(settings) = unsafe { webview.Settings() } {
        if let Ok(settings9) = settings.cast::<ICoreWebView2Settings9>() {
            let _ = unsafe { settings9.SetIsNonClientRegionSupportEnabled(true) };
        }
        let _ = unsafe { settings.SetAreDevToolsEnabled(false) };
    }
    unsafe {
        let mut token = 0i64;
        controller.add_AcceleratorKeyPressed(&AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args { let _ = swallow_shortcut(&args); }
            Ok(())
        })), &mut token)?;
    }
    CONTROLLER.with(|slot| { slot.replace(Some(controller)); });
    WEBVIEW.with(|slot| { slot.replace(Some(webview.clone())); });
    unsafe {
        let mut token = 0i64;
        webview.add_WebMessageReceived(&WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args { let _ = on_message(hwnd, &args); }
            Ok(())
        })), &mut token)?;
        webview.add_NavigationStarting(&NavigationStartingEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let uri = take_pwstr(|ptr| args.Uri(ptr));
                if !app_origin(&uri) {
                    let _ = args.SetCancel(true);
                    open_external(&uri);
                }
            }
            Ok(())
        })), &mut token)?;
        webview.add_NewWindowRequested(&NewWindowRequestedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let uri = take_pwstr(|ptr| args.Uri(ptr));
                let _ = args.SetHandled(true);
                open_external(&uri);
            }
            Ok(())
        })), &mut token)?;
        webview.add_NavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(|_, _| {
            post_json(&json!({"kind": "native", "available": NATIVE.load(Ordering::SeqCst)}));
            let ids: Vec<_> = load_roots().iter().map(|(id, _)| id.clone()).collect();
            post_json(&json!({"kind": "registry", "ids": ids}));
            if NATIVE.load(Ordering::SeqCst) {
                for (id, path) in load_roots() { let _ = post_handle(&id, &path); }
            }
            Ok(())
        })), &mut token)?;
        let address = wide(ORIGIN);
        webview.Navigate(PCWSTR(address.as_ptr()))?;
    }
    let _ = hwnd;
    Ok(())
}

fn on_message(hwnd: HWND, args: &ICoreWebView2WebMessageReceivedEventArgs) -> windows::core::Result<()> {
    let source = take_pwstr(|ptr| unsafe { args.Source(ptr) });
    if !app_origin(&source) { return Ok(()); }
    let raw = take_pwstr(|ptr| unsafe { args.WebMessageAsJson(ptr) });
    let Ok(message) = serde_json::from_str::<Value>(&raw) else { return Ok(()) };
    let command = message.get("command").and_then(|value| value.as_str()).unwrap_or("");
    match command {
        "pick-folder" => { let _ = pick_and_post(hwnd); }
        "bind" => {
            let id = message.get("rootId").and_then(|value| value.as_str()).unwrap_or("");
            if let Some(path) = PENDING.lock().expect("pending").clone() {
                if !id.is_empty() {
                    let mut rows = load_roots();
                    rows.retain(|(root, _)| root != id);
                    rows.push((id.to_string(), path));
                    save_roots(&rows);
                }
            }
            *PENDING.lock().expect("pending") = None;
        }
        "discard" => { *PENDING.lock().expect("pending") = None; }
        "unbind" => {
            let id = message.get("rootId").and_then(|value| value.as_str()).unwrap_or("");
            let rows: Vec<_> = load_roots().into_iter().filter(|(root, _)| root != id).collect();
            save_roots(&rows);
        }
        "theme" => {
            let value = message.get("value").and_then(|item| item.as_str()).unwrap_or("light");
            if matches!(value, "light" | "sepia" | "gray" | "dim" | "dark") {
                let _ = fs::write(theme_file(), value);
                apply_caption_theme(hwnd);
            }
        }
        "minimize" => { unsafe { let _ = ShowWindow(hwnd, SW_MINIMIZE); } }
        "maximize" => {
            unsafe {
                let flag = if IsZoomed(hwnd).as_bool() { SW_RESTORE } else { SW_MAXIMIZE };
                let _ = ShowWindow(hwnd, flag);
            }
        }
        "close" => begin_close(hwnd),
        "flush-done" | "flush-fail" => finish_close(hwnd),
        _ => {}
    }
    Ok(())
}

fn pick_and_post(hwnd: HWND) -> windows::core::Result<()> {
    let path = pick_folder(hwnd)?;
    *PENDING.lock().expect("pending") = Some(path.clone());
    post_handle_kind(&path, "picked")
}

fn pick_folder(owner: HWND) -> windows::core::Result<PathBuf> {
    unsafe {
        let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let mut options = dialog.GetOptions()?;
        options.0 |= FOS_PICKFOLDERS.0 | FOS_FORCEFILESYSTEM.0 | FOS_PATHMUSTEXIST.0;
        dialog.SetOptions(options)?;
        dialog.SetTitle(w!("MDreader"))?;
        dialog.Show(Some(owner))?;
        let item = dialog.GetResult()?;
        let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
        let text = name.to_string().unwrap_or_default();
        CoTaskMemFree(Some(name.0 as *const _));
        Ok(PathBuf::from(text))
    }
}

fn post_handle(root_id: &str, path: &Path) -> windows::core::Result<()> {
    if !registered(path) { return Ok(()); }
    let json = json!({"kind": "rebind", "rootId": root_id});
    post_directory(path, &json)
}

fn post_handle_kind(path: &Path, kind: &str) -> windows::core::Result<()> {
    post_directory(path, &json!({"kind": kind}))
}

fn registered(path: &Path) -> bool {
    let pending = PENDING.lock().expect("pending");
    if pending.as_ref().is_some_and(|item| same_path(item, path)) { return true; }
    drop(pending);
    load_roots().iter().any(|(_, saved)| same_path(saved, path))
}

fn same_path(left: &Path, right: &Path) -> bool {
    left == right || left.canonicalize().ok().zip(right.canonicalize().ok()).is_some_and(|(a, b)| a == b)
}

fn post_directory(path: &Path, message: &Value) -> windows::core::Result<()> {
    if !NATIVE.load(Ordering::SeqCst) || !registered(path) { return Ok(()); }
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
    let text = HSTRING::from(message.to_string());
    unsafe { webview23.PostWebMessageAsJsonWithAdditionalObjects(PCWSTR(text.as_ptr()), &collection)?; }
    Ok(())
}

fn post_json(message: &Value) {
    let Some(webview) = WEBVIEW.with(|slot| slot.borrow().clone()) else { return };
    let text = HSTRING::from(message.to_string());
    let _ = unsafe { webview.PostWebMessageAsJson(PCWSTR(text.as_ptr())) };
}

fn swallow_shortcut(args: &ICoreWebView2AcceleratorKeyPressedEventArgs) -> windows::core::Result<()> {
    let mut key = 0u32;
    unsafe { args.VirtualKey(&mut key)?; }
    let ctrl = unsafe { GetKeyState(VK_CONTROL.0 as i32) } < 0;
    let shift = unsafe { GetKeyState(VK_SHIFT.0 as i32) } < 0;
    let block = key == VK_F5.0 as u32 || (ctrl && (key == u32::from(b'R') || key == u32::from(b'W') || key == u32::from(b'T') || key == VK_TAB.0 as u32));
    if !block { return Ok(()); }
    if let Ok(args2) = args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>() {
        let _ = unsafe { args2.SetHandled(true) };
    }
    if ctrl && key == u32::from(b'T') { post_json(&json!({"command": "new-tab"})); }
    if ctrl && key == u32::from(b'W') { post_json(&json!({"command": "close-tab"})); }
    if ctrl && key == VK_TAB.0 as u32 { post_json(&json!({"command": "cycle", "delta": if shift { -1 } else { 1 }})); }
    Ok(())
}

fn app_origin(uri: &str) -> bool {
    let Some(rest) = uri.strip_prefix(ORIGIN) else { return false };
    rest.is_empty() || rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#')
}

fn open_external(uri: &str) {
    if uri.is_empty() || app_origin(uri) { return; }
    let wide = wide(uri);
    unsafe { let _ = ShellExecuteW(None, w!("open"), PCWSTR(wide.as_ptr()), None, None, SW_SHOWNORMAL); }
}

fn theme_color() -> (u8, u8, u8) {
    match saved_theme().as_str() {
        "sepia" => (239, 230, 210),
        "gray" => (69, 69, 71),
        "dim" => (28, 33, 40),
        "dark" => (12, 12, 12),
        _ => (231, 229, 228),
    }
}

fn take_pwstr(read: impl FnOnce(&mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut value = PWSTR::null();
    if read(&mut value).is_err() || value.0.is_null() { return String::new(); }
    let text = unsafe { value.to_string() }.unwrap_or_default();
    unsafe { CoTaskMemFree(Some(value.0 as *const _)) };
    text
}

fn host_error(error: &webview2_com::Error) -> Error {
    match error {
        webview2_com::Error::WindowsError(error) => Error::from(error.code()),
        _ => Error::from(E_FAIL),
    }
}

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(std::iter::once(0)).collect() }

fn wide_path(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

// The page also closes a tab from the host shortcut.
#[allow(dead_code)]
fn _close_tab_command() {}
