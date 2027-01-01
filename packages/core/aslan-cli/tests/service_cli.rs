//! Isolated-home CLI integration tests for service mode, duplicate daemon prevention,
//! secret-free logging, `aslan service open`, and clean shutdown without touching the
//! real user account's login service registrations.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..6]
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct ChildGuard(Option<Child>);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn aslan_bin() -> &'static str {
    env!("CARGO_BIN_EXE_aslan")
}

fn isolated_cmd(user_home: &Path, aslan_home: &Path) -> Command {
    let mut cmd = Command::new(aslan_bin());
    cmd.env("ASLAN_HOME", aslan_home)
        .env("ASLAN_NO_OPEN", "1")
        .env("ASLAN_OLLAMA_URL", "http://127.0.0.1:1")
        .env("HOME", user_home)
        .env("USERPROFILE", user_home)
        .env("APPDATA", user_home.join("AppData/Roaming"))
        .env("XDG_CONFIG_HOME", user_home.join(".config"));
    cmd
}

#[test]
fn service_mode_daemon_logs_no_secrets_avoids_duplicates_and_supports_service_open() {
    let root = TempDir::new("aslan-svc");
    let user_home = root.path().join("u");
    let aslan_home = root.path().join("s state");
    fs::create_dir_all(&user_home).unwrap();

    // 1. When stopped, `aslan service open` exits non-zero cleanly.
    let stopped_open = isolated_cmd(&user_home, &aslan_home)
        .args(["service", "open", "--timeout-secs", "1", "--no-open"])
        .output()
        .unwrap();
    assert!(
        !stopped_open.status.success(),
        "service open should fail when daemon is not running"
    );

    // 2. Start daemon in `--service` mode with `--web --web-port 0 --no-open --service`.
    let stdout_path = root.path().join("daemon.stdout.log");
    let stderr_path = root.path().join("daemon.stderr.log");
    let stdout_file = fs::File::create(&stdout_path).unwrap();
    let stderr_file = fs::File::create(&stderr_path).unwrap();

    let daemon_child = isolated_cmd(&user_home, &aslan_home)
        .args([
            "up",
            "--web",
            "--web-port",
            "0",
            "--no-open",
            "--service",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file))
        .spawn()
        .unwrap();
    let daemon_pid = daemon_child.id();
    let mut daemon_guard = ChildGuard(Some(daemon_child));

    // 3. `aslan service open --no-open` waits for readiness and prints base URL only (no secret).
    let open_default = isolated_cmd(&user_home, &aslan_home)
        .args(["service", "open", "--timeout-secs", "15", "--no-open"])
        .output()
        .unwrap();
    assert!(
        open_default.status.success(),
        "service open failed: stdout={} stderr={} daemon_stdout={} daemon_stderr={}",
        String::from_utf8_lossy(&open_default.stdout),
        String::from_utf8_lossy(&open_default.stderr),
        fs::read_to_string(&stdout_path).unwrap_or_default(),
        fs::read_to_string(&stderr_path).unwrap_or_default(),
    );
    let open_stdout = String::from_utf8_lossy(&open_default.stdout);
    let token = fs::read_to_string(aslan_home.join("panel-token"))
        .unwrap()
        .trim()
        .to_string();
    assert!(token.len() >= 16);
    assert!(open_stdout.contains("http://127.0.0.1:"));
    assert!(
        !open_stdout.contains(&token),
        "default service open output must not leak panel-token"
    );
    assert!(
        !open_stdout.contains("?token="),
        "default service open output must not contain ?token="
    );

    // 4. `aslan service open --print-url --no-open` outputs the authenticated loopback URL.
    let open_print = isolated_cmd(&user_home, &aslan_home)
        .args([
            "service",
            "open",
            "--timeout-secs",
            "5",
            "--print-url",
            "--no-open",
        ])
        .output()
        .unwrap();
    assert!(open_print.status.success());
    let printed_url = String::from_utf8_lossy(&open_print.stdout).trim().to_string();
    assert!(printed_url.starts_with("http://127.0.0.1:"));
    assert!(printed_url.ends_with(&format!("/?token={token}")));

    // 5. Duplicate service daemon exits 0 promptly, logs no secret, and keeps original PID alive.
    let dup = isolated_cmd(&user_home, &aslan_home)
        .args([
            "up",
            "--web",
            "--web-port",
            "0",
            "--no-open",
            "--service",
        ])
        .output()
        .unwrap();
    assert!(dup.status.success());
    let dup_out = String::from_utf8_lossy(&dup.stdout);
    assert!(dup_out.contains("already running"));
    assert!(!dup_out.contains(&token));
    assert!(!dup_out.contains("?token="));

    // 6. `aslan status` reports RUNNING and does not print the panel token.
    let status_out = isolated_cmd(&user_home, &aslan_home)
        .args(["status"])
        .output()
        .unwrap();
    assert!(status_out.status.success());
    let status_txt = String::from_utf8_lossy(&status_out.stdout);
    assert!(status_txt.contains("RUNNING"));
    assert!(status_txt.contains(&format!("pid {daemon_pid}")));
    assert!(status_txt.contains("Control Panel: http://127.0.0.1:"));
    assert!(!status_txt.contains(&token));

    // 7. Daemon stdout/stderr logs never contain the panel token.
    let d_stdout = fs::read_to_string(&stdout_path).unwrap();
    let d_stderr = fs::read_to_string(&stderr_path).unwrap();
    assert!(
        !d_stdout.contains(&token) && !d_stdout.contains("?token="),
        "daemon stdout leaked secret: {d_stdout}"
    );
    assert!(
        !d_stderr.contains(&token) && !d_stderr.contains("?token="),
        "daemon stderr leaked secret: {d_stderr}"
    );

    // 8. Clean shutdown: SIGTERM on Unix (same signal launchd/systemd sends); isolated
    //    `aslan service uninstall` on Windows (scoped strictly to isolated APPDATA/ASLAN_HOME).
    #[cfg(unix)]
    {
        let rc = unsafe { libc::kill(daemon_pid as libc::pid_t, libc::SIGTERM) };
        assert_eq!(rc, 0, "failed to send SIGTERM to test daemon");
    }
    #[cfg(windows)]
    {
        let uninstall = isolated_cmd(&user_home, &aslan_home)
            .args(["service", "uninstall"])
            .output()
            .unwrap();
        assert!(
            uninstall.status.success(),
            "service uninstall failed: {}",
            String::from_utf8_lossy(&uninstall.stderr)
        );
    }

    // Wait briefly for daemon child to exit cleanly with status 0 and remove runtime files.
    let deadline = Instant::now() + Duration::from_secs(5);
    let exit_status = loop {
        if let Some(st) = daemon_guard.0.as_mut().unwrap().try_wait().unwrap() {
            daemon_guard.0.take();
            break st;
        }
        assert!(Instant::now() < deadline, "daemon did not exit cleanly");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(
        exit_status.success(),
        "daemon should exit cleanly on shutdown, got {exit_status}"
    );
    assert!(!aslan_home.join("runtime.json").exists());
    assert!(!aslan_home.join("panel-token").exists());
}
