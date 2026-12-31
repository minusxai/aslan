//! Unix OS-level primitives: `0700`/`0600` modes, `flock` single-daemon lock,
//! process-group teardown (`-pgid`), and macOS LaunchAgent / Linux `systemd --user` services.

use anyhow::{Context, Result};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};

use super::{systemd_quote, temp_sibling_path, xml_escape};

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

pub fn restrict_private_file(path: &Path) -> Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

pub fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        ensure_private_dir(parent)?;
    }
    let tmp = temp_sibling_path(path);
    let write_res = (|| -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.flush()?;
        drop(file);
        restrict_private_file(&tmp)?;
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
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
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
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
        let _ = restrict_private_file(&lock_path);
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
