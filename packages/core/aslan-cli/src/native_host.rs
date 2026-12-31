use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::platform::{aslan_home, ensure_private_dir};
#[cfg(windows)]
use crate::platform::write_private_file;

pub const NATIVE_HOST_NAME: &str = "dev.aslan.bridge";

/// Chrome Native Messaging stdio host (`aslan native-host`).
/// Reads 4-byte little-endian length-prefixed JSON messages from stdin and writes
/// length-prefixed JSON responses to stdout.
pub fn run_native_host(home: &Path) -> Result<()> {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();

    loop {
        let mut len_buf = [0u8; 4];
        match stdin.read_exact(&mut len_buf) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e.into()),
        }
        let msg_len = u32::from_le_bytes(len_buf) as usize;
        if msg_len == 0 || msg_len > 1024 * 1024 {
            write_native_msg(&mut stdout, &json!({ "ok": false, "error": "invalid_message_length" }))?;
            break;
        }
        let mut payload = vec![0u8; msg_len];
        stdin.read_exact(&mut payload)?;
        let req: Value = serde_json::from_slice(&payload).unwrap_or(json!({}));
        let msg_type = req.get("type").and_then(|v| v.as_str()).unwrap_or("");

        let resp = match msg_type {
            "ping" => json!({
                "ok": true,
                "version": env!("CARGO_PKG_VERSION"),
                "host": NATIVE_HOST_NAME
            }),
            "bootstrap" => build_bootstrap_response(home),
            _ => json!({ "ok": false, "error": format!("unknown_type:{msg_type}") }),
        };
        write_native_msg(&mut stdout, &resp)?;
    }

    Ok(())
}

