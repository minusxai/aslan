//! Windows OS-level primitives: protected current-user NTFS DACLs, `LockFileEx`
//! single-daemon lock, Toolhelp32 + `TerminateProcess` process-tree teardown,
//! and per-user Startup folder service launcher.

use anyhow::{Context, Result};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_LOCK_VIOLATION, ERROR_SUCCESS, FILETIME, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    SetNamedSecurityInfoW, SetSecurityInfo, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    AddAccessAllowedAceEx, GetLengthSid, GetTokenInformation, InitializeAcl, IsValidSid,
    TokenUser, ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, CONTAINER_INHERIT_ACE,
    DACL_SECURITY_INFORMATION, OBJECT_INHERIT_ACE, PROTECTED_DACL_SECURITY_INFORMATION, PSID,
    TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    LockFileEx, UnlockFileEx, DELETE, FILE_ALL_ACCESS, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, READ_CONTROL, WRITE_DAC,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::IO::OVERLAPPED;
use windows_sys::Win32::System::SystemInformation::{
    ComputerNameDnsHostname, GetComputerNameExW,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetProcessTimes, OpenProcess, OpenProcessToken, TerminateProcess,
    WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    PROCESS_TERMINATE,
};

use super::{
    collect_process_tree, service_log_paths, strip_windows_verbatim_prefix, temp_sibling_path,
    windows_service_script, ServiceInstallOutcome, ServiceRegistrationStatus,
    ServiceUninstallOutcome,
};

const PRIVATE_DIR_ACCESS: u32 = FILE_ALL_ACCESS;
const PRIVATE_DIR_ACE_FLAGS: u32 = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
const PRIVATE_FILE_ACCESS: u32 =
    FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE | WRITE_DAC | READ_CONTROL;
const WINDOWS_STARTUP_SCRIPT_NAME: &str = "dev.aslan.daemon.cmd";

struct HandleGuard(HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

struct OwnedSid {
    words: Vec<u32>,
}

impl OwnedSid {
    fn current_user() -> Result<Self> {
        let mut token: HANDLE = std::ptr::null_mut();
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error()).context("OpenProcessToken failed");
        }
        let _token_guard = HandleGuard(token);

        let mut needed: u32 = 0;
        unsafe {
            GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            return Err(std::io::Error::last_os_error())
                .context("GetTokenInformation(TokenUser) size query failed");
        }

        let words = (needed as usize).div_ceil(std::mem::size_of::<usize>());
        let mut buf = vec![0usize; words];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buf.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error())
                .context("GetTokenInformation(TokenUser) failed");
        }

        let token_user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
        let sid = token_user.User.Sid;
        if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
            anyhow::bail!("current process token returned an invalid user SID");
        }
        let sid_len = unsafe { GetLengthSid(sid) } as usize;
        let sid_words = sid_len.div_ceil(std::mem::size_of::<u32>());
        let mut out = vec![0u32; sid_words];
        unsafe {
            std::ptr::copy_nonoverlapping(sid as *const u8, out.as_mut_ptr().cast::<u8>(), sid_len);
        }
        Ok(Self { words: out })
    }

    fn as_psid(&self) -> PSID {
        self.words.as_ptr() as PSID
    }

    fn byte_len(&self) -> usize {
        unsafe { GetLengthSid(self.as_psid()) as usize }
    }
}

struct OwnedDacl {
    words: Vec<u32>,
}

