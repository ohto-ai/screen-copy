//! ScreenCopy Remote Agent
//!
//! 被控端桌面外壳：加载 remote.ohtoai.top 的协助页面，并暴露一个受控的键鼠注入桥。
//!
//! 安全模型：
//! - 页面只能通过 Tauri IPC 调用本文件的命令；Tauri capability 只对
//!   https://remote.ohtoai.top（以及本地开发地址）开放 IPC。
//! - 真正的授权开关在原生侧：网页点「允许控制」后，本进程弹出系统级确认框，
//!   用户确认后才开启 30 分钟注入窗口。网页即使被 XSS 篡改，也无法伪造这个确认框。
//! - 断开控制（页面点断开 / 对方释放 / 按下 Esc）会立即关闭注入窗口；
//!   即使网页忘记通知，30 分钟窗口到期后也会自动失效。
//!
//! 当前实现只覆盖 Windows（SendInput 系列 API）。macOS 需要辅助功能权限与
//! CGEvent，Linux/Wayland 基本不可行，后续按需补充。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputEvent {
    pub kind: String,
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default)]
    pub button: i32,
    #[serde(default)]
    pub down: bool,
    #[serde(default)]
    pub dx: f64,
    #[serde(default)]
    pub dy: f64,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub key_code: i32,
    #[serde(default)]
    pub ctrl: bool,
    #[serde(default)]
    pub alt: bool,
    #[serde(default)]
    pub shift: bool,
    #[serde(default)]
    pub meta: bool,
}