fn build_bootstrap_response(home: &Path) -> Value {
    let token = crate::store::StateStore::open(home).ok()
        .and_then(|store| store.native_credential().ok().flatten());
    let Some(token) = token else {
        return json!({
            "ok": false,
            "error": "aslan_web_not_initialized",
            "hint": "Start `aslan --web` first."
        });
    };

    let base_url = std::fs::read_to_string(home.join("runtime.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("webUrl").and_then(|u| u.as_str()).map(String::from))
        .filter(|u| u.starts_with("http://127.0.0.1:") || u.starts_with("http://localhost:"))
        .unwrap_or_else(|| "http://127.0.0.1:4311".to_string());

    json!({
        "ok": true,
        "baseUrl": base_url,
        "token": token,
        "version": env!("CARGO_PKG_VERSION")
    })
}

fn write_native_msg<W: Write>(writer: &mut W, value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    let len = bytes.len() as u32;
    writer.write_all(&len.to_le_bytes())?;
    writer.write_all(&bytes)?;
    writer.flush()?;
    Ok(())
}

fn normalize_allowed_origins(ext_ids: &[String]) -> Vec<String> {
    ext_ids
        .iter()
        .map(|raw| {
            let trimmed = raw.trim().trim_end_matches('/');
            if trimmed.starts_with("chrome-extension://") {
                format!("{trimmed}/")
            } else {
                format!("chrome-extension://{trimmed}/")
            }
        })
        .collect()
}

#[cfg(any(windows, test))]
fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

#[cfg(any(windows, test))]
fn format_windows_wrapper(exe: &Path) -> Result<String> {
    let clean = strip_windows_verbatim_prefix(&exe.display().to_string());
    if clean.contains('"') || clean.contains('\r') || clean.contains('\n') {
        anyhow::bail!("executable path contains characters unsupported by Windows batch wrapper");
    }
    let escaped = clean.replace('%', "%%");
    Ok(format!("@echo off\r\n\"{escaped}\" native-host %*\r\n"))
}

#[cfg(any(windows, test))]
fn windows_native_host_registry_keys(local_app_data: Option<&Path>) -> Vec<String> {
    let mut keys = vec![format!(
        r"HKCU\Software\Google\Chrome\NativeMessagingHosts\{NATIVE_HOST_NAME}"
    )];
    if let Some(base) = local_app_data {
        for (profile_rel, reg_prefix) in [
            ("Chromium/User Data", r"HKCU\Software\Chromium\NativeMessagingHosts"),
            (
                "BraveSoftware/Brave-Browser/User Data",
                r"HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
            ),
            (
                "Microsoft/Edge/User Data",
                r"HKCU\Software\Microsoft\Edge\NativeMessagingHosts",
            ),
        ] {
            if base.join(profile_rel).exists() {
                keys.push(format!(r"{reg_prefix}\{NATIVE_HOST_NAME}"));
            }
        }
    }
    keys
}

#[cfg(windows)]
fn windows_all_known_registry_keys() -> Vec<String> {
    [
        r"HKCU\Software\Google\Chrome\NativeMessagingHosts",
        r"HKCU\Software\Chromium\NativeMessagingHosts",
        r"HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
        r"HKCU\Software\Microsoft\Edge\NativeMessagingHosts",
    ]
    .into_iter()
    .map(|prefix| format!(r"{prefix}\{NATIVE_HOST_NAME}"))
    .collect()
}

#[cfg(not(windows))]
fn detect_running_chrome_user_data_dirs() -> Vec<PathBuf> {
    let mut found = Vec::new();
    let Ok(out) = std::process::Command::new("ps")
        .args(["-ax", "-o", "command="])
        .output()
    else {
        return found;
    };
    if !out.status.success() {
        return found;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        // Only match Chrome / Chromium-family browsers, never unrelated Electron apps.
        let is_browser = line.contains("Google Chrome")
            || line.contains("Chromium")
            || line.contains("Brave Browser")
            || line.contains("Microsoft Edge")
            || line.contains("/Arc.app/");
        if !is_browser {
            continue;
        }
        let Some(idx) = line.find("--user-data-dir=") else {
            continue;
        };
        let rest = &line[idx + "--user-data-dir=".len()..];
        // Stop before the next `--flag` argument if any (paths may contain spaces).
        let end = rest.find(" --").unwrap_or(rest.len());
        let raw_dir = rest[..end].trim().trim_matches('"').trim_matches('\'');
        if raw_dir.is_empty() {
            continue;
        }
        let dir = PathBuf::from(raw_dir);
        if dir.is_dir() {
            let nm = dir.join("NativeMessagingHosts");
            if !found.contains(&nm) {
                found.push(nm);
            }
        }
    }
    found
}

#[cfg(not(windows))]
fn browser_native_host_dirs() -> Vec<PathBuf> {
    let Ok(home) = std::env::var("HOME") else {
        return Vec::new();
    };
    let h = PathBuf::from(home);
    let mut dirs = if cfg!(target_os = "macos") {
        let mut d = vec![
            h.join("Library/Application Support/Google/Chrome/NativeMessagingHosts"),
        ];
        // Also install into Chromium / Chrome Beta / Brave / Arc if their browser profile dir exists.
        for candidate in [
            "Library/Application Support/Google/Chrome Beta/NativeMessagingHosts",
            "Library/Application Support/Chromium/NativeMessagingHosts",
            "Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts",
            "Library/Application Support/Arc/User Data/NativeMessagingHosts",
        ] {
            let full = h.join(candidate);
            if full.parent().is_some_and(|p| p.exists()) {
                d.push(full);
            }
        }
        d
    } else {
        let mut d = vec![h.join(".config/google-chrome/NativeMessagingHosts")];
        for candidate in [
            ".config/chromium/NativeMessagingHosts",
            ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts",
        ] {
            let full = h.join(candidate);
            if full.parent().is_some_and(|p| p.exists()) {
                d.push(full);
            }
        }
        d
    };
    // Also detect any running Chrome/Chromium launched with a custom `--user-data-dir=...`.
    for custom in detect_running_chrome_user_data_dirs() {
        if !dirs.contains(&custom) {
            dirs.push(custom);
        }
    }
    dirs
}

/// Installs the Chrome Native Messaging host wrapper and manifest(s) dynamically
/// using the current user's `aslan` binary path and the provided Chrome extension ID(s).
#[cfg(not(windows))]
pub fn install_native_host(exe: &Path, ext_ids: &[String]) -> Result<Vec<PathBuf>> {
    if ext_ids.is_empty() {
        anyhow::bail!(
            "Provide at least one Chrome extension ID via --ext-id <id> (shown on chrome://extensions)."
        );
    }
    let home = aslan_home()?;
    ensure_private_dir(&home)?;

    // Chrome Native Messaging manifests do not allow CLI arguments in `path`,
    // so create a tiny 0700 wrapper script that execs `<aslan> native-host`.
    let wrapper_path = home.join("native-host.sh");
    let exe_escaped = exe.display().to_string().replace('\'', "'\\''");
    let wrapper = format!("#!/bin/sh\nexec '{exe_escaped}' native-host\n");
    std::fs::write(&wrapper_path, wrapper)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&wrapper_path, std::fs::Permissions::from_mode(0o700))?;
    }

    let allowed_origins = normalize_allowed_origins(ext_ids);
    let manifest = json!({
        "name": NATIVE_HOST_NAME,
        "description": "Aslan local daemon bridge for Chrome",
        "path": wrapper_path.display().to_string(),
        "type": "stdio",
        "allowed_origins": allowed_origins
    });
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;

    let mut written = Vec::new();
    for dir in browser_native_host_dirs() {
        std::fs::create_dir_all(&dir)
            .with_context(|| format!("failed to create {}", dir.display()))?;
        let dest = dir.join(format!("{NATIVE_HOST_NAME}.json"));
        std::fs::write(&dest, &manifest_bytes)
            .with_context(|| format!("failed to write {}", dest.display()))?;
        written.push(dest);
    }
    Ok(written)
}