impl OwnedDacl {
    fn new_single_user(sid: &OwnedSid, access_mask: u32, ace_flags: u32) -> Result<Self> {
        let sid_len = sid.byte_len();
        let raw_bytes = std::mem::size_of::<ACL>()
            + std::mem::size_of::<ACCESS_ALLOWED_ACE>()
            - std::mem::size_of::<u32>()
            + sid_len;
        let word_count = raw_bytes.div_ceil(std::mem::size_of::<u32>());
        let acl_bytes = u32::try_from(word_count * std::mem::size_of::<u32>())
            .context("ACL buffer size overflow")?;
        let mut words = vec![0u32; word_count];
        let acl_ptr = words.as_mut_ptr() as *mut ACL;

        let ok = unsafe { InitializeAcl(acl_ptr, acl_bytes, ACL_REVISION) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error()).context("InitializeAcl failed");
        }
        let ok = unsafe {
            AddAccessAllowedAceEx(acl_ptr, ACL_REVISION, ace_flags, access_mask, sid.as_psid())
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error()).context("AddAccessAllowedAceEx failed");
        }
        Ok(Self { words })
    }

    fn as_ptr(&self) -> *const ACL {
        self.words.as_ptr() as *const ACL
    }
}

fn wide_null(os: &OsStr) -> Vec<u16> {
    os.encode_wide().chain(std::iter::once(0)).collect()
}

fn apply_private_dacl_to_path(path: &Path, access_mask: u32, ace_flags: u32) -> Result<()> {
    let sid = OwnedSid::current_user()?;
    let dacl = OwnedDacl::new_single_user(&sid, access_mask, ace_flags)?;
    let wide = wide_null(path.as_os_str());
    let rc = unsafe {
        SetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl.as_ptr(),
            std::ptr::null(),
        )
    };
    if rc != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(rc as i32))
            .with_context(|| format!("SetNamedSecurityInfoW failed for {}", path.display()));
    }
    Ok(())
}

fn apply_private_dacl_to_handle(handle: HANDLE, access_mask: u32, ace_flags: u32) -> Result<()> {
    let sid = OwnedSid::current_user()?;
    let dacl = OwnedDacl::new_single_user(&sid, access_mask, ace_flags)?;
    let rc = unsafe {
        SetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl.as_ptr(),
            std::ptr::null(),
        )
    };
    if rc != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(rc as i32))
            .context("SetSecurityInfo failed on handle");
    }
    Ok(())
}

fn env_non_empty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn user_home_dir() -> Option<PathBuf> {
    if let Some(p) = env_non_empty("USERPROFILE") {
        return Some(PathBuf::from(p));
    }
    if let Some(p) = env_non_empty("HOME") {
        return Some(PathBuf::from(p));
    }
    if let (Some(drive), Some(path)) = (env_non_empty("HOMEDRIVE"), env_non_empty("HOMEPATH")) {
        return Some(PathBuf::from(format!("{drive}{path}")));
    }
    None
}

/// Resolves `$ASLAN_HOME`, defaulting to `%USERPROFILE%\.aslan` on Windows.
pub fn aslan_home() -> Result<PathBuf> {
    if let Some(v) = env_non_empty("ASLAN_HOME") {
        return Ok(PathBuf::from(v));
    }
    if let Some(home) = user_home_dir() {
        return Ok(home.join(".aslan"));
    }
    if let Some(local) = env_non_empty("LOCALAPPDATA") {
        return Ok(PathBuf::from(local).join("aslan"));
    }
    anyhow::bail!("USERPROFILE (or HOME/LOCALAPPDATA) environment variable is not set")
}

pub fn ensure_private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    apply_private_dacl_to_path(path, PRIVATE_DIR_ACCESS, PRIVATE_DIR_ACE_FLAGS)?;
    Ok(())
}

