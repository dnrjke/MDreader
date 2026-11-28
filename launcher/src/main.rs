#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use include_dir::{include_dir, Dir};
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

static DIST: Dir<'static> = include_dir!("$CARGO_MANIFEST_DIR/../dist");

const PORT: u16 = 4731;
const PAGE: &str = "http://localhost:4731/";

fn main() {
    let browser = match find_browser() {
        Some(path) => path,
        None => fail("Install Microsoft Edge or Chrome, then open MDreader again."),
    };
    let profile = profile_dir();
    if let Err(error) = fs::create_dir_all(&profile) {
        fail(&format!("Could not prepare the browser profile.\n{error}"));
    }

    let listeners = match bind_listeners() {
        Ok(listeners) => listeners,
        Err(BindError::Busy) => {
            if reader_is_running() {
                let _ = launch_browser(&browser, &profile);
                return;
            }
            fail("Port 4731 is already in use.");
        }
    };
    for listener in listeners {
        serve(listener);
    }
    let ready = Instant::now() + Duration::from_secs(5);
    while Instant::now() < ready && !reader_is_running() {
        thread::sleep(Duration::from_millis(50));
    }

    let child = match launch_browser(&browser, &profile) {
        Ok(child) => child,
        Err(error) => fail(&format!("Could not open the browser.\n{error}")),
    };
    wait_until_browser_closes(child.id(), &profile);
    std::process::exit(0);
}

fn fail(message: &str) -> ! {
    eprintln!("{message}");
    message_box(message);
    std::process::exit(1);
}

// CreateProcessW, not `cmd /c start`. cmd expands %NAME% and cannot represent
// every Unicode path in the system ANSI code page.
fn launch_browser(browser: &Path, profile: &Path) -> std::io::Result<Child> {
    let mut profile_arg = OsString::from("--user-data-dir=");
    profile_arg.push(profile);
    Command::new(browser)
        .arg(format!("--app={PAGE}"))
        .arg(profile_arg)
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-sync")
        .arg("--disable-translate")
        .arg("--disable-features=Translate")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

fn profile_dir() -> PathBuf {
    if let Some(custom) = std::env::var_os("MDREADER_PROFILE") {
        if !custom.is_empty() {
            return PathBuf::from(custom);
        }
    }
    local_app_data()
        .unwrap_or_else(std::env::temp_dir)
        .join("MDreader")
        .join("browser")
}

enum BindError {
    Busy,
}

fn bind_listeners() -> Result<Vec<TcpListener>, BindError> {
    let v4 = match TcpListener::bind(("127.0.0.1", PORT)) {
        Ok(listener) => listener,
        Err(_) => return Err(BindError::Busy),
    };
    match TcpListener::bind(("::1", PORT)) {
        Ok(v6) => Ok(vec![v4, v6]),
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            drop(v4);
            Err(BindError::Busy)
        }
        Err(_) => Ok(vec![v4]),
    }
}

fn serve(listener: TcpListener) {
    thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(stream) = conn else { continue };
            thread::spawn(move || {
                let _ = handle(stream);
            });
        }
    });
}

fn handle(mut stream: TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(8)))?;
    stream.set_write_timeout(Some(Duration::from_secs(8)))?;
    let mut buf = [0u8; 8192];
    let mut total = 0usize;
    let header_end = loop {
        if total == buf.len() {
            return write_status(&mut stream, 431, b"Request Header Fields Too Large");
        }
        let n = stream.read(&mut buf[total..])?;
        if n == 0 {
            return Ok(());
        }
        total += n;
        if let Some(pos) = buf[..total].windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };
    let header = &buf[..header_end];
    let Ok(header) = std::str::from_utf8(header) else {
        return write_status(&mut stream, 400, b"Bad Request");
    };
    let mut parts = header.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    if method != "GET" && method != "HEAD" {
        return write_status(&mut stream, 405, b"Method Not Allowed");
    }
    let path = target.split(['?', '#']).next().unwrap_or("/");
    let Some(rel) = sanitize(path) else {
        return write_status(&mut stream, 400, b"Bad Request");
    };
    let Some(body) = DIST.get_file(&rel).map(|file| file.contents()) else {
        return write_status(&mut stream, 404, b"Not Found");
    };
    let cache = if rel == "index.html" {
        "no-cache"
    } else {
        "public, max-age=86400"
    };
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: {cache}\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        mime(&rel),
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    if method != "HEAD" {
        stream.write_all(body)?;
    }
    Ok(())
}

