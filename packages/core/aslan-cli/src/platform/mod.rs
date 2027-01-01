//! OS-level primitives for Aslan: private directories (`0700` / protected owner-only NTFS DACLs),
//! private files (`0600` / protected owner-only NTFS DACLs), single-daemon locks (`flock` /
//! `LockFileEx`), process-tree teardown (`-pgid` / Toolhelp32 + `TerminateProcess`), and native
//! user services (`launchd` / `systemd --user` / Windows Startup launcher).

use anyhow::Result;
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::{
    aslan_home, default_bridge_name, ensure_private_dir, install_and_start_user_service,
    kill_process_group, prepare_user_service_install, restrict_private_file,
    service_registration_status, terminate_single_process, uninstall_user_service,
    write_private_file, DaemonLock,
};

#[cfg(windows)]
pub use windows::{
    aslan_home, default_bridge_name, ensure_private_dir, install_and_start_user_service,
    kill_process_group, prepare_user_service_install, restrict_private_file,
    service_registration_status, terminate_single_process, uninstall_user_service,
    write_private_file, DaemonLock,
};

pub const DEFAULT_WEB_PORT: u16 = 4311;
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub const MACOS_SERVICE_LABEL: &str = "dev.aslan.daemon";
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub const LINUX_SERVICE_NAME: &str = "aslan.service";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceInstallOutcome {
    pub definition_path: PathBuf,
    pub mechanism: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceUninstallOutcome {
    pub removed_file: Option<PathBuf>,
    pub was_registered: bool,
    pub mechanism: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceRegistrationStatus {
    pub installed: bool,
    pub definition_path: PathBuf,
    pub mechanism: &'static str,
    pub detail: String,
}

pub fn service_log_paths(home: &Path) -> (PathBuf, PathBuf) {
    (home.join("daemon.stdout.log"), home.join("daemon.stderr.log"))
}

/// Strips Windows `\\?\` / `\\?\UNC\` verbatim path prefixes so scripts and manifests stay valid.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

/// Builds a deduplicated `PATH` value for macOS LaunchAgents / Linux `systemd --user` units so
/// background login daemons can still discover CLI providers (Homebrew, `~/.local/bin`, etc.)
/// without inheriting arbitrary shell secrets.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub fn build_service_path_env(
    current_path: Option<&str>,
    user_home: Option<&str>,
    is_macos: bool,
) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut push_unique = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
            return;
        }
        if !entries.iter().any(|existing| existing == trimmed) {
            entries.push(trimmed.to_string());
        }
    };

    if let Some(path) = current_path {
        for part in path.split(':') {
            push_unique(part);
        }
    }
    if let Some(home) = user_home.map(str::trim).filter(|s| !s.is_empty()) {
        let trimmed_home = home.trim_end_matches('/');
        push_unique(&format!("{trimmed_home}/.local/bin"));
    }
    if is_macos {
        for dir in [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ] {
            push_unique(dir);
        }
    } else {
        for dir in ["/usr/local/bin", "/usr/bin", "/bin"] {
            push_unique(dir);
        }
    }
    entries.join(":")
}

/// Renders the macOS LaunchAgent plist for automatic login startup with `--web` enabled,
/// no browser auto-open, and no secrets written to logs.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub fn macos_launch_agent_plist(
    bin_path: &Path,
    home: &Path,
    web_port: u16,
    path_env: &str,
) -> String {
    let (log_out, log_err) = service_log_paths(home);
    let bin_xml = xml_escape(&bin_path.display().to_string());
    let home_xml = xml_escape(&home.display().to_string());
    let log_out_xml = xml_escape(&log_out.display().to_string());
    let log_err_xml = xml_escape(&log_err.display().to_string());
    let path_xml = xml_escape(path_env);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{MACOS_SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{bin_xml}</string>
    <string>up</string>
    <string>--web</string>
    <string>--web-port</string>
    <string>{web_port}</string>
    <string>--no-open</string>
    <string>--service</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ASLAN_HOME</key><string>{home_xml}</string>
    <key>ASLAN_NO_OPEN</key><string>1</string>
    <key>PATH</key><string>{path_xml}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>{log_out_xml}</string>
  <key>StandardErrorPath</key><string>{log_err_xml}</string>
</dict>
</plist>
"#
    )
}

/// Renders the Linux `systemd --user` unit for automatic login startup with `--web` enabled,
/// no browser auto-open, and no secrets written to logs.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub fn linux_systemd_user_unit(
    bin_path: &Path,
    home: &Path,
    web_port: u16,
    path_env: &str,
) -> String {
    let env_home = systemd_quote(&format!("ASLAN_HOME={}", home.display()));
    let env_no_open = systemd_quote("ASLAN_NO_OPEN=1");
    let env_path = systemd_quote(&format!("PATH={path_env}"));
    let bin_quoted = systemd_quote(&bin_path.display().to_string());
    format!(
        "[Unit]\n\
Description=Aslan Local Agent Bridge\n\
After=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
Environment={env_home}\n\
Environment={env_no_open}\n\
Environment={env_path}\n\
ExecStart={bin_quoted} up --web --web-port {web_port} --no-open --service\n\
Restart=on-failure\n\
RestartSec=3\n\
\n\
[Install]\n\
WantedBy=default.target\n"
    )
}