pub fn restrict_private_file(path: &Path) -> Result<()> {
    apply_private_dacl_to_path(path, PRIVATE_FILE_ACCESS, 0)?;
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
            .share_mode(0)
            .access_mode(FILE_GENERIC_WRITE | WRITE_DAC | READ_CONTROL)
            .open(&tmp)
            .with_context(|| format!("failed to create temp file {}", tmp.display()))?;
        apply_private_dacl_to_handle(file.as_raw_handle(), PRIVATE_FILE_ACCESS, 0)?;
        file.write_all(bytes)?;
        file.flush()?;
        drop(file);
        fs::rename(&tmp, path).with_context(|| {
            format!(
                "failed to rename {} into {}",
                tmp.display(),
                path.display()
            )
        })?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

pub fn default_bridge_name() -> String {
    if let Some(host) = env_non_empty("HOSTNAME") {
        return host;
    }
    if let Some(host) = env_non_empty("COMPUTERNAME") {
        return host;
    }
    let mut len: u32 = 0;
    unsafe {
        let _ = GetComputerNameExW(ComputerNameDnsHostname, std::ptr::null_mut(), &mut len);
    }
    if len > 0 {
        let mut buf = vec![0u16; len as usize];
        let ok = unsafe { GetComputerNameExW(ComputerNameDnsHostname, buf.as_mut_ptr(), &mut len) };
        if ok != 0 {
            let s = String::from_utf16_lossy(&buf[..len as usize]);
            let trimmed = s.trim().trim_end_matches(".local");
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "Aslan Bridge".to_string()
}

/// Exclusive single-daemon lock held on `$ASLAN_HOME/daemon.lock` via `LockFileEx`.
pub struct DaemonLock {
    file: File,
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
            .open(&lock_path)
            .with_context(|| format!("failed to open {}", lock_path.display()))?;
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            LockFileEx(
                file.as_raw_handle(),
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
                return Ok(None);
            }
            return Err(err).context("LockFileEx failed on daemon.lock");
        }
        let _ = restrict_private_file(&lock_path);
        Ok(Some(Self { file }))
    }
}

impl Drop for DaemonLock {
    fn drop(&mut self) {
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        unsafe {
            let _ = UnlockFileEx(self.file.as_raw_handle(), 0, 1, 0, &mut overlapped);
        }
    }
}

fn snapshot_processes() -> Vec<(u32, u32)> {
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap == INVALID_HANDLE_VALUE || snap.is_null() {
        return Vec::new();
    }
    let _guard = HandleGuard(snap);

    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut out = Vec::new();
    if unsafe { Process32FirstW(snap, &mut entry) } != 0 {
        loop {
            out.push((entry.th32ProcessID, entry.th32ParentProcessID));
            if unsafe { Process32NextW(snap, &mut entry) } == 0 {
                break;
            }
        }
    }
    out
}

fn process_creation_time(pid: u32) -> Option<u64> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let _guard = HandleGuard(handle);
    let mut creation: FILETIME = unsafe { std::mem::zeroed() };
    let mut exit: FILETIME = unsafe { std::mem::zeroed() };
    let mut kernel: FILETIME = unsafe { std::mem::zeroed() };
    let mut user: FILETIME = unsafe { std::mem::zeroed() };
    if unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) } == 0 {
        return None;
    }
    Some(((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64))
}

fn filter_entries_by_creation_time(
    entries: &[(u32, u32)],
    seeds: &[u32],
    root_ctime: Option<u64>,
    ctimes: &mut HashMap<u32, Option<u64>>,
) -> Vec<(u32, u32)> {
    let mut get_ctime = |pid: u32| -> Option<u64> {
        *ctimes
            .entry(pid)
            .or_insert_with(|| process_creation_time(pid))
    };

    let seed_set: HashSet<u32> = seeds.iter().copied().collect();
    let mut filtered = Vec::with_capacity(entries.len());
    for &(pid, ppid) in entries {
        if pid <= 4 {
            continue;
        }
        // Only check creation times along plausible parent-child links when needed.
        if seed_set.contains(&ppid) || entries.iter().any(|&(p, _)| p == ppid) {
            let parent_floor = get_ctime(ppid).or(root_ctime);
            if let (Some(floor), Some(child_ct)) = (parent_floor, get_ctime(pid)) {
                if child_ct < floor {
                    continue;
                }
            }
        }
        filtered.push((pid, ppid));
    }
    filtered
}