#[cfg(windows)]
pub fn install_native_host(exe: &Path, ext_ids: &[String]) -> Result<Vec<PathBuf>> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    if ext_ids.is_empty() {
        anyhow::bail!(
            "Provide at least one Chrome extension ID via --ext-id <id> (shown on chrome://extensions)."
        );
    }
    let home = aslan_home()?;
    ensure_private_dir(&home)?;

    let wrapper_path = home.join("native-host.cmd");
    let wrapper = format_windows_wrapper(exe)?;
    write_private_file(&wrapper_path, wrapper.as_bytes())?;

    let allowed_origins = normalize_allowed_origins(ext_ids);
    let wrapper_str = strip_windows_verbatim_prefix(&wrapper_path.display().to_string());
    let manifest = json!({
        "name": NATIVE_HOST_NAME,
        "description": "Aslan local daemon bridge for Chrome",
        "path": wrapper_str,
        "type": "stdio",
        "allowed_origins": allowed_origins
    });
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
    let manifest_path = home.join(format!("{NATIVE_HOST_NAME}.json"));
    write_private_file(&manifest_path, &manifest_bytes)?;

    let manifest_str = strip_windows_verbatim_prefix(&manifest_path.display().to_string());
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    for reg_key in windows_native_host_registry_keys(local_app_data.as_deref()) {
        let out = std::process::Command::new("reg")
            .args([
                "add",
                &reg_key,
                "/ve",
                "/t",
                "REG_SZ",
                "/d",
                &manifest_str,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .with_context(|| format!("failed to run `reg add` for {reg_key}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            anyhow::bail!("failed to register native host in {reg_key}: {}", stderr.trim());
        }
    }

    Ok(vec![manifest_path])
}

#[cfg(not(windows))]
pub fn uninstall_native_host() -> Result<usize> {
    let mut removed = 0;
    for dir in browser_native_host_dirs() {
        let dest = dir.join(format!("{NATIVE_HOST_NAME}.json"));
        if dest.exists() {
            std::fs::remove_file(&dest)?;
            removed += 1;
        }
    }
    if let Ok(home) = aslan_home() {
        let wrapper = home.join("native-host.sh");
        let _ = std::fs::remove_file(wrapper);
    }
    Ok(removed)
}

#[cfg(windows)]
pub fn uninstall_native_host() -> Result<usize> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let mut removed = 0;
    for reg_key in windows_all_known_registry_keys() {
        let exists = std::process::Command::new("reg")
            .args(["query", &reg_key, "/ve"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if exists {
            let del = std::process::Command::new("reg")
                .args(["delete", &reg_key, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .with_context(|| format!("failed to run `reg delete` for {reg_key}"))?;
            if del.status.success() {
                removed += 1;
            }
        }
    }
    if let Ok(home) = aslan_home() {
        let manifest = home.join(format!("{NATIVE_HOST_NAME}.json"));
        if manifest.exists() {
            std::fs::remove_file(&manifest)?;
            if removed == 0 {
                removed = 1;
            }
        }
        let wrapper = home.join("native-host.cmd");
        let _ = std::fs::remove_file(wrapper);
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::{create_private_temp_dir, write_private_file};

    #[test]
    fn write_native_msg_produces_valid_le32_framed_json() {
        let mut buf = Vec::new();
        let val = json!({ "ok": true, "host": NATIVE_HOST_NAME });
        write_native_msg(&mut buf, &val).unwrap();
        assert!(buf.len() > 4);
        let len = u32::from_le_bytes(buf[..4].try_into().unwrap()) as usize;
        assert_eq!(len, buf.len() - 4);
        let decoded: Value = serde_json::from_slice(&buf[4..]).unwrap();
        assert_eq!(decoded, val);
    }

    #[test]
    fn bootstrap_response_requires_token_and_uses_loopback_runtime_url() {
        let dir = create_private_temp_dir("aslan-nh-test").unwrap();

        // An owner token alone never authorizes the native host.
        write_private_file(&dir.join("control-token"), b"0123456789abcdef0123456789abcdef\n").unwrap();
        let missing = build_bootstrap_response(&dir);
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["error"], "aslan_web_not_initialized");

        let store = crate::store::StateStore::open(&dir).unwrap();
        store.install_native_credential().unwrap();
        write_private_file(
            &dir.join("runtime.json"),
            br#"{"webUrl":"http://127.0.0.1:4399"}"#,
        )
        .unwrap();
        let ok = build_bootstrap_response(&dir);
        assert_eq!(ok["ok"], true);
        assert_eq!(store.chrome_id(ok["token"].as_str().unwrap()).unwrap().as_deref(), Some("native"));
        assert_eq!(ok["baseUrl"], "http://127.0.0.1:4399");

        // Non-loopback webUrl in runtime.json falls back safely to loopback default
        write_private_file(
            &dir.join("runtime.json"),
            br#"{"webUrl":"https://evil.example.com"}"#,
        )
        .unwrap();
        let safe = build_bootstrap_response(&dir);
        assert_eq!(safe["baseUrl"], "http://127.0.0.1:4311");

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_wrapper_and_registry_keys_format_safely() {
        let cmd = format_windows_wrapper(Path::new(r"\\?\C:\Users\100% Dev\aslan.exe")).unwrap();
        assert_eq!(
            cmd,
            "@echo off\r\n\"C:\\Users\\100%% Dev\\aslan.exe\" native-host %*\r\n"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\aslan.exe"),
            r"\\server\share\aslan.exe"
        );
        assert!(format_windows_wrapper(Path::new("C:\\bad\"quote\\aslan.exe")).is_err());

        assert_eq!(
            normalize_allowed_origins(&[
                "abcd1234".into(),
                "chrome-extension://efgh5678/".into(),
            ]),
            vec![
                "chrome-extension://abcd1234/",
                "chrome-extension://efgh5678/",
            ]
        );

        let dir = create_private_temp_dir("aslan-win-reg-test").unwrap();
        std::fs::create_dir_all(dir.join("Microsoft/Edge/User Data")).unwrap();
        let keys = windows_native_host_registry_keys(Some(&dir));
        assert!(keys.contains(&format!(
            r"HKCU\Software\Google\Chrome\NativeMessagingHosts\{NATIVE_HOST_NAME}"
        )));
        assert!(keys.contains(&format!(
            r"HKCU\Software\Microsoft\Edge\NativeMessagingHosts\{NATIVE_HOST_NAME}"
        )));
        assert!(!keys.iter().any(|k| k.contains("BraveSoftware")));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
