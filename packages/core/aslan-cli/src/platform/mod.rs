//! OS-level primitives for Aslan: private directories (`0700`), private files (`0600`),
//! single-daemon `flock`, process-group teardown (`-pgid`), and native user services.

use anyhow::{Context, Result};
use std::fs::{self, File, OpenOptions};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};

/// Resolves `$ASLAN_HOME`, defaulting to `~/.aslan` on Unix.
pub fn aslan_home() -> Result<PathBuf> {
    if let Ok(v) = std::env::var("ASLAN_HOME") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    let home = std::env::var("HOME").context("HOME environment variable is not set")?;
    Ok(PathBuf::from(home).join(".aslan"))
}

pub fn ensure_private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// Creates a fresh `0700` ephemeral directory under `std::env::temp_dir()`.
pub fn create_private_temp_dir(prefix: &str) -> Result<PathBuf> {
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..12];
    let dir = std::env::temp_dir().join(format!("{prefix}-{short_id}"));
    ensure_private_dir(&dir)?;
    Ok(dir)
}

pub fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    fs::write(&tmp, bytes)?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn default_bridge_name() -> String {
    if let Ok(host) = std::env::var("HOSTNAME") {
        if !host.trim().is_empty() {
            return host.trim().to_string();
        }
    }
    let mut buf = [0u8; 256];
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if rc == 0 {
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        if let Ok(s) = std::str::from_utf8(&buf[..len]) {
            let trimmed = s.trim().trim_end_matches(".local");
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "Aslan Bridge".to_string()
}

pub fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "unix"
    }
}

/// Exclusive single-daemon lock held on `$ASLAN_HOME/daemon.lock` via `flock`.
pub struct DaemonLock {
    _file: File,
}

impl DaemonLock {
    pub fn try_acquire(home: &Path) -> Result<Option<Self>> {
        ensure_private_dir(home)?;
        let lock_path = home.join("daemon.lock");
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .with_context(|| format!("failed to open {}", lock_path.display()))?;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EWOULDBLOCK)
                || err.raw_os_error() == Some(libc::EAGAIN)
            {
                return Ok(None);
            }
            return Err(err).context("flock failed on daemon.lock");
        }
        Ok(Some(Self { _file: file }))
    }
}

/// Kills an entire child process group (`-pgid`) to prevent orphaned CLIs after revoke/cancel.
pub fn kill_process_group(pid: u32) {
    let pgid = pid as libc::pid_t;
    if pgid <= 1 {
        return;
    }
    unsafe {
        libc::kill(-pgid, libc::SIGTERM);
    }
    std::thread::sleep(std::time::Duration::from_millis(120));
    unsafe {
        libc::kill(-pgid, libc::SIGKILL);
    }
}

/// Escapes XML special characters for safe interpolation inside macOS LaunchAgent plists.
pub fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

/// Safely quotes a path or value for systemd unit directives (`ExecStart`, `Environment`).
pub fn systemd_quote(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '%' => out.push_str("%%"),
            '\n' | '\r' => {}
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

pub fn install_user_service(bin_path: &Path, home: &Path) -> Result<PathBuf> {
    if cfg!(target_os = "macos") {
        let user_home = std::env::var("HOME").context("HOME not set")?;
        let agents_dir = PathBuf::from(&user_home).join("Library/LaunchAgents");
        fs::create_dir_all(&agents_dir)?;
        let plist = agents_dir.join("dev.aslan.daemon.plist");
        let log_out = home.join("daemon.stdout.log");
        let log_err = home.join("daemon.stderr.log");
        let bin_xml = xml_escape(&bin_path.display().to_string());
        let home_xml = xml_escape(&home.display().to_string());
        let log_out_xml = xml_escape(&log_out.display().to_string());
        let log_err_xml = xml_escape(&log_err.display().to_string());
        let content = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.aslan.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>{bin_xml}</string>
    <string>up</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ASLAN_HOME</key><string>{home_xml}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>{log_out_xml}</string>
  <key>StandardErrorPath</key><string>{log_err_xml}</string>
</dict>
</plist>
"#
        );
        fs::write(&plist, content)?;
        Ok(plist)
    } else {
        let user_home = std::env::var("HOME").context("HOME not set")?;
        let unit_dir = PathBuf::from(&user_home).join(".config/systemd/user");
        fs::create_dir_all(&unit_dir)?;
        let unit = unit_dir.join("aslan.service");
        let env_quoted = systemd_quote(&format!("ASLAN_HOME={}", home.display()));
        let bin_quoted = systemd_quote(&bin_path.display().to_string());
        let content = format!(
            "[Unit]\nDescription=Aslan Local Agent Bridge\nAfter=network-online.target\n\n[Service]\nEnvironment={env_quoted}\nExecStart={bin_quoted} up\nRestart=on-failure\nRestartSec=3\n\n[Install]\nWantedBy=default.target\n"
        );
        fs::write(&unit, content)?;
        Ok(unit)
    }
}

pub fn uninstall_user_service() -> Result<Option<PathBuf>> {
    let user_home = std::env::var("HOME").context("HOME not set")?;
    let path = if cfg!(target_os = "macos") {
        PathBuf::from(&user_home).join("Library/LaunchAgents/dev.aslan.daemon.plist")
    } else {
        PathBuf::from(&user_home).join(".config/systemd/user/aslan.service")
    };
    if path.exists() {
        fs::remove_file(&path)?;
        Ok(Some(path))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_temp_dir_and_file_enforce_strict_unix_modes() {
        let dir = create_private_temp_dir("aslan-platform-test").unwrap();
        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);

        let secret_file = dir.join("secret.key");
        write_private_file(&secret_file, b"top-secret").unwrap();
        let file_mode = fs::metadata(&secret_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600);
        assert_eq!(fs::read(&secret_file).unwrap(), b"top-secret");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn daemon_lock_enforces_single_instance_exclusion() {
        let dir = create_private_temp_dir("aslan-lock-test").unwrap();
        let lock1 = DaemonLock::try_acquire(&dir).unwrap();
        assert!(lock1.is_some());

        // Second acquire while lock1 is held must fail cleanly (return None).
        let lock2 = DaemonLock::try_acquire(&dir).unwrap();
        assert!(lock2.is_none());

        drop(lock1);
        let lock3 = DaemonLock::try_acquire(&dir).unwrap();
        assert!(lock3.is_some());

        drop(lock3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn xml_escape_and_systemd_quote_handle_special_path_characters() {
        assert_eq!(
            xml_escape("/Users/a&b/<c>\"d\"'e'/aslan"),
            "/Users/a&amp;b/&lt;c&gt;&quot;d&quot;&apos;e&apos;/aslan"
        );
        assert_eq!(
            systemd_quote("/opt/my \"aslan\"\\bin/%i/aslan"),
            "\"/opt/my \\\"aslan\\\"\\\\bin/%%i/aslan\""
        );
    }
}
