// Bundle the same server and consumer SDK used by the development playground.
use std::{env, process::Command};

fn main() {
    for input in [
        "build.rs",
        "../../scripts/bundle-demo.mjs",
        "../../scripts/demo-entry.mjs",
        "../../consumer/src",
        "../../../apps/home/src",
        "../../../pnpm-lock.yaml",
    ] {
        println!("cargo:rerun-if-changed={input}");
    }
    let status = Command::new("node")
        .arg("../../scripts/bundle-demo.mjs")
        .arg(env::var_os("OUT_DIR").unwrap())
        .status()
        .expect("Install Node.js 22+ and run pnpm install before building Aslan");
    assert!(
        status.success(),
        "Could not bundle the demo. Run pnpm install at the repository root."
    );
}