/// Creates a fresh private ephemeral directory under `std::env::temp_dir()`.
pub fn create_private_temp_dir(prefix: &str) -> Result<PathBuf> {
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..12];
    let dir = std::env::temp_dir().join(format!("{prefix}-{short_id}"));
    ensure_private_dir(&dir)?;
    Ok(dir)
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

/// Computes a unique temporary sibling path in the same directory as `path` for atomic writes.
pub(crate) fn temp_sibling_path(path: &Path) -> PathBuf {
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("aslan");
    let tmp_name = format!(".{file_name}.tmp.{}.{short_id}", std::process::id());
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(tmp_name),
        _ => PathBuf::from(tmp_name),
    }
}

/// Escapes XML special characters for safe interpolation inside macOS LaunchAgent plists.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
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
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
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

/// Escapes a value for interpolation inside double quotes in a Windows `.cmd` batch file.
/// Strips CR/LF/NUL/quotes and doubles `%` so `cmd.exe` does not expand environment variables.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn cmd_batch_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '%' => out.push_str("%%"),
            '\r' | '\n' | '\0' | '"' => {}
            other => out.push(other),
        }
    }
    out
}

/// Escapes a value for interpolation inside single quotes in a PowerShell command string
/// embedded within a Windows `.cmd` double-quoted argument.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn powershell_single_quote(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\'' => out.push_str("''"),
            '%' => out.push_str("%%"),
            '\r' | '\n' | '\0' | '"' => {}
            other => out.push(other),
        }
    }
    out
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn validate_windows_service_path(path: &Path, label: &str) -> Result<String> {
    let s = strip_windows_verbatim_prefix(&path.display().to_string());
    if s.chars()
        .any(|c| matches!(c, '\r' | '\n' | '\0' | '"'))
    {
        anyhow::bail!("{label} path contains unsupported control or quote characters");
    }
    Ok(s)
}

/// Builds the per-user Windows Startup `.cmd` launcher script that starts `aslan up --web`
/// hidden with `ASLAN_HOME` & `ASLAN_NO_OPEN=1` configured, `--no-open --service` flags,
/// and stdout/stderr redirected to log files inside `home`.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn windows_service_script(bin_path: &Path, home: &Path, web_port: u16) -> Result<String> {
    let bin_raw = validate_windows_service_path(bin_path, "binary")?;
    let home_raw = validate_windows_service_path(home, "home")?;
    let (log_out, log_err) = service_log_paths(home);
    let log_out_raw = validate_windows_service_path(&log_out, "stdout log")?;
    let log_err_raw = validate_windows_service_path(&log_err, "stderr log")?;

    let home_cmd = cmd_batch_escape(&home_raw);
    let bin_ps = powershell_single_quote(&bin_raw);
    let log_out_ps = powershell_single_quote(&log_out_raw);
    let log_err_ps = powershell_single_quote(&log_err_raw);

    Ok(format!(
        "@echo off\r\nsetlocal\r\nset \"ASLAN_HOME={home_cmd}\"\r\nset \"ASLAN_NO_OPEN=1\"\r\npowershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command \"Start-Process -FilePath '{bin_ps}' -ArgumentList @('up','--web','--web-port','{web_port}','--no-open','--service') -WindowStyle Hidden -RedirectStandardOutput '{log_out_ps}' -RedirectStandardError '{log_err_ps}'\"\r\n"
    ))
}

