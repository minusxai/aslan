//! Unix OS-level primitives: `0700`/`0600` modes, `flock` single-daemon lock,
//! process-group teardown (`-pgid`), and macOS LaunchAgent / Linux `systemd --user` services.

use anyhow::{Context, Result};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};

use super::{
    build_service_path_env, linux_systemd_user_unit, macos_launch_agent_plist, service_log_paths,
    temp_sibling_path, ServiceInstallOutcome, ServiceRegistrationStatus, ServiceUninstallOutcome,
    LINUX_SERVICE_NAME, MACOS_SERVICE_LABEL,
};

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

/// Sends `SIGTERM` to a single verified daemon PID (never a process group, never PID <= 1 or self).
pub fn terminate_single_process(pid: u32) -> bool {
    if pid <= 1 || pid == std::process::id() {
        return false;
    }
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) == 0 }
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

fn write_atomic_file_mode(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    let tmp = temp_sibling_path(path);
    let write_res = (|| -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.flush()?;
        drop(file);
        fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?;
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

fn ensure_private_service_logs(home: &Path) -> Result<()> {
    ensure_private_dir(home)?;
    let (log_out, log_err) = service_log_paths(home);
    for log_path in [log_out, log_err] {
        let _ = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&log_path)
            .with_context(|| format!("failed to prepare log file {}", log_path.display()))?;
        restrict_private_file(&log_path)?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct ServiceCmdOutput {
    status_code: Option<i32>,
    stdout: String,
    stderr: String,
}

impl ServiceCmdOutput {
    fn success(&self) -> bool {
        self.status_code == Some(0)
    }

    fn detail(&self) -> String {
        let err = self.stderr.trim();
        if !err.is_empty() {
            return err.to_string();
        }
        let out = self.stdout.trim();
        if !out.is_empty() {
            return out.to_string();
        }
        match self.status_code {
            Some(code) => format!("exit status {code}"),
            None => "terminated by signal".to_string(),
        }
    }
}

trait ServiceCmdRunner {
    fn run(&self, program: &str, args: &[&str]) -> std::io::Result<ServiceCmdOutput>;
}

struct RealCmdRunner;

impl ServiceCmdRunner for RealCmdRunner {
    fn run(&self, program: &str, args: &[&str]) -> std::io::Result<ServiceCmdOutput> {
        let out = std::process::Command::new(program).args(args).output()?;
        Ok(ServiceCmdOutput {
            status_code: out.status.code(),
            stdout: String::from_utf8_lossy(&out.stdout).to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).to_string(),
        })
    }
}

fn current_uid() -> u32 {
    unsafe { libc::getuid() as u32 }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn macos_agents_dir() -> Result<PathBuf> {
    let user_home = std::env::var("HOME").context("HOME not set")?;
    Ok(PathBuf::from(user_home).join("Library/LaunchAgents"))
}

#[cfg_attr(not(any(not(target_os = "macos"), test)), allow(dead_code))]
fn linux_systemd_user_dir() -> Result<PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed).join("systemd/user"));
        }
    }
    let user_home = std::env::var("HOME").context("HOME not set")?;
    Ok(PathBuf::from(user_home).join(".config/systemd/user"))
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn bootout_macos_with(
    plist_path: &Path,
    domain: &str,
    service_target: &str,
    runner: &dyn ServiceCmdRunner,
    wait_for_unload: bool,
) -> bool {
    let mut unloaded = runner
        .run("launchctl", &["bootout", service_target])
        .map(|o| o.success())
        .unwrap_or(false);
    if !unloaded && plist_path.exists() {
        let plist_str = plist_path.display().to_string();
        unloaded = runner
            .run("launchctl", &["bootout", domain, &plist_str])
            .map(|o| o.success())
            .unwrap_or(false);
    }
    if unloaded && wait_for_unload {
        for _ in 0..10 {
            let still_loaded = runner
                .run("launchctl", &["print", service_target])
                .map(|o| o.success())
                .unwrap_or(false);
            if !still_loaded {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
    unloaded
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn install_macos_service_with(
    agents_dir: &Path,
    bin_path: &Path,
    home: &Path,
    web_port: u16,
    path_env: &str,
    uid: u32,
    runner: &dyn ServiceCmdRunner,
    retry_delay: std::time::Duration,
) -> Result<ServiceInstallOutcome> {
    ensure_private_service_logs(home)?;
    fs::create_dir_all(agents_dir)?;

    let plist_path = agents_dir.join(format!("{MACOS_SERVICE_LABEL}.plist"));
    let plist_str = plist_path.display().to_string();
    let domain = format!("gui/{uid}");
    let service_target = format!("gui/{uid}/{MACOS_SERVICE_LABEL}");

    let _ = bootout_macos_with(&plist_path, &domain, &service_target, runner, !retry_delay.is_zero());

    let content = macos_launch_agent_plist(bin_path, home, web_port, path_env);
    write_atomic_file_mode(&plist_path, content.as_bytes(), 0o644)?;

    // Clear any prior disabled override in launchd before bootstrapping.
    let _ = runner.run("launchctl", &["enable", &service_target]);

    let mut last_err: Option<String> = None;
    for attempt in 0..4 {
        match runner.run("launchctl", &["bootstrap", &domain, &plist_str]) {
            Ok(out) if out.success() => {
                return Ok(ServiceInstallOutcome {
                    definition_path: plist_path,
                    mechanism: "launchd",
                });
            }
            Ok(out) => {
                let code = out.status_code;
                let detail = out.detail();
                last_err = Some(detail);
                // Exit code 5 ("Input/output error") can occur transiently right after bootout.
                if code == Some(5) && attempt < 3 {
                    if !retry_delay.is_zero() {
                        std::thread::sleep(retry_delay);
                    }
                    continue;
                }
                break;
            }
            Err(e) => {
                anyhow::bail!(
                    "wrote LaunchAgent plist to {}, but failed to run `launchctl`: {e}",
                    plist_path.display()
                );
            }
        }
    }

    let detail = last_err.unwrap_or_else(|| "unknown launchctl failure".to_string());
    anyhow::bail!(
        "wrote LaunchAgent plist to {}, but `launchctl bootstrap {domain}` failed ({detail}). \
         Note: macOS LaunchAgents require an active graphical user login session.",
        plist_path.display()
    )
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn uninstall_macos_service_with(
    agents_dir: &Path,
    uid: u32,
    runner: &dyn ServiceCmdRunner,
) -> Result<ServiceUninstallOutcome> {
    let plist_path = agents_dir.join(format!("{MACOS_SERVICE_LABEL}.plist"));
    let domain = format!("gui/{uid}");
    let service_target = format!("gui/{uid}/{MACOS_SERVICE_LABEL}");

    let was_loaded = bootout_macos_with(&plist_path, &domain, &service_target, runner, false);
    let removed_file = if plist_path.exists() {
        fs::remove_file(&plist_path)?;
        Some(plist_path)
    } else {
        None
    };

    Ok(ServiceUninstallOutcome {
        was_registered: was_loaded || removed_file.is_some(),
        removed_file,
        mechanism: "launchd",
    })
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn status_macos_service_with(
    agents_dir: &Path,
    uid: u32,
    runner: &dyn ServiceCmdRunner,
) -> ServiceRegistrationStatus {
    let plist_path = agents_dir.join(format!("{MACOS_SERVICE_LABEL}.plist"));
    let service_target = format!("gui/{uid}/{MACOS_SERVICE_LABEL}");
    let installed = plist_path.is_file();
    let loaded = runner
        .run("launchctl", &["print", &service_target])
        .map(|o| o.success())
        .unwrap_or(false);
    let detail = match (installed, loaded) {
        (true, true) => "installed and loaded (launchd)".to_string(),
        (true, false) => "installed, not loaded (launchd)".to_string(),
        (false, true) => "loaded without plist file (launchd)".to_string(),
        (false, false) => "not installed (launchd)".to_string(),
    };
    ServiceRegistrationStatus {
        installed,
        definition_path: plist_path,
        mechanism: "launchd",
        detail,
    }
}

#[cfg_attr(not(any(not(target_os = "macos"), test)), allow(dead_code))]
fn install_linux_service_with(
    unit_dir: &Path,
    bin_path: &Path,
    home: &Path,
    web_port: u16,
    path_env: &str,
    runner: &dyn ServiceCmdRunner,
) -> Result<ServiceInstallOutcome> {
    ensure_private_dir(home)?;
    fs::create_dir_all(unit_dir)?;
    let unit_path = unit_dir.join(LINUX_SERVICE_NAME);

    // Stop any previous systemd-managed unit before rewriting so it cannot respawn mid-upgrade.
    let _ = runner.run("systemctl", &["--user", "stop", LINUX_SERVICE_NAME]);

    let content = linux_systemd_user_unit(bin_path, home, web_port, path_env);
    write_atomic_file_mode(&unit_path, content.as_bytes(), 0o644)?;

    let reload = runner
        .run("systemctl", &["--user", "daemon-reload"])
        .with_context(|| {
            format!(
                "wrote systemd user unit to {}, but `systemctl` could not be executed",
                unit_path.display()
            )
        })?;
    if !reload.success() {
        anyhow::bail!(
            "wrote systemd user unit to {}, but `systemctl --user daemon-reload` failed ({}). \
             Ensure a systemd user session is active.",
            unit_path.display(),
            reload.detail()
        );
    }

    let _ = runner.run("systemctl", &["--user", "reset-failed", LINUX_SERVICE_NAME]);

    let enable = runner
        .run("systemctl", &["--user", "enable", "--now", LINUX_SERVICE_NAME])
        .with_context(|| {
            format!(
                "wrote systemd user unit to {}, but failed to execute `systemctl --user enable --now`",
                unit_path.display()
            )
        })?;
    if !enable.success() {
        anyhow::bail!(
            "wrote systemd user unit to {}, but `systemctl --user enable --now {LINUX_SERVICE_NAME}` failed ({})",
            unit_path.display(),
            enable.detail()
        );
    }

    Ok(ServiceInstallOutcome {
        definition_path: unit_path,
        mechanism: "systemd --user",
    })
}

#[cfg_attr(not(any(not(target_os = "macos"), test)), allow(dead_code))]
fn uninstall_linux_service_with(
    unit_dir: &Path,
    runner: &dyn ServiceCmdRunner,
) -> Result<ServiceUninstallOutcome> {
    let unit_path = unit_dir.join(LINUX_SERVICE_NAME);
    let was_disabled = runner
        .run(
            "systemctl",
            &["--user", "disable", "--now", LINUX_SERVICE_NAME],
        )
        .map(|o| o.success())
        .unwrap_or(false);

    let removed_file = if unit_path.exists() {
        fs::remove_file(&unit_path)?;
        Some(unit_path)
    } else {
        None
    };

    let _ = runner.run("systemctl", &["--user", "daemon-reload"]);
    let _ = runner.run("systemctl", &["--user", "reset-failed", LINUX_SERVICE_NAME]);

    Ok(ServiceUninstallOutcome {
        was_registered: was_disabled || removed_file.is_some(),
        removed_file,
        mechanism: "systemd --user",
    })
}

#[cfg_attr(not(any(not(target_os = "macos"), test)), allow(dead_code))]
fn status_linux_service_with(
    unit_dir: &Path,
    runner: &dyn ServiceCmdRunner,
) -> ServiceRegistrationStatus {
    let unit_path = unit_dir.join(LINUX_SERVICE_NAME);
    let installed = unit_path.is_file();
    let enabled_state = runner
        .run("systemctl", &["--user", "is-enabled", LINUX_SERVICE_NAME])
        .ok()
        .map(|o| {
            let trimmed = o.stdout.trim();
            if !trimmed.is_empty() {
                trimmed.to_string()
            } else if o.success() {
                "enabled".to_string()
            } else {
                "disabled".to_string()
            }
        });
    let detail = match (installed, enabled_state.as_deref()) {
        (true, Some(state)) => format!("installed, {state} (systemd --user)"),
        (true, None) => "installed (systemd --user status unavailable)".to_string(),
        (false, _) => "not installed (systemd --user)".to_string(),
    };
    ServiceRegistrationStatus {
        installed,
        definition_path: unit_path,
        mechanism: "systemd --user",
        detail,
    }
}

/// Stops/unloads any currently active OS-managed service before stopping stray daemons and
/// rewriting the service definition during install/upgrade.
pub fn prepare_user_service_install() {
    let runner = RealCmdRunner;
    if cfg!(target_os = "macos") {
        if let Ok(agents_dir) = macos_agents_dir() {
            let uid = current_uid();
            let plist_path = agents_dir.join(format!("{MACOS_SERVICE_LABEL}.plist"));
            let domain = format!("gui/{uid}");
            let service_target = format!("gui/{uid}/{MACOS_SERVICE_LABEL}");
            let _ = bootout_macos_with(&plist_path, &domain, &service_target, &runner, true);
        }
    } else {
        let _ = runner.run("systemctl", &["--user", "stop", LINUX_SERVICE_NAME]);
    }
}

pub fn install_and_start_user_service(
    bin_path: &Path,
    home: &Path,
    web_port: u16,
) -> Result<ServiceInstallOutcome> {
    let runner = RealCmdRunner;
    let current_path = std::env::var("PATH").ok();
    let user_home = std::env::var("HOME").ok();
    let path_env = build_service_path_env(
        current_path.as_deref(),
        user_home.as_deref(),
        cfg!(target_os = "macos"),
    );

    if cfg!(target_os = "macos") {
        let agents_dir = macos_agents_dir()?;
        install_macos_service_with(
            &agents_dir,
            bin_path,
            home,
            web_port,
            &path_env,
            current_uid(),
            &runner,
            std::time::Duration::from_millis(200),
        )
    } else {
        let unit_dir = linux_systemd_user_dir()?;
        install_linux_service_with(&unit_dir, bin_path, home, web_port, &path_env, &runner)
    }
}

pub fn uninstall_user_service() -> Result<ServiceUninstallOutcome> {
    let runner = RealCmdRunner;
    if cfg!(target_os = "macos") {
        let agents_dir = macos_agents_dir()?;
        uninstall_macos_service_with(&agents_dir, current_uid(), &runner)
    } else {
        let unit_dir = linux_systemd_user_dir()?;
        uninstall_linux_service_with(&unit_dir, &runner)
    }
}

pub fn service_registration_status() -> Result<ServiceRegistrationStatus> {
    let runner = RealCmdRunner;
    if cfg!(target_os = "macos") {
        let agents_dir = macos_agents_dir()?;
        Ok(status_macos_service_with(
            &agents_dir,
            current_uid(),
            &runner,
        ))
    } else {
        let unit_dir = linux_systemd_user_dir()?;
        Ok(status_linux_service_with(&unit_dir, &runner))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::create_private_temp_dir;
    use std::cell::RefCell;

    struct MockRunner {
        calls: RefCell<Vec<(String, Vec<String>)>>,
        handler: Box<dyn Fn(&str, &[&str], usize) -> std::io::Result<ServiceCmdOutput>>,
    }

    impl MockRunner {
        fn new(
            handler: impl Fn(&str, &[&str], usize) -> std::io::Result<ServiceCmdOutput> + 'static,
        ) -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                handler: Box::new(handler),
            }
        }

        fn calls(&self) -> Vec<(String, Vec<String>)> {
            self.calls.borrow().clone()
        }
    }

    impl ServiceCmdRunner for MockRunner {
        fn run(&self, program: &str, args: &[&str]) -> std::io::Result<ServiceCmdOutput> {
            let idx = self.calls.borrow().len();
            self.calls.borrow_mut().push((
                program.to_string(),
                args.iter().map(|s| (*s).to_string()).collect(),
            ));
            (self.handler)(program, args, idx)
        }
    }

    fn ok_out(stdout: &str) -> ServiceCmdOutput {
        ServiceCmdOutput {
            status_code: Some(0),
            stdout: stdout.to_string(),
            stderr: String::new(),
        }
    }

    fn err_out(code: i32, stderr: &str) -> ServiceCmdOutput {
        ServiceCmdOutput {
            status_code: Some(code),
            stdout: String::new(),
            stderr: stderr.to_string(),
        }
    }

    #[test]
    fn macos_service_install_upgrade_and_uninstall_lifecycle_is_idempotent() {
        let root = create_private_temp_dir("aslan-macos-svc-test").unwrap();
        let agents_dir = root.join("Library/LaunchAgents");
        let home = root.join("aslan-home");
        let bin_v1 = root.join("v1/aslan");
        let bin_v2 = root.join("v2/aslan");

        // Fresh install: bootout says not loaded (code 3), enable & bootstrap succeed.
        // Simulate one transient exit code 5 on bootstrap before succeeding.
        let bootstrap_attempts = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ba = bootstrap_attempts.clone();
        let runner = MockRunner::new(move |prog, args, _| {
            assert_eq!(prog, "launchctl");
            match args[0] {
                "bootout" => Ok(err_out(3, "No such process")),
                "enable" => Ok(ok_out("")),
                "bootstrap" => {
                    if ba.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                        Ok(err_out(5, "Bootstrap failed: 5: Input/output error"))
                    } else {
                        Ok(ok_out(""))
                    }
                }
                "print" => Ok(ok_out("loaded")),
                _ => Ok(ok_out("")),
            }
        });

        let outcome = install_macos_service_with(
            &agents_dir,
            &bin_v1,
            &home,
            4311,
            "/opt/homebrew/bin:/usr/bin:/bin",
            501,
            &runner,
            std::time::Duration::ZERO,
        )
        .unwrap();
        assert_eq!(outcome.mechanism, "launchd");
        assert!(outcome.definition_path.is_file());
        assert_eq!(
            bootstrap_attempts.load(std::sync::atomic::Ordering::SeqCst),
            2
        );

        let plist_v1 = fs::read_to_string(&outcome.definition_path).unwrap();
        assert!(plist_v1.contains(&bin_v1.display().to_string()));
        assert!(plist_v1.contains("<string>--web</string>"));
        assert!(plist_v1.contains("<string>--no-open</string>"));
        assert!(plist_v1.contains("<string>--service</string>"));
        assert!(plist_v1.contains("<key>ASLAN_NO_OPEN</key><string>1</string>"));

        let (log_out, log_err) = service_log_paths(&home);
        assert_eq!(fs::metadata(&log_out).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&log_err).unwrap().permissions().mode() & 0o777, 0o600);

        let st = status_macos_service_with(&agents_dir, 501, &runner);
        assert!(st.installed);
        assert!(st.detail.contains("installed and loaded"));

        // Upgrade reinstall with new binary path and port.
        let runner_up = MockRunner::new(|_, args, _| match args[0] {
            "bootout" => Ok(ok_out("")),
            "enable" | "bootstrap" => Ok(ok_out("")),
            _ => Ok(err_out(113, "Could not find service")),
        });
        let outcome_v2 = install_macos_service_with(
            &agents_dir,
            &bin_v2,
            &home,
            4399,
            "/opt/homebrew/bin:/usr/bin:/bin",
            501,
            &runner_up,
            std::time::Duration::ZERO,
        )
        .unwrap();
        let plist_v2 = fs::read_to_string(&outcome_v2.definition_path).unwrap();
        assert!(plist_v2.contains(&bin_v2.display().to_string()));
        assert!(plist_v2.contains("<string>4399</string>"));
        assert!(!plist_v2.contains(&bin_v1.display().to_string()));
        let up_calls = runner_up.calls();
        assert_eq!(up_calls[0].1, vec!["bootout", "gui/501/dev.aslan.daemon"]);
        assert_eq!(up_calls[1].1, vec!["enable", "gui/501/dev.aslan.daemon"]);
        assert_eq!(up_calls[2].1[0], "bootstrap");
        assert_eq!(up_calls[2].1[1], "gui/501");

        // Uninstall removes plist and boots out service; second uninstall is a clean no-op.
        let uninstall1 = uninstall_macos_service_with(&agents_dir, 501, &runner_up).unwrap();
        assert!(uninstall1.was_registered);
        assert_eq!(uninstall1.removed_file, Some(outcome_v2.definition_path.clone()));
        assert!(!outcome_v2.definition_path.exists());

        let runner_gone = MockRunner::new(|_, _, _| Ok(err_out(113, "not found")));
        let uninstall2 = uninstall_macos_service_with(&agents_dir, 501, &runner_gone).unwrap();
        assert!(!uninstall2.was_registered);
        assert_eq!(uninstall2.removed_file, None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn linux_service_install_upgrade_error_and_uninstall_lifecycle() {
        let root = create_private_temp_dir("aslan-linux-svc-test").unwrap();
        let unit_dir = root.join("config/systemd/user");
        let home = root.join("aslan-home");
        let bin_v1 = root.join("v1/aslan");
        let bin_v2 = root.join("v2/aslan");

        let runner = MockRunner::new(|prog, args, _| {
            assert_eq!(prog, "systemctl");
            assert_eq!(args[0], "--user");
            match args[1] {
                "stop" => Ok(err_out(5, "Unit aslan.service not loaded.")),
                "daemon-reload" | "reset-failed" | "enable" | "disable" => Ok(ok_out("")),
                "is-enabled" => Ok(ok_out("enabled\n")),
                _ => Ok(ok_out("")),
            }
        });

        let outcome = install_linux_service_with(
            &unit_dir,
            &bin_v1,
            &home,
            4311,
            "/home/u/.local/bin:/usr/bin:/bin",
            &runner,
        )
        .unwrap();
        assert_eq!(outcome.mechanism, "systemd --user");
        assert!(outcome.definition_path.is_file());
        let unit_v1 = fs::read_to_string(&outcome.definition_path).unwrap();
        assert!(unit_v1.contains(&bin_v1.display().to_string()));
        assert!(unit_v1.contains("up --web --web-port 4311 --no-open --service"));
        assert!(unit_v1.contains("ASLAN_NO_OPEN=1"));

        let calls = runner.calls();
        assert_eq!(calls[0].1, vec!["--user", "stop", "aslan.service"]);
        assert_eq!(calls[1].1, vec!["--user", "daemon-reload"]);
        assert_eq!(calls[2].1, vec!["--user", "reset-failed", "aslan.service"]);
        assert_eq!(calls[3].1, vec!["--user", "enable", "--now", "aslan.service"]);

        let st = status_linux_service_with(&unit_dir, &runner);
        assert!(st.installed);
        assert!(st.detail.contains("enabled"));

        // Upgrade rewrites unit file with new binary path.
        let outcome_v2 = install_linux_service_with(
            &unit_dir,
            &bin_v2,
            &home,
            4388,
            "/home/u/.local/bin:/usr/bin:/bin",
            &runner,
        )
        .unwrap();
        let unit_v2 = fs::read_to_string(&outcome_v2.definition_path).unwrap();
        assert!(unit_v2.contains(&bin_v2.display().to_string()));
        assert!(unit_v2.contains("--web-port 4388"));

        // Uninstall disables + removes unit + reloads; second uninstall is idempotent.
        let u1 = uninstall_linux_service_with(&unit_dir, &runner).unwrap();
        assert!(u1.was_registered);
        assert_eq!(u1.removed_file, Some(outcome_v2.definition_path.clone()));
        assert!(!outcome_v2.definition_path.exists());

        let runner_no_bus = MockRunner::new(|_, _, _| {
            Ok(err_out(1, "Failed to connect to bus: No medium found"))
        });
        let u2 = uninstall_linux_service_with(&unit_dir, &runner_no_bus).unwrap();
        assert!(!u2.was_registered);
        assert_eq!(u2.removed_file, None);

        // Install surfaces clear error when systemd user bus is unavailable.
        let err = install_linux_service_with(
            &unit_dir,
            &bin_v2,
            &home,
            4311,
            "/usr/bin:/bin",
            &runner_no_bus,
        )
        .unwrap_err();
        assert!(err.to_string().contains("systemd user session"));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_generated_plist_passes_plutil_lint() {
        let dir = create_private_temp_dir("aslan-plist-lint").unwrap();
        let plist_path = dir.join("dev.aslan.daemon.plist");
        let content = macos_launch_agent_plist(
            &dir.join("Aslan test/aslan"),
            &dir.join("service state"),
            4311,
            "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        );
        fs::write(&plist_path, content).unwrap();
        let out = std::process::Command::new("plutil")
            .args(["-lint"])
            .arg(&plist_path)
            .output()
            .expect("run plutil -lint");
        let _ = fs::remove_dir_all(&dir);
        assert!(
            out.status.success(),
            "plutil -lint failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