fn write_status(stream: &mut TcpStream, status: u16, body: &[u8]) -> std::io::Result<()> {
    let reason = match status {
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    Ok(())
}

fn sanitize(raw: &str) -> Option<String> {
    let bytes = decode_percent(raw.as_bytes())?;
    let text = String::from_utf8(bytes).ok()?;
    if text.contains('\0') || text.contains('\\') {
        return None;
    }
    let relative = text.trim_start_matches('/');
    if relative.is_empty() {
        return Some("index.html".to_string());
    }
    if relative.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return None;
    }
    Some(relative.to_string())
}

fn decode_percent(input: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'%' {
            if i + 2 >= input.len() {
                return None;
            }
            let hi = from_hex(input[i + 1])?;
            let lo = from_hex(input[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(input[i]);
            i += 1;
        }
    }
    Some(out)
}

fn from_hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn reader_is_running() -> bool {
    page_has_title("127.0.0.1:4731") || page_has_title("[::1]:4731")
}

fn page_has_title(addr: &str) -> bool {
    let Ok(addr) = addr.parse() else { return false };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(700)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    if stream
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = Vec::new();
    let _ = stream.take(65_536).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).contains("<title>MDreader</title>")
}

fn wait_until_browser_closes(pid: u32, profile: &Path) {
    let marker = wide(profile);
    let started = Instant::now();
    let mut seen = false;
    loop {
        let alive = pid_alive(pid) || command_line_contains(&marker);
        if alive {
            seen = true;
        } else if seen {
            break;
        } else if started.elapsed() > Duration::from_secs(25) {
            message_box("The browser window did not stay open.");
            break;
        }
        thread::sleep(Duration::from_millis(400));
    }
}