#[cfg(windows)]
mod native {
    use super::{DisplayInfo, InputEvent};
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Gdi::{
        GetDC, GetDeviceCaps, ReleaseDC, DESKTOPHORZRES, DESKTOPVERTRES,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        keybd_event, mouse_event, KEYEVENTF_KEYUP, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEEVENTF_WHEEL, VK_CONTROL, VK_LWIN, VK_MENU, VK_SHIFT,
    };
    // WinUser.h 的 WHEEL_DELTA；不同 windows-sys 版本放置位置不一致，直接定义更稳
    const WHEEL_DELTA: i32 = 120;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, SetCursorPos, IDYES, MB_ICONWARNING, MB_TOPMOST, MB_YESNO,
    };

    /// 注入窗口到期时间（Unix ms）。0 = 未授权。
    static CONTROL_EXPIRES_AT: AtomicU64 = AtomicU64::new(0);
    const CONTROL_TTL_MS: u64 = 30 * 60 * 1000;

    /// 当前被远端按住且尚未释放的鼠标键（位 0/1/2 = 左/中/右）。
    /// 授权撤销或到期时补发 UP 事件，避免被控端卡在拖选/拖拽状态。
    static HELD_BUTTONS: AtomicU32 = AtomicU32::new(0);
    const BTN_LEFT: u32 = 1;
    const BTN_MIDDLE: u32 = 2;
    const BTN_RIGHT: u32 = 4;

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn control_active() -> bool {
        let expires = CONTROL_EXPIRES_AT.load(Ordering::SeqCst);
        expires != 0 && now_ms() < expires
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn request_permission() -> bool {
        let text = wide(
            "允许对方远程控制这台电脑的键盘和鼠标吗？\n\n\
             只在你信任对方时选择「是」。本次授权 30 分钟内有效，按 Esc 可随时断开。",
        );
        let caption = wide("ScreenCopy 远程协助");
        let answer = unsafe {
            MessageBoxW(
                std::ptr::null_mut::<std::ffi::c_void>() as HWND,
                text.as_ptr(),
                caption.as_ptr(),
                MB_YESNO | MB_ICONWARNING | MB_TOPMOST,
            )
        };
        if answer == IDYES {
            CONTROL_EXPIRES_AT.store(now_ms() + CONTROL_TTL_MS, Ordering::SeqCst);
            true
        } else {
            CONTROL_EXPIRES_AT.store(0, Ordering::SeqCst);
            false
        }
    }

    pub fn revoke() {
        release_held_buttons();
        CONTROL_EXPIRES_AT.store(0, Ordering::SeqCst);
    }

    fn release_held_buttons() {
        let held = HELD_BUTTONS.swap(0, Ordering::SeqCst);
        if held & BTN_LEFT != 0 {
            unsafe { mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0) };
        }
        if held & BTN_MIDDLE != 0 {
            unsafe { mouse_event(MOUSEEVENTF_MIDDLEUP, 0, 0, 0, 0) };
        }
        if held & BTN_RIGHT != 0 {
            unsafe { mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, 0) };
        }
    }

    fn screen_size() -> (i32, i32) {
        unsafe {
            let hwnd = std::ptr::null_mut::<std::ffi::c_void>() as HWND;
            let dc = GetDC(hwnd);
            if dc.is_null() {
                return (0, 0);
            }
            let w = GetDeviceCaps(dc, DESKTOPHORZRES as i32);
            let h = GetDeviceCaps(dc, DESKTOPVERTRES as i32);
            ReleaseDC(hwnd, dc);
            (w.max(1), h.max(1))
        }
    }

    pub fn display_info() -> DisplayInfo {
        let (width, height) = screen_size();
        DisplayInfo {
            width: width as u32,
            height: height as u32,
            scale: 1.0,
        }
    }

    fn point_from_normalized(x: f64, y: f64) -> (i32, i32) {
        let (w, h) = screen_size();
        let nx = x.clamp(0.0, 1.0);
        let ny = y.clamp(0.0, 1.0);
        (
            (nx * w as f64).round() as i32,
            (ny * h as f64).round() as i32,
        )
    }

    fn mouse_button(button: i32, down: bool) {
        let (flag, bit) = match (button, down) {
            (0, true) => (MOUSEEVENTF_LEFTDOWN, BTN_LEFT),
            (0, false) => (MOUSEEVENTF_LEFTUP, BTN_LEFT),
            (1, true) => (MOUSEEVENTF_MIDDLEDOWN, BTN_MIDDLE),
            (1, false) => (MOUSEEVENTF_MIDDLEUP, BTN_MIDDLE),
            (2, true) => (MOUSEEVENTF_RIGHTDOWN, BTN_RIGHT),
            (2, false) => (MOUSEEVENTF_RIGHTUP, BTN_RIGHT),
            _ => return,
        };
        unsafe { mouse_event(flag, 0, 0, 0, 0) };
        if down {
            HELD_BUTTONS.fetch_or(bit, Ordering::SeqCst);
        } else {
            HELD_BUTTONS.fetch_and(!bit, Ordering::SeqCst);
        }
    }

    fn modifier_vks(ctrl: bool, alt: bool, shift: bool, meta: bool) -> Vec<u8> {
        // windows-sys 的 VK_* 是 VIRTUAL_KEY(u16)，keybd_event 收 u8，显式收窄
        let mut vks = Vec::new();
        if ctrl {
            vks.push(VK_CONTROL as u8);
        }
        if alt {
            vks.push(VK_MENU as u8);
        }
        if shift {
            vks.push(VK_SHIFT as u8);
        }
        if meta {
            vks.push(VK_LWIN as u8);
        }
        vks
    }

    fn virtual_key(ev: &InputEvent) -> u8 {
        if (0..=255).contains(&ev.key_code) && ev.key_code != 0 {
            return ev.key_code as u8;
        }
        // keyCode 缺失时用字符兜底（仅 ASCII 可映射）
        let mut chars = ev.key.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            let upper = c.to_ascii_uppercase();
            if upper.is_ascii_alphanumeric() {
                return upper as u8;
            }
        }
        0
    }

    pub fn inject(ev: InputEvent) -> Result<(), String> {
        if !control_active() {
            // 授权已撤销/到期：补发可能卡住的鼠标 UP 再拒绝
            release_held_buttons();
            return Err("control-not-granted".into());
        }
        match ev.kind.as_str() {
            "mouse_move" => {
                let (x, y) = point_from_normalized(ev.x, ev.y);
                if unsafe { SetCursorPos(x, y) } == 0 {
                    return Err(format!("SetCursorPos({x}, {y}) failed"));
                }
            }
            "mouse_button" => {
                let (x, y) = point_from_normalized(ev.x, ev.y);
                if unsafe { SetCursorPos(x, y) } == 0 {
                    return Err(format!("SetCursorPos({x}, {y}) failed"));
                }
                mouse_button(ev.button, ev.down);
            }
            "wheel" => {
                let clicks = (-ev.dy / 100.0).round().clamp(-10.0, 10.0) as i32;
                if clicks != 0 {
                    unsafe {
                        mouse_event(MOUSEEVENTF_WHEEL, 0, 0, clicks * WHEEL_DELTA, 0);
                    }
                }
            }
            "key" => {
                let vk = virtual_key(&ev);
                if vk == 0 {
                    return Ok(());
                }
                let mods = modifier_vks(ev.ctrl, ev.alt, ev.shift, ev.meta);
                unsafe {
                    if ev.down {
                        for m in &mods {
                            keybd_event(*m, 0, 0, 0);
                        }
                        keybd_event(vk, 0, 0, 0);
                    } else {
                        keybd_event(vk, 0, KEYEVENTF_KEYUP, 0);
                        for m in mods.iter().rev() {
                            keybd_event(*m, 0, KEYEVENTF_KEYUP, 0);
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod native {
    use super::{DisplayInfo, InputEvent};

    pub fn request_permission() -> bool {
        false
    }
    pub fn revoke() {}
    pub fn display_info() -> DisplayInfo {
        DisplayInfo {
            width: 0,
            height: 0,
            scale: 1.0,
        }
    }
    pub fn inject(_ev: InputEvent) -> Result<(), String> {
        Err("unsupported-platform".into())
    }
}

#[tauri::command]
fn request_control_permission() -> bool {
    native::request_permission()
}

#[tauri::command]
fn revoke_control() {
    native::revoke();
}

#[tauri::command]
fn display_info() -> DisplayInfo {
    native::display_info()
}

#[tauri::command]
fn inject_input(event: InputEvent) -> Result<(), String> {
    native::inject(event)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri::webview::{PermissionKind, PermissionResponse};

    tauri::Builder::default()
        // 只对我们自己的 remote origin（和本地开发地址）放行媒体权限；
        // 其它页面导航进来时维持 WebView2 默认行为，不自动授权。
        .on_permission_request(|webview, kind| {
            let host = webview
                .url()
                .ok()
                .and_then(|u| u.host_str().map(|s| s.to_string()))
                .unwrap_or_default();
            let trusted = host == "remote.ohtoai.top" || host == "localhost" || host == "127.0.0.1";
            match kind {
                PermissionKind::Microphone
                | PermissionKind::Camera
                | PermissionKind::DisplayCapture
                    if trusted =>
                {
                    PermissionResponse::Allow
                }
                _ => PermissionResponse::Default,
            }
        })
        .invoke_handler(tauri::generate_handler![
            request_control_permission,
            revoke_control,
            display_info,
            inject_input
        ])
        .run(tauri::generate_context!())
        .expect("error while running ScreenCopy Remote Agent");
}