fn terminate_pids(pids: &[u32]) -> usize {
    let mut handles = Vec::new();
    for &target in pids {
        if target <= 4 || target == std::process::id() {
            continue;
        }
        let handle = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, target) };
        if handle.is_null() {
            continue;
        }
        let _ = unsafe { TerminateProcess(handle, 1) };
        handles.push(HandleGuard(handle));
    }
    for guard in &handles {
        unsafe {
            let _ = WaitForSingleObject(guard.0, 250);
        }
    }
    handles.len()
}

/// Terminates a single verified daemon PID on Windows (never PID <= 4 or self).
pub fn terminate_single_process(pid: u32) -> bool {
    if pid <= 4 || pid == std::process::id() {
        return false;
    }
    terminate_pids(&[pid]) > 0
}

/// Terminates a child process and all of its descendants on Windows to prevent orphaned CLIs
/// after revoke or cancellation.
pub fn kill_process_group(pid: u32) {
    let self_pid = std::process::id();
    if pid <= 4 || pid == self_pid {
        return;
    }

    let root_ctime = process_creation_time(pid);
    let mut ctimes: HashMap<u32, Option<u64>> = HashMap::new();
    ctimes.insert(pid, root_ctime);

    // Pass 1: snapshot process table, collect root + descendants, terminate all.
    let entries1 = snapshot_processes();
    let candidate_tree1 = collect_process_tree(&[pid], &entries1, self_pid);
    let candidate_set1: HashSet<u32> = candidate_tree1.iter().copied().collect();
    let relevant1: Vec<(u32, u32)> = entries1
        .into_iter()
        .filter(|&(p, _)| candidate_set1.contains(&p))
        .collect();
    let filtered1 = filter_entries_by_creation_time(&relevant1, &[pid], root_ctime, &mut ctimes);
    let tree1 = collect_process_tree(&[pid], &filtered1, self_pid);

    let killed_count = terminate_pids(&tree1);
    if killed_count == 0 {
        return;
    }

    // Pass 2: brief follow-up sweep for any grandchild spawned right before its parent died.
    std::thread::sleep(std::time::Duration::from_millis(30));
    let entries2 = snapshot_processes();
    let tree1_set: HashSet<u32> = tree1.iter().copied().collect();
    let candidate_tree2 = collect_process_tree(&tree1, &entries2, self_pid);
    let new_candidates: HashSet<u32> = candidate_tree2
        .iter()
        .copied()
        .filter(|p| !tree1_set.contains(p))
        .collect();
    if new_candidates.is_empty() {
        return;
    }
    let relevant2: Vec<(u32, u32)> = entries2
        .into_iter()
        .filter(|&(p, _)| new_candidates.contains(&p))
        .collect();
    let filtered2 = filter_entries_by_creation_time(&relevant2, &tree1, root_ctime, &mut ctimes);
    let stragglers: Vec<u32> = collect_process_tree(&tree1, &filtered2, self_pid)
        .into_iter()
        .filter(|p| !tree1_set.contains(p))
        .collect();
    if !stragglers.is_empty() {
        let _ = terminate_pids(&stragglers);
    }
}

