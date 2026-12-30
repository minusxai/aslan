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
        let public = dir.join("public");
        fs::create_dir(&src)?;
        fs::create_dir(&public)?;
        let entry = src.join("demo.mjs");
        fs::write(
            &entry,
            include_bytes!(concat!(env!("OUT_DIR"), "/demo.mjs")),
        )?;
        macro_rules! asset {
            ($name:literal) => {
                fs::write(
                    public.join($name),
                    include_bytes!(concat!("../../../../apps/home/public/", $name)),
                )?;
            };
        }
        asset!("demo.html");
        asset!("theme.css");
        asset!("styles.css");
        asset!("app.js");
        asset!("copy.js");
        asset!("aslan.svg");
        asset!("dm-sans.woff2");
        asset!("dm-sans-license.txt");

        // Preserve terminal signals and process identity. Node owns cleanup on success.
        let error = Command::new("node")
            .arg(entry)
            .arg("--demo")
            .env_remove("ASLAN_ORIGIN")
            .env("ASLAN_HOME_STATE_FILE", home.join("demo-state.json"))
            .exec();
        Err(error).context("aslan --demo requires Node.js 22+ on PATH")
    })();
    let _ = fs::remove_dir_all(dir);
    result
}
