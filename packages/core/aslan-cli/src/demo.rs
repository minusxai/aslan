//! Materialize the embedded demo in a private directory and hand off to Node.
use crate::platform::ensure_private_dir;
use anyhow::{Context, Result};
use std::{fs, path::{Path, PathBuf}, process::Command};

fn create_demo_dir() -> Result<PathBuf> {
    // Keep the exact `aslan-demo-<uuid-v4>` name expected by `demo-entry.mjs`.
    let dir = std::env::temp_dir().join(format!("aslan-demo-{}", uuid::Uuid::new_v4()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(&dir)?;
        ensure_private_dir(&dir)?;
    }
    Ok(dir)
}

pub fn run(home: &Path) -> Result<()> {
    ensure_private_dir(home)?;
    let dir = create_demo_dir()?;
    let result: Result<Option<i32>> = (|| {
        let src = dir.join("src");
        fs::create_dir(&src)?;
        let entry = src.join("demo.mjs");
        fs::write(
            &entry,
            include_bytes!(concat!(env!("OUT_DIR"), "/demo.mjs")),
        )?;
        let mut cmd = Command::new("node");
        cmd.arg(entry)
            .arg("--demo")
            .env_remove("ASLAN_ORIGIN")
            .env("ASLAN_HOME_STATE_FILE", home.join("notes-state.json"));
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Preserve terminal signals and process identity. Node owns cleanup on success.
            let error = cmd.exec();
            Err(error).context("aslan --demo requires Node.js 22+ on PATH")
        }
        #[cfg(not(unix))]
        {
            let status = cmd
                .status()
                .context("aslan --demo requires Node.js 22+ on PATH")?;
            if status.success() {
                Ok(None)
            } else {
                Ok(Some(status.code().unwrap_or(1)))
            }
        }
    })();
    let _ = fs::remove_dir_all(&dir);
    if let Some(code) = result? {
        std::process::exit(code);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_dir_matches_entry_script_naming_contract() {
        let dir = create_demo_dir().unwrap();
        let name = dir.file_name().unwrap().to_str().unwrap();
        let uuid_part = name.strip_prefix("aslan-demo-").expect("aslan-demo- prefix");
        assert_eq!(uuid_part.len(), 36);
        assert!(uuid_part
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-'));
        fs::remove_dir_all(&dir).unwrap();
    }
}