fn find_browser() -> Option<PathBuf> {
    for name in ["msedge.exe", "chrome.exe"] {
        for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
                let sub = format!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{name}");
                if let Some(path) = registry_exe(hive, &sub, view) {
                    return Some(path);
                }
            }
        }
    }
    let mut bases = Vec::new();
    for key in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
        if let Some(value) = std::env::var_os(key) {
            bases.push(PathBuf::from(value));
        }
    }
    for rel in [
        r"Microsoft\Edge\Application\msedge.exe",
        r"Google\Chrome\Application\chrome.exe",
    ] {
        for base in &bases {
            let path = base.join(rel);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn local_app_data() -> Option<PathBuf> {
    known_folder(&FOLDERID_LOCAL_APP_DATA).or_else(|| std::env::var_os("LOCALAPPDATA").map(PathBuf::from))
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().collect()
}

fn wide_null(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn message_box(text: &str) {
    let body = wide_null(text);
    let title = wide_null("MDreader");
    unsafe {
        MessageBoxW(0, body.as_ptr(), title.as_ptr(), 0x00000010 | 0x00010000);
    }
}

const HKEY_CURRENT_USER: isize = 0x80000001u32 as i32 as isize;
const HKEY_LOCAL_MACHINE: isize = 0x80000002u32 as i32 as isize;
const KEY_READ: u32 = 0x20019;
const KEY_WOW64_64KEY: u32 = 0x0100;
const KEY_WOW64_32KEY: u32 = 0x0200;
const REG_SZ: u32 = 1;
const REG_EXPAND_SZ: u32 = 2;

const FOLDERID_LOCAL_APP_DATA: Guid = Guid {
    data1: 0xF1B3_2785,
    data2: 0x6FBA,
    data3: 0x4FCF,
    data4: [0x9D, 0x55, 0x7B, 0x8E, 0x7F, 0x15, 0x70, 0x91],
};

#[repr(C)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
struct ProcessEntry32W {
    size: u32,
    cnt_usage: u32,
    process_id: u32,
    default_heap_id: usize,
    module_id: u32,
    threads: u32,
    parent_process_id: u32,
    pri_class_base: i32,
    flags: u32,
    exe_file: [u16; 260],
}

#[repr(C)]
struct ProcessBasicInformation {
    reserved1: *mut std::ffi::c_void,
    peb_base_address: *mut std::ffi::c_void,
    reserved2: [*mut std::ffi::c_void; 2],
    unique_process_id: *mut std::ffi::c_void,
    reserved3: *mut std::ffi::c_void,
}

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    _pad: u32,
    buffer: *mut u16,
}

fn registry_exe(hive: isize, subkey: &str, view: u32) -> Option<PathBuf> {
    let name = wide_null(subkey);
    let mut key = 0isize;
    let opened = unsafe { RegOpenKeyExW(hive, name.as_ptr(), 0, KEY_READ | view, &mut key) };
    if opened != 0 {
        return None;
    }
    let mut kind = 0u32;
    let mut bytes = 0u32;
    let size_query = unsafe { RegQueryValueExW(key, std::ptr::null(), std::ptr::null_mut(), &mut kind, std::ptr::null_mut(), &mut bytes) };
    // 234 is ERROR_MORE_DATA, which this size query reports along with the length.
    if (size_query != 0 && size_query != 234) || (kind != REG_SZ && kind != REG_EXPAND_SZ) || bytes < 2 {
        unsafe { RegCloseKey(key) };
        return None;
    }
    let mut buf = vec![0u16; (bytes as usize / 2) + 1];
    let mut got = bytes;
    let read = unsafe {
        RegQueryValueExW(
            key,
            std::ptr::null(),
            std::ptr::null_mut(),
            &mut kind,
            buf.as_mut_ptr() as *mut u8,
            &mut got,
        )
    };
    unsafe { RegCloseKey(key) };
    if read != 0 {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let mut value = String::from_utf16_lossy(&buf[..len]).trim().trim_matches('"').to_string();
    if kind == REG_EXPAND_SZ {
        value = expand_env(&value);
    }
    let path = PathBuf::from(value);
    path.is_file().then_some(path)
}

fn expand_env(value: &str) -> String {
    let source = wide_null(value);
    let mut out = vec![0u16; 32_768];
    let n = unsafe { ExpandEnvironmentStringsW(source.as_ptr(), out.as_mut_ptr(), out.len() as u32) };
    if n == 0 || n as usize > out.len() {
        return value.to_string();
    }
    String::from_utf16_lossy(&out[..(n as usize - 1)])
}

fn known_folder(id: &Guid) -> Option<PathBuf> {
    let mut raw = std::ptr::null_mut();
    let hr = unsafe { SHGetKnownFolderPath(id, 0, 0, &mut raw) };
    if hr != 0 || raw.is_null() {
        return None;
    }
    let mut len = 0usize;
    unsafe {
        while *raw.add(len) != 0 {
            len += 1;
        }
    }
    let path = unsafe { PathBuf::from(std::ffi::OsString::from_wide(std::slice::from_raw_parts(raw, len))) };
    unsafe { CoTaskMemFree(raw as *mut std::ffi::c_void) };
    Some(path)
}

fn pid_alive(pid: u32) -> bool {
    unsafe {
        let handle = OpenProcess(0x1000, 0, pid);
        if handle == 0 {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == 259
    }
}

fn command_line_contains(marker: &[u16]) -> bool {
    if marker.is_empty() {
        return false;
    }
    unsafe {
        let snap = CreateToolhelp32Snapshot(0x00000002, 0);
        if snap == 0 || snap == -1 {
            return false;
        }
        let mut entry: ProcessEntry32W = std::mem::zeroed();
        entry.size = std::mem::size_of::<ProcessEntry32W>() as u32;
        if Process32FirstW(snap, &mut entry) == 0 {
            CloseHandle(snap);
            return false;
        }
        let mut found = false;
        loop {
            if is_browser_exe(&entry.exe_file) {
                if let Some(line) = command_line(entry.process_id) {
                    if contains_ascii_ignore_case(&line, marker) {
                        found = true;
                        break;
                    }
                }
            }
            if Process32NextW(snap, &mut entry) == 0 {
                break;
            }
        }
        CloseHandle(snap);
        found
    }
}

fn is_browser_exe(name: &[u16]) -> bool {
    let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
    let text = String::from_utf16_lossy(&name[..len]).to_ascii_lowercase();
    text == "msedge.exe" || text == "chrome.exe"
}

fn command_line(pid: u32) -> Option<Vec<u16>> {
    unsafe {
        let handle = OpenProcess(0x0400 | 0x0010, 0, pid);
        if handle == 0 {
            return None;
        }
        let mut info: ProcessBasicInformation = std::mem::zeroed();
        let mut returned = 0u32;
        let status = NtQueryInformationProcess(
            handle,
            0,
            &mut info as *mut ProcessBasicInformation as *mut std::ffi::c_void,
            std::mem::size_of::<ProcessBasicInformation>() as u32,
            &mut returned,
        );
        if status != 0 || info.peb_base_address.is_null() {
            CloseHandle(handle);
            return None;
        }
        let params_addr = info.peb_base_address as usize + 0x20;
        let mut params = 0usize;
        if read_remote(handle, params_addr, &mut params as *mut usize as *mut u8, 8).is_err() || params == 0 {
            CloseHandle(handle);
            return None;
        }
        let mut unicode: UnicodeString = std::mem::zeroed();
        if read_remote(
            handle,
            params + 0x70,
            &mut unicode as *mut UnicodeString as *mut u8,
            std::mem::size_of::<UnicodeString>(),
        )
        .is_err()
        || unicode.buffer.is_null()
        || unicode.length == 0
        {
            CloseHandle(handle);
            return None;
        }
        let bytes = unicode.length as usize;
        let mut buf = vec![0u8; bytes];
        let read = read_remote(handle, unicode.buffer as usize, buf.as_mut_ptr(), bytes);
        CloseHandle(handle);
        read.ok()?;
        Some(buf.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect())
    }
}

unsafe fn read_remote(handle: isize, addr: usize, buf: *mut u8, size: usize) -> Result<(), ()> {
    let mut got = 0usize;
    let ok = ReadProcessMemory(handle, addr as *const u8, buf, size, &mut got);
    if ok == 0 || got != size { Err(()) } else { Ok(()) }
}

fn ascii_lower(unit: u16) -> u16 {
    if (b'A' as u16..=b'Z' as u16).contains(&unit) { unit + 32 } else { unit }
}

fn contains_ascii_ignore_case(hay: &[u16], needle: &[u16]) -> bool {
    hay.windows(needle.len()).any(|window| {
        window.iter().zip(needle).all(|(a, b)| ascii_lower(*a) == ascii_lower(*b))
    })
}

#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, kind: u32) -> i32;
}

#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(key: isize, sub: *const u16, options: u32, sam: u32, out: *mut isize) -> i32;
    fn RegQueryValueExW(
        key: isize,
        name: *const u16,
        reserved: *mut u32,
        kind: *mut u32,
        data: *mut u8,
        len: *mut u32,
    ) -> i32;
    fn RegCloseKey(key: isize) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn ExpandEnvironmentStringsW(src: *const u16, dst: *mut u16, size: u32) -> u32;
    fn CloseHandle(handle: isize) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn GetExitCodeProcess(process: isize, code: *mut u32) -> i32;
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> isize;
    fn Process32FirstW(snap: isize, entry: *mut ProcessEntry32W) -> i32;
    fn Process32NextW(snap: isize, entry: *mut ProcessEntry32W) -> i32;
    fn ReadProcessMemory(process: isize, base: *const u8, buf: *mut u8, size: usize, read: *mut usize) -> i32;
}

#[link(name = "shell32")]
extern "system" {
    fn SHGetKnownFolderPath(id: *const Guid, flags: u32, token: isize, path: *mut *mut u16) -> i32;
}

#[link(name = "ole32")]
extern "system" {
    fn CoTaskMemFree(ptr: *mut std::ffi::c_void);
}

#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(
        process: isize,
        class: u32,
        info: *mut std::ffi::c_void,
        len: u32,
        returned: *mut u32,
    ) -> i32;
}

#[cfg(test)]
mod tests {
    use super::sanitize;

    #[test]
    fn maps_root_to_index_and_rejects_escapes() {
        assert_eq!(sanitize("/").as_deref(), Some("index.html"));
        assert_eq!(sanitize("/assets/app.js").as_deref(), Some("assets/app.js"));
        assert!(sanitize("/../secret").is_none());
        assert!(sanitize("/%2e%2e/secret").is_none());
        assert!(sanitize("/%00.js").is_none());
        assert!(sanitize("/assets\\app.js").is_none());
        assert!(sanitize("/%5Cwindows").is_none());
    }
}