/// Collects a process tree (root seeds + all descendants) in breadth-first order from a list of
/// `(pid, parent_pid)` snapshot entries, skipping protected system PIDs (`<= 4`), `self_pid`,
/// and any cycles.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(crate) fn collect_process_tree(
    seeds: &[u32],
    entries: &[(u32, u32)],
    self_pid: u32,
) -> Vec<u32> {
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    let mut ordered = Vec::new();

    for &seed in seeds {
        if seed > 4 && seed != self_pid && visited.insert(seed) {
            queue.push_back(seed);
            ordered.push(seed);
        }
    }

    while let Some(parent) = queue.pop_front() {
        for &(pid, ppid) in entries {
            if ppid == parent && pid > 4 && pid != self_pid && visited.insert(pid) {
                queue.push_back(pid);
                ordered.push(pid);
            }
        }
    }

    ordered
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn private_temp_dir_and_file_enforce_strict_permissions() {
        let dir = create_private_temp_dir("aslan-platform-test").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
        }

        let secret_file = dir.join("secret.key");
        write_private_file(&secret_file, b"top-secret").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = fs::metadata(&secret_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
        }
        assert_eq!(fs::read(&secret_file).unwrap(), b"top-secret");

        // Overwrite existing private file atomically.
        write_private_file(&secret_file, b"rotated-secret").unwrap();
        assert_eq!(fs::read(&secret_file).unwrap(), b"rotated-secret");

        // Restrict an existing plain file.
        let plain_file = dir.join("plain.dat");
        fs::write(&plain_file, b"data").unwrap();
        restrict_private_file(&plain_file).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let plain_mode = fs::metadata(&plain_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(plain_mode, 0o600);
        }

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

    #[test]
    fn windows_service_script_escapes_special_characters_and_rejects_control_chars() {
        let script = windows_service_script(
            Path::new(r"\\?\C:\Users\O'Connor & Co\100%App\aslan.exe"),
            Path::new(r"\\?\C:\Users\O'Connor & Co\100%Home\.aslan"),
            4311,
        )
        .unwrap();

        assert!(script.contains("\r\n"));
        assert!(!script.contains(r"\\?\"));
        assert!(script.contains(r#"set "ASLAN_HOME=C:\Users\O'Connor & Co\100%%Home\.aslan""#));
        assert!(script.contains("set \"ASLAN_NO_OPEN=1\""));
        assert!(script.contains(r#"-FilePath 'C:\Users\O''Connor & Co\100%%App\aslan.exe'"#));
        assert!(script.contains(
            "-ArgumentList @('up','--web','--web-port','4311','--no-open','--service')"
        ));
        assert!(script.contains("-WindowStyle Hidden"));
        assert!(script.contains("daemon.stdout.log"));
        assert!(script.contains("daemon.stderr.log"));

        assert!(windows_service_script(
            Path::new("C:\\bad\npath\\aslan.exe"),
            Path::new("C:\\home\\.aslan"),
            4311,
        )
        .is_err());
        assert!(windows_service_script(
            Path::new("C:\\good\\aslan.exe"),
            Path::new("C:\\bad\"quote\\.aslan"),
            4311,
        )
        .is_err());
    }

    #[test]
    fn macos_and_linux_service_definitions_enable_web_without_browser_or_secrets() {
        let path_env = build_service_path_env(
            Some("/custom/bin:/usr/bin:/custom/bin"),
            Some("/Users/alice"),
            true,
        );
        assert!(path_env.starts_with("/custom/bin:/usr/bin:"));
        assert!(path_env.contains("/Users/alice/.local/bin"));
        assert!(path_env.contains("/opt/homebrew/bin"));
        assert_eq!(path_env.matches("/custom/bin").count(), 1);

        let plist = macos_launch_agent_plist(
            Path::new("/Users/a&b/bin/aslan"),
            Path::new("/Users/a&b/.aslan"),
            4399,
            &path_env,
        );
        assert!(plist.contains("<string>dev.aslan.daemon</string>"));
        assert!(plist.contains("<string>/Users/a&amp;b/bin/aslan</string>"));
        assert!(plist.contains("<string>up</string>"));
        assert!(plist.contains("<string>--web</string>"));
        assert!(plist.contains("<string>--web-port</string>"));
        assert!(plist.contains("<string>4399</string>"));
        assert!(plist.contains("<string>--no-open</string>"));
        assert!(plist.contains("<string>--service</string>"));
        assert!(plist.contains("<key>ASLAN_NO_OPEN</key><string>1</string>"));
        assert!(plist.contains("<key>RunAtLoad</key><true/>"));
        assert!(plist.contains("<key>SuccessfulExit</key><false/>"));
        assert!(!plist.contains("token"));

        let unit = linux_systemd_user_unit(
            Path::new("/home/alice/my \"bin\"/%i/aslan"),
            Path::new("/home/alice/.aslan"),
            4311,
            "/home/alice/.local/bin:/usr/bin:/bin",
        );
        assert!(unit.contains("Environment=\"ASLAN_HOME=/home/alice/.aslan\""));
        assert!(unit.contains("Environment=\"ASLAN_NO_OPEN=1\""));
        assert!(unit.contains("Environment=\"PATH=/home/alice/.local/bin:/usr/bin:/bin\""));
        assert!(unit.contains(
            "ExecStart=\"/home/alice/my \\\"bin\\\"/%%i/aslan\" up --web --web-port 4311 --no-open --service"
        ));
        assert!(unit.contains("Restart=on-failure"));
        assert!(unit.contains("WantedBy=default.target"));
        assert!(!unit.contains("token"));
    }

    #[test]
    fn collect_process_tree_handles_chains_branches_cycles_and_protected_pids() {
        let entries = vec![
            (100, 50),  // root
            (200, 100), // child 1
            (201, 100), // child 2
            (300, 200), // grandchild
            (100, 300), // synthetic cycle back to root
            (4, 100),   // protected System PID
            (999, 100), // self_pid
            (777, 888), // unrelated process
        ];

        let tree = collect_process_tree(&[100], &entries, 999);
        assert_eq!(tree, vec![100, 200, 201, 300]);

        // Protected PIDs and self_pid are never returned even if passed as seeds.
        assert!(collect_process_tree(&[0, 4, 999], &entries, 999).is_empty());
    }
}
