//! Materialize the embedded demo in a private directory and hand off to Node.
use crate::platform::ensure_private_dir;
use anyhow::{Context, Result};
use std::{
    fs, os::unix::fs::DirBuilderExt, os::unix::process::CommandExt, path::Path, process::Command,
};

pub fn run(home: &Path) -> Result<()> {
    ensure_private_dir(home)?;
    let dir = std::env::temp_dir().join(format!("aslan-demo-{}", uuid::Uuid::new_v4()));
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let result = (|| {
        let src = dir.join("src");
        fs::create_dir(&src)?;
        let entry = src.join("demo.mjs");
        fs::write(
            &entry,
            include_bytes!(concat!(env!("OUT_DIR"), "/demo.mjs")),
        )?;
        // Preserve terminal signals and process identity. Node owns cleanup on success.
        let error = Command::new("node")
            .arg(entry)
            .arg("--demo")
            .env_remove("ASLAN_ORIGIN")
            .env("ASLAN_HOME_STATE_FILE", home.join("notes-state.json"))
            .exec();
        Err(error).context("aslan --demo requires Node.js 22+ on PATH")
    })();
    let _ = fs::remove_dir_all(dir);
    result
}