fn windows_startup_dir() -> Result<PathBuf> {
    if let Some(appdata) = env_non_empty("APPDATA") {
        return Ok(PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Startup"));
    }
    if let Some(home) = user_home_dir() {
        return Ok(home
            .join("AppData")
            .join("Roaming")
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Startup"));
    }
    anyhow::bail!("APPDATA (or USERPROFILE) environment variable is not set")
}

fn write_atomic_startup_script(path: &Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    let tmp = temp_sibling_path(path);
    let write_res = (|| -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .with_context(|| format!("failed to create temp startup script {}", tmp.display()))?;
        file.write_all(content.as_bytes())?;
        file.flush()?;
        drop(file);
        fs::rename(&tmp, path).with_context(|| {
            format!(
                "failed to replace startup script {} from {}",
                path.display(),
                tmp.display()
            )
        })?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

fn open_private_append_log(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .with_context(|| format!("failed to open service log {}", path.display()))?;
    restrict_private_file(path)?;
    Ok(file)
}

fn install_user_service_in_dir(
    startup_dir: &Path,
    bin_path: &Path,
    home: &Path,
    web_port: u16,
) -> Result<PathBuf> {
    ensure_private_dir(home)?;
    fs::create_dir_all(startup_dir)?;
    let script = startup_dir.join(WINDOWS_STARTUP_SCRIPT_NAME);
    let content = windows_service_script(bin_path, home, web_port)?;
    write_atomic_startup_script(&script, &content)?;
    Ok(script)
}

fn uninstall_user_service_in_dir(startup_dir: &Path) -> Result<Option<PathBuf>> {
    let path = startup_dir.join(WINDOWS_STARTUP_SCRIPT_NAME);
    if path.exists() {
        fs::remove_file(&path)?;
        Ok(Some(path))
    } else {
        Ok(None)
    }
}

fn spawn_windows_service_daemon(bin_path: &Path, home: &Path, web_port: u16) -> Result<u32> {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    ensure_private_dir(home)?;
    let (log_out_path, log_err_path) = service_log_paths(home);
    let log_out = open_private_append_log(&log_out_path)?;
    let log_err = open_private_append_log(&log_err_path)?;

    let clean_bin = strip_windows_verbatim_prefix(&bin_path.display().to_string());
    let clean_home = strip_windows_verbatim_prefix(&home.display().to_string());
    let port_str = web_port.to_string();

    // Redirecting the child's stdio alone still lets Windows pass other inheritable
    // handles through CreateProcess. In particular, a caller capturing CLI output
    // would wait for EOF until the daemon quits. This short-lived service command
    // has no further users of the original handles in child processes.
    for handle in [
        std::io::stdin().as_raw_handle(),
        std::io::stdout().as_raw_handle(),
        std::io::stderr().as_raw_handle(),
    ] {
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            // SAFETY: the process owns these standard handles. Only the inherit
            // flag changes, leaving the installer's own streams open.
            unsafe {
                use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
    let child = Command::new(&clean_bin)
        .args([
            "up",
            "--web",
            "--web-port",
            &port_str,
            "--no-open",
            "--service",
        ])
        .env("ASLAN_HOME", &clean_home)
        .env("ASLAN_NO_OPEN", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_out))
        .stderr(Stdio::from(log_err))
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .with_context(|| format!("failed to launch background daemon {clean_bin}"))?;
    Ok(child.id())
}

pub fn prepare_user_service_install() {
    // Windows per-user Startup folder has no background service supervisor to unload first;
    // running daemon shutdown is handled via authenticated IPC in `stop_running_daemon`.
}

pub fn install_and_start_user_service(
    bin_path: &Path,
    home: &Path,
    web_port: u16,
) -> Result<ServiceInstallOutcome> {
    let startup_dir = windows_startup_dir()?;
    let script = install_user_service_in_dir(&startup_dir, bin_path, home, web_port)?;
    let _ = spawn_windows_service_daemon(bin_path, home, web_port)?;
    Ok(ServiceInstallOutcome {
        definition_path: script,
        mechanism: "Windows Startup",
    })
}

pub fn uninstall_user_service() -> Result<ServiceUninstallOutcome> {
    let startup_dir = windows_startup_dir()?;
    let removed_file = uninstall_user_service_in_dir(&startup_dir)?;
    Ok(ServiceUninstallOutcome {
        was_registered: removed_file.is_some(),
        removed_file,
        mechanism: "Windows Startup",
    })
}

pub fn service_registration_status() -> Result<ServiceRegistrationStatus> {
    let startup_dir = windows_startup_dir()?;
    let path = startup_dir.join(WINDOWS_STARTUP_SCRIPT_NAME);
    let installed = path.is_file();
    let detail = if installed {
        "installed (Windows Startup folder)".to_string()
    } else {
        "not installed (Windows Startup folder)".to_string()
    };
    Ok(ServiceRegistrationStatus {
        installed,
        definition_path: path,
        mechanism: "Windows Startup",
        detail,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::create_private_temp_dir;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{LocalFree, WAIT_TIMEOUT};
    use windows_sys::Win32::Security::Authorization::GetNamedSecurityInfoW;
    use windows_sys::Win32::Security::{
        AclSizeInformation, EqualSid, GetAce, GetAclInformation, GetSecurityDescriptorControl,
        ACL_SIZE_INFORMATION, INHERITED_ACE, PSECURITY_DESCRIPTOR, SE_DACL_PROTECTED,
    };

    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;

    fn assert_protected_current_user_dacl(path: &Path, is_dir: bool) {
        let current_sid = OwnedSid::current_user().unwrap();
        let wide = wide_null(path.as_os_str());
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let rc = unsafe {
            GetNamedSecurityInfoW(
                wide.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut dacl,
                std::ptr::null_mut(),
                &mut sd,
            )
        };
        assert_eq!(rc, ERROR_SUCCESS, "GetNamedSecurityInfoW failed");
        assert!(!sd.is_null());
        assert!(!dacl.is_null());

        struct SdGuard(PSECURITY_DESCRIPTOR);
        impl Drop for SdGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        let _ = LocalFree(self.0);
                    }
                }
            }
        }
        let _sd_guard = SdGuard(sd);

        let mut control: u16 = 0;
        let mut revision: u32 = 0;
        let ok = unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) };
        assert_ne!(ok, 0, "GetSecurityDescriptorControl failed");
        assert_ne!(
            control & SE_DACL_PROTECTED,
            0,
            "expected SE_DACL_PROTECTED on {}",
            path.display()
        );

        let mut size_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            GetAclInformation(
                dacl,
                (&mut size_info as *mut ACL_SIZE_INFORMATION).cast(),
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        };
        assert_ne!(ok, 0, "GetAclInformation failed");
        assert_eq!(
            size_info.AceCount,
            1,
            "expected exactly 1 ACE on {}",
            path.display()
        );

        let mut ace_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
        let ok = unsafe { GetAce(dacl, 0, &mut ace_ptr) };
        assert_ne!(ok, 0, "GetAce failed");
        let ace = unsafe { &*(ace_ptr as *const ACCESS_ALLOWED_ACE) };
        assert_eq!(ace.Header.AceType, ACCESS_ALLOWED_ACE_TYPE);
        assert_eq!(
            u32::from(ace.Header.AceFlags) & INHERITED_ACE,
            0,
            "ACE must be explicit, not inherited"
        );
        if is_dir {
            assert_eq!(
                u32::from(ace.Header.AceFlags) & PRIVATE_DIR_ACE_FLAGS,
                PRIVATE_DIR_ACE_FLAGS
            );
            assert_eq!(ace.Mask, PRIVATE_DIR_ACCESS);
        } else {
            assert_eq!(ace.Header.AceFlags, 0);
            assert_eq!(ace.Mask, PRIVATE_FILE_ACCESS);
        }

        let ace_sid = std::ptr::addr_of!(ace.SidStart) as PSID;
        assert_ne!(
            unsafe { EqualSid(ace_sid, current_sid.as_psid()) },
            0,
            "ACE SID must match current user"
        );
    }

    fn is_process_running(pid: u32) -> bool {
        let handle =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let _guard = HandleGuard(handle);
        unsafe { WaitForSingleObject(handle, 0) == WAIT_TIMEOUT }
    }

    #[test]
    fn private_dir_and_file_enforce_protected_current_user_dacl() {
        let dir = create_private_temp_dir("aslan-win-acl-test").unwrap();
        assert_protected_current_user_dacl(&dir, true);

        let secret = dir.join("secret.key");
        write_private_file(&secret, b"top-secret").unwrap();
        assert_protected_current_user_dacl(&secret, false);
        assert_eq!(fs::read(&secret).unwrap(), b"top-secret");

        write_private_file(&secret, b"rotated-secret").unwrap();
        assert_protected_current_user_dacl(&secret, false);
        assert_eq!(fs::read(&secret).unwrap(), b"rotated-secret");

        let plain = dir.join("plain.txt");
        fs::write(&plain, b"plain").unwrap();
        restrict_private_file(&plain).unwrap();
        assert_protected_current_user_dacl(&plain, false);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_service_install_and_uninstall_roundtrip() {
        let root = create_private_temp_dir("aslan-win-service-test").unwrap();
        let startup_dir = root.join("Startup");
        let home = root.join("home");
        let bin_v1 = root.join("O'Connor & Co").join("aslan.exe");
        let bin_v2 = root.join("v2").join("aslan.exe");

        let installed = install_user_service_in_dir(&startup_dir, &bin_v1, &home, 4311).unwrap();
        assert_eq!(installed, startup_dir.join(WINDOWS_STARTUP_SCRIPT_NAME));
        assert!(installed.is_file());
        assert_protected_current_user_dacl(&home, true);

        let content = fs::read_to_string(&installed).unwrap();
        assert!(content.contains("ASLAN_HOME="));
        assert!(content.contains("ASLAN_NO_OPEN=1"));
        assert!(content.contains("'--web','--web-port','4311','--no-open','--service'"));
        assert!(content.contains("-WindowStyle Hidden"));

        // Upgrade / idempotent reinstall replaces script atomically with new binary & port.
        let upgraded = install_user_service_in_dir(&startup_dir, &bin_v2, &home, 4399).unwrap();
        assert_eq!(upgraded, installed);
        let content_v2 = fs::read_to_string(&upgraded).unwrap();
        assert!(content_v2.contains("v2\\aslan.exe"));
        assert!(content_v2.contains("'--web-port','4399'"));

        let removed = uninstall_user_service_in_dir(&startup_dir).unwrap();
        assert_eq!(removed, Some(installed.clone()));
        assert!(!installed.exists());

        let removed_again = uninstall_user_service_in_dir(&startup_dir).unwrap();
        assert_eq!(removed_again, None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn kill_process_group_terminates_parent_and_descendant_tree() {
        let dir = create_private_temp_dir("aslan-win-tree-test").unwrap();
        let pid_file = dir.join("child.pid");
        // Use the same Node runtime as the adapter fixtures. The grandchild
        // reports its own PID once it is running, without starting two shells.
        let mut parent = Command::new("node")
            .args(["-e", r#"
                const child = require('node:child_process').spawn(process.execPath,
                    ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)", process.argv[1]],
                    { stdio: 'ignore' });
                child.on('exit', () => process.exit());
            "#])
            .arg(&pid_file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn parent Node process");

        let parent_pid = parent.id();
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut child_pid: Option<u32> = None;
        while Instant::now() < deadline {
            if let Ok(raw) = fs::read_to_string(&pid_file) {
                if let Ok(parsed) = raw.trim().parse::<u32>() {
                    if parsed > 4 {
                        child_pid = Some(parsed);
                        break;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        let Some(child_pid) = child_pid else {
            kill_process_group(parent_pid);
            let _ = parent.wait();
            let _ = fs::remove_dir_all(&dir);
            panic!("timed out waiting for child process to write its PID");
        };

        assert!(is_process_running(parent_pid), "parent should be running");
        assert!(is_process_running(child_pid), "child should be running");

        kill_process_group(parent_pid);
        let _ = parent.wait();

        let exit_deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < exit_deadline
            && (is_process_running(parent_pid) || is_process_running(child_pid))
        {
            std::thread::sleep(Duration::from_millis(50));
        }

        let parent_alive = is_process_running(parent_pid);
        let child_alive = is_process_running(child_pid);
        if child_alive {
            let _ = terminate_pids(&[child_pid]);
        }
        let _ = fs::remove_dir_all(&dir);

        assert!(!parent_alive, "parent process should be terminated");
        assert!(!child_alive, "descendant process should be terminated");
    }
}
