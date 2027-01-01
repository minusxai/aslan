//! Thin CLI entry point for `aslan` — delegates all business logic to focused core modules.

mod adapters;
mod control;
mod daemon;
mod demo;
mod mcp_stdio;
mod native_host;
mod pairing;
mod platform;
mod rpc;
mod store;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use serde_json::json;
use std::path::PathBuf;

use crate::adapters::{discover_all_providers, list_all_existing_threads};
use crate::daemon::{
    open_in_browser, run_daemon, send_daemon_ipc, stop_running_daemon,
    wait_for_control_panel_ready, DaemonOptions,
};
use crate::mcp_stdio::run_mcp_stdio;
use crate::native_host::{install_native_host, run_native_host, uninstall_native_host};
use crate::pairing::run_cli_pairing;
use crate::platform::{
    aslan_home, default_bridge_name, install_and_start_user_service,
    prepare_user_service_install, service_log_paths, service_registration_status,
    uninstall_user_service, DEFAULT_WEB_PORT,
};
use crate::store::{now_ms, StateStore, StoredExtScript};

const QUICK_START: &str = include_str!("../../../../docs/cli.txt");

#[derive(Parser)]
#[command(name = "aslan", version, about = "Lightweight local-agent bridge CLI & daemon",
    after_long_help = QUICK_START)]
struct Cli {
    /// Open the local Notes example in your browser (requires Node.js 22+)
    #[arg(long, exclusive = true)]
    demo: bool,
    /// Start the daemon with the local loopback Control Panel UI (`http://127.0.0.1:4311`)
    #[arg(long)]
    web: bool,
    /// Port for the local loopback Control Panel UI (used with --web)
    #[arg(long, default_value_t = DEFAULT_WEB_PORT)]
    web_port: u16,
    /// Do not open a browser window automatically when starting the Control Panel
    #[arg(long)]
    no_open: bool,
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Discover local providers and initialize ~/.aslan
    Init {
        /// Friendly name shown to consumers (defaults to hostname)
        #[arg(long)]
        name: Option<String>,
    },
    /// List discovered local providers and their isolation tiers
    Providers,
    /// Pair this machine with a remote or local web consumer URL
    Add {
        /// Consumer base URL (e.g. http://localhost:4310 or https://app.example.com)
        url: String,
        /// Optional custom bridge display name for this consumer
        #[arg(long)]
        name: Option<String>,
        /// Comma-separated allowed provider IDs (e.g. codex,claude,ollama)
        #[arg(long)]
        providers: Option<String>,
        /// Comma-separated allowed models (e.g. codex/gpt-5.4,claude/sonnet or *)
        #[arg(long)]
        models: Option<String>,
        /// Skip interactive prompts (defaults to safe `tools_only` providers)
        #[arg(long)]
        yes: bool,
        /// Allow pairing with non-loopback private LAN addresses
        #[arg(long)]
        allow_private_network: bool,
    },
    /// Run the single-instance Aslan daemon in the foreground
    Up {
        /// Also launch the local loopback Control Panel UI
        #[arg(long)]
        web: bool,
        /// Port for the local loopback Control Panel UI
        #[arg(long, default_value_t = DEFAULT_WEB_PORT)]
        web_port: u16,
        /// Do not open a browser window automatically when starting the Control Panel
        #[arg(long)]
        no_open: bool,
        /// Internal flag set by the installed OS user service (disables browser launch and suppresses secrets in logs)
        #[arg(long, hide = true)]
        service: bool,
    },
    /// Show live daemon and consumer connection status
    Status,
    /// List all paired consumer grants
    Consumers,
    /// Pause all active remote consumer connections without revoking keys
    Pause,
    /// Resume paused remote consumer connections
    Resume,
    /// Revoke a consumer grant by connection ID, origin, or app name
    Revoke { target: String },
    /// Manage generic Chrome extension user scripts & explicitly exposed local threads
    Ext {
        #[command(subcommand)]
        action: ExtAction,
    },
    /// Manage the native OS user background service (launchd / systemd --user / Windows startup)
    Service {
        #[command(subcommand)]
        action: ServiceAction,
    },
    /// Internal stdio MCP bridge spawned by Claude Code / ACP adapters
    #[command(hide = true)]
    McpStdio {
        #[arg(long)]
        socket: PathBuf,
    },
    /// Internal Chrome Native Messaging stdio host (`dev.aslan.bridge`)
    #[command(hide = true)]
    NativeHost {
        /// Chrome passes the calling extension origin as a positional argument.
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        _caller_args: Vec<String>,
    },
}

const EXT_ADD_LONG_HELP: &str = "\
In Chrome, open Aslan > Scripts > Review. Check the code, destination and sites,
then choose Approve & save. Changed scripts require a fresh review.

Script Runtime Globals (injected automatically into USER_SCRIPT world):
  aslan.scriptId                Unique ID of this script
  aslan.notify(event, payload)  Send a structured event to Aslan (returns Promise<{ok, eventRecord}>)
  aslan.buffer.push(item, max)  Append to per-script sessionStorage ring buffer
  aslan.buffer.get(limit)       Read recent buffered items
  aslan.buffer.clear()          Clear per-script buffer
  localPipe.onMessage(fn)       Subscribe to messages from the tab's loopback WS pipe
  localPipe.send(data)          Send JSON/text upstream over the tab's loopback WS pipe
  localPipe.status()            Query the tab's loopback WS pipe state

Optional Leading Header Directives (any order at top of script):
  // @runAt document_start | document_end | document_idle
  // @allFrames true            Also inject into matching iframes
  // @openTabs true             Also execute immediately on already-open matching tabs

Consumer Tools Exposed to Triggered Agents (when Allow consumer tools is enabled):
  browser_list_tabs             List open tabs after you allow tab listing
  browser_read_page             Read title, URL, and visible text on allowed sites
  browser_run_script            Review, edit and run JS once in a tab

Example:
  aslan ext add \\
    --id title-watch \\
    --name \"Title watcher\" \\
    --match \"https://example.com/*\" \\
    --thread <shared-chat-id> \\
    --auto-send \\
    --file ./watcher.js";

#[derive(Subcommand)]
enum ExtAction {
    /// List existing local threads available across discovered providers
    Threads {
        /// Output machine-readable JSON
        #[arg(long)]
        json: bool,
    },
    /// List registered browser companion user scripts
    List {
        /// Output machine-readable JSON
        #[arg(long)]
        json: bool,
    },
    /// Register or update a generic browser user script
    #[command(after_long_help = EXT_ADD_LONG_HELP)]
    Add {
        /// Stable script ID (updates existing script if reused; auto-generated if omitted)
        #[arg(long)]
        id: Option<String>,
        /// Human-friendly display name shown in the extension popup
        #[arg(long)]
        name: Option<String>,
        /// Chrome URL match pattern (repeatable, e.g. "https://example.com/*")
        #[arg(long = "match", required = true)]
        matches: Vec<String>,
        /// Target an explicitly exposed existing local thread ID (see `aslan ext allow-thread`)
        #[arg(long)]
        thread: Option<String>,
        /// Legacy provider option. Choose a shared chat with --thread instead.
        #[arg(long)]
        provider: Option<String>,
        /// Legacy model option. Choose a shared chat with --thread instead.
        #[arg(long)]
        model: Option<String>,
        /// Dispatch `aslan.notify()` events immediately without waiting for manual popup approval
        #[arg(long)]
        auto_send: bool,
        /// Chrome script execution world: USER_SCRIPT (default) or MAIN
        #[arg(long, default_value = "USER_SCRIPT")]
        world: String,
        /// Inline JavaScript source code (mutually exclusive with `--file`)
        #[arg(long)]
        code: Option<String>,
        /// Path to a JavaScript file to register (mutually exclusive with `--code`)
        #[arg(long)]
        file: Option<PathBuf>,
    },
    /// Remove a registered browser user script
    Remove {
        /// Script ID to remove
        id: String,
    },
    /// Enable a registered browser user script
    Enable {
        /// Script ID to enable
        id: String,
    },
    /// Disable a registered browser user script
    Disable {
        /// Script ID to disable
        id: String,
    },
    /// List recent notification events sent by browser user scripts
    Events {
        /// Output machine-readable JSON
        #[arg(long)]
        json: bool,
    },
    /// Register the Chrome Native Messaging host (`dev.aslan.bridge`) for auto-connect
    InstallHost {
        /// Chrome extension ID(s) to authorize (repeatable)
        #[arg(long = "ext-id", required = true)]
        ext_ids: Vec<String>,
    },
    /// Remove the Chrome Native Messaging host manifest
    UninstallHost,
    /// Explicitly expose an existing local thread to the browser companion (default-deny)
    AllowThread {
        /// Existing local thread ID to expose
        thread_id: String,
    },
    /// Revoke an existing local thread from the browser companion
    DisallowThread {
        /// Exposed thread ID to revoke
        thread_id: String,
    },
    /// List existing local threads currently exposed to the browser companion
    AllowedThreads {
        /// Output machine-readable JSON
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum ServiceAction {
    /// Install, enable, and start the native OS user service (launchd / systemd --user / Windows startup)
    Install {
        /// Port for the local loopback Control Panel UI & Chrome companion endpoint
        #[arg(long, default_value_t = DEFAULT_WEB_PORT)]
        web_port: u16,
        /// Do not open the Control Panel in a browser after starting the service
        #[arg(long)]
        no_open: bool,
    },
    /// Stop, disable, and remove the native OS user service
    Uninstall,
    /// Show whether the native OS user service is installed and running
    Status,
    /// Open the authenticated local Control Panel for the running service in your browser
    Open {
        /// Maximum seconds to wait for the running service and Control Panel to become ready
        #[arg(long, default_value_t = 10)]
        timeout_secs: u64,
        /// Print the authenticated private Control Panel URL to stdout
        #[arg(long)]
        print_url: bool,
        /// Verify readiness without launching a browser window
        #[arg(long)]
        no_open: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let home = aslan_home()?;

    if cli.demo {
        anyhow::ensure!(cli.command.is_none(), "--demo cannot be combined with a subcommand");
        return demo::run(&home);
    }

    if cli.web && cli.command.is_none() {
        let store = StateStore::open(&home)?;
        return run_daemon(
            store,
            DaemonOptions {
                web_port: Some(cli.web_port),
                open_browser: !cli.no_open,
                service_mode: false,
            },
        )
        .await;
    }

    let Some(cmd) = cli.command else {
        use clap::CommandFactory;
        Cli::command().print_help()?;
        println!();
        return Ok(());
    };

    match cmd {
        Commands::McpStdio { socket } => run_mcp_stdio(&socket).await,
        Commands::NativeHost { .. } => run_native_host(&home),
        Commands::Init { name } => cmd_init(&home, name).await,
        Commands::Providers => cmd_providers(true).await,
        Commands::Add {
            url,
            name,
            providers,
            models,
            yes,
            allow_private_network,
        } => run_cli_pairing(&home, &url, name, providers, models, yes, allow_private_network).await,
        Commands::Up {
            web,
            web_port,
            no_open,
            service,
        } => {
            let store = StateStore::open(&home)?;
            let port = if web || cli.web { Some(web_port) } else { None };
            run_daemon(
                store,
                DaemonOptions {
                    web_port: port,
                    open_browser: !(no_open || cli.no_open || service),
                    service_mode: service,
                },
            )
            .await
        }
        Commands::Status => cmd_status(&home).await,
        Commands::Consumers => cmd_consumers(&home),
        Commands::Pause => cmd_pause(&home, true).await,
        Commands::Resume => cmd_pause(&home, false).await,
        Commands::Revoke { target } => cmd_revoke(&home, &target).await,
        Commands::Ext { action } => cmd_ext(&home, action).await,
        Commands::Service { action } => cmd_service(&home, action, cli.no_open).await,
    }
}

async fn cmd_init(home: &std::path::Path, name: Option<String>) -> Result<()> {
    let store = StateStore::open(home)?;
    let bridge_name = name
        .or_else(|| store.get_config("bridge_name").ok().flatten())
        .unwrap_or_else(default_bridge_name);
    store.set_config("bridge_name", &bridge_name)?;
    let _ = store.ensure_local_companion_grant()?;

    println!("Initialized Aslan at {}", home.display());
    println!("Bridge name: {bridge_name}\n");
    cmd_providers(false).await?;
    println!("\n{}", QUICK_START.split("\n\n").next().unwrap_or_default());
    Ok(())
}

async fn cmd_providers(show_setup: bool) -> Result<()> {
    let found = discover_all_providers().await;
    if !found.iter().any(|p| p.ready && !p.info.models.is_empty()) {
        println!("No ready provider.");
        if show_setup {
            println!("Install and start Ollama from https://ollama.com/download");
            println!("Run ollama pull llama3.2 (about 2 GB), then aslan providers.");
        }
        if found.is_empty() {
            return Ok(());
        }
    }
    println!("{:<18} {:<10} {:<14} {}", "PROVIDER", "STATUS", "ISOLATION", "DETAIL");
    println!("{}", "-".repeat(84));
    for p in &found {
        let st = if p.ready { "ready" } else { "detected" };
        println!(
            "{:<18} {:<10} {:<14} {}",
            p.info.id,
            st,
            p.info.isolation_tier.as_str(),
            p.status_detail
        );
        if p.ready && !p.info.models.is_empty() {
            let total = p.info.models.len();
            let preview: Vec<&str> = p.info.models.iter().take(6).map(|m| m.id.as_str()).collect();
            let suffix = if total > 6 {
                format!(" (+{} more)", total - 6)
            } else {
                String::new()
            };
            println!("                   models ({total}): {}{suffix}", preview.join(", "));
        }
    }
    Ok(())
}

async fn cmd_status(home: &std::path::Path) -> Result<()> {
    if let Some(live) = send_daemon_ipc(home, &json!({ "op": "status" })).await {
        println!(
            "Aslan daemon: RUNNING (pid {}, home: {})",
            live.get("pid").and_then(|v| v.as_u64()).unwrap_or(0),
            home.display()
        );
        if let Some(web_url) = live.get("webUrl").and_then(|v| v.as_str()) {
            println!("Control Panel: {web_url} (open with `aslan service open`)");
        }
        if let Some(conns) = live.get("connections").and_then(|v| v.as_array()) {
            if conns.is_empty() {
                println!("No paired remote consumers.");
            } else {
                println!(
                    "\n{:<22} {:<24} {:<10} {:<10} {}",
                    "APP", "CONNECTION", "GRANT", "SOCKET", "ORIGIN"
                );
                println!("{}", "-".repeat(92));
                for c in conns {
                    println!(
                        "{:<22} {:<24} {:<10} {:<10} {}",
                        c.get("appName").and_then(|v| v.as_str()).unwrap_or("-"),
                        c.get("connectionId").and_then(|v| v.as_str()).unwrap_or("-"),
                        c.get("status").and_then(|v| v.as_str()).unwrap_or("-"),
                        if c.get("connected").and_then(|v| v.as_bool()).unwrap_or(false) {
                            "online"
                        } else {
                            "offline"
                        },
                        c.get("origin").and_then(|v| v.as_str()).unwrap_or("-"),
                    );
                }
            }
        }
        return Ok(());
    }
    println!("Aslan daemon: STOPPED (run `aslan up` or `aslan --web`).");
    cmd_consumers(home)
}

fn cmd_consumers(home: &std::path::Path) -> Result<()> {
    let store = StateStore::open(home)?;
    let grants = store.list_grants()?;
    if grants.is_empty() {
        println!("No paired consumers.");
        return Ok(());
    }
    println!(
        "{:<22} {:<24} {:<10} {:<14} {}",
        "APP", "CONNECTION", "STATUS", "ISOLATION", "PROVIDERS"
    );
    println!("{}", "-".repeat(94));
    for g in grants {
        println!(
            "{:<22} {:<24} {:<10} {:<14} {}",
            g.app_name,
            g.connection_id,
            g.status,
            g.max_isolation_tier.as_str(),
            g.allowed_providers.join(","),
        );
    }
    Ok(())
}

async fn cmd_pause(home: &std::path::Path, paused: bool) -> Result<()> {
    let store = StateStore::open(home)?;
    let n = store.set_all_paused(paused)?;
    let _ = send_daemon_ipc(home, &json!({ "op": "reconcile" })).await;
    println!(
        "{} {} consumer grant(s).",
        if paused { "Paused" } else { "Resumed" },
        n
    );
    Ok(())
}

async fn cmd_revoke(home: &std::path::Path, target: &str) -> Result<()> {
    let store = StateStore::open(home)?;
    match store.revoke_grant(target)? {
        Some(g) => {
            let _ = send_daemon_ipc(home, &json!({ "op": "reconcile" })).await;
            println!(
                "Revoked `{}` ({}) — generation bumped to {} and signing key wiped.",
                g.app_name, g.connection_id, g.grant_generation
            );
        }
        None => println!("No grant matched `{target}`."),
    }
    Ok(())
}

async fn cmd_ext(home: &std::path::Path, action: ExtAction) -> Result<()> {
    let store = StateStore::open(home)?;
    match action {
        ExtAction::Threads { json: as_json } => {
            let threads = list_all_existing_threads().await;
            let allowed = store.ext_allowed_threads()?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&threads)?);
                return Ok(());
            }
            if threads.is_empty() {
                println!("No active existing local threads found.");
                return Ok(());
            }
            println!(
                "{:<38} {:<8} {:<26} {:<16} {}",
                "THREAD ID", "EXPOSED", "TITLE", "PROVIDER", "MODEL"
            );
            println!("{}", "-".repeat(110));
            for t in threads {
                let exposed = if allowed.iter().any(|x| x == &t.id) {
                    "yes"
                } else {
                    "no"
                };
                let title: String = t.title.chars().filter(|c| !c.is_control()).take(24).collect();
                println!(
                    "{:<38} {:<8} {:<26} {:<16} {}",
                    t.id, exposed, title, t.provider_id, t.model
                );
            }
        }
        ExtAction::AllowThread { thread_id } => {
            let saved = store.allow_ext_thread(&thread_id)?;
            let _ = send_daemon_ipc(home, &json!({ "op": "threads_changed" })).await;
            println!(
                "Exposed thread `{thread_id}` to the browser companion ({} total exposed).",
                saved.len()
            );
        }
        ExtAction::DisallowThread { thread_id } => {
            let saved = store.disallow_ext_thread(&thread_id)?;
            let _ = send_daemon_ipc(home, &json!({ "op": "threads_changed" })).await;
            println!(
                "Revoked thread `{thread_id}` from the browser companion ({} remaining exposed).",
                saved.len()
            );
        }
        ExtAction::AllowedThreads { json: as_json } => {
            let allowed = store.ext_allowed_threads()?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&allowed)?);
                return Ok(());
            }
            if allowed.is_empty() {
                println!("No existing threads are exposed (default-deny).");
                println!("Expose one with: aslan ext allow-thread <thread-id>");
                return Ok(());
            }
            for id in allowed {
                println!("{id}");
            }
        }
        ExtAction::List { json: as_json } => {
            let scripts = store.list_ext_scripts()?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&scripts)?);
                return Ok(());
            }
            if scripts.is_empty() {
                println!("No browser user scripts registered.");
                return Ok(());
            }
            println!("{:<18} {:<8} {:<10} {:<28} {}", "ID", "STATE", "SEND", "MATCHES", "TARGET");
            println!("{}", "-".repeat(94));
            for s in scripts {
                let target = if !s.thread_id.is_empty() {
                    format!("thread:{}", s.thread_id)
                } else if !s.provider_id.is_empty() {
                    format!("{}/{}", s.provider_id, s.model)
                } else {
                    "unbound".into()
                };
                println!(
                    "{:<18} {:<8} {:<10} {:<28} {}",
                    s.id,
                    if s.enabled { "on" } else { "off" },
                    if s.auto_send { "auto" } else { "approve" },
                    s.matches.join(","),
                    target
                );
            }
        }
        ExtAction::Add {
            id,
            name,
            matches,
            thread,
            provider,
            model,
            auto_send,
            world,
            code,
            file,
        } => {
            let script_code = match (code, file) {
                (Some(c), _) => c,
                (None, Some(path)) => std::fs::read_to_string(&path)
                    .with_context(|| format!("failed to read script file {}", path.display()))?,
                (None, None) => anyhow::bail!("Provide either --code <js> or --file <path>."),
            };
            let script_id = id.unwrap_or_else(|| {
                format!("scr_{}", &uuid::Uuid::new_v4().simple().to_string()[..10])
            });
            let script_name = name.unwrap_or_else(|| script_id.clone());
            if thread.as_deref().unwrap_or("").trim().is_empty()
                && (auto_send || provider.is_some() || model.is_some())
            {
                anyhow::bail!("To send events to an AI, share a chat in Chats for Chrome and use --thread <chat-id> instead of --provider or --model.");
            }
            let (target_kind, thread_id, provider_id, model_id) = if let Some(tid) = thread {
                ("existing".to_string(), tid, String::new(), String::new())
            } else {
                (
                    "aslan".to_string(),
                    String::new(),
                    provider.unwrap_or_default(),
                    model.unwrap_or_default(),
                )
            };
            let world_norm = if world.eq_ignore_ascii_case("MAIN") {
                "MAIN".to_string()
            } else {
                "USER_SCRIPT".to_string()
            };
            let saved = store.upsert_ext_script(&StoredExtScript {
                id: script_id,
                name: script_name,
                matches,
                world: world_norm,
                code: script_code,
                enabled: true,
                auto_send,
                target_kind,
                thread_id,
                provider_id,
                model: model_id,
                created_at: now_ms(),
                updated_at: now_ms(),
            })?;
            println!(
                "Registered browser script `{}` ({}) — rev {}.",
                saved.id,
                saved.name,
                store.ext_scripts_revision()?
            );
        }
        ExtAction::Remove { id } => {
            if store.delete_ext_script(&id)? {
                println!("Removed browser script `{id}`.");
            } else {
                println!("No browser script found with id `{id}`.");
            }
        }
        ExtAction::Enable { id } => {
            if store.toggle_ext_script(&id, Some(true), None)?.is_some() {
                println!("Enabled browser script `{id}`.");
            } else {
                println!("No browser script found with id `{id}`.");
            }
        }
        ExtAction::Disable { id } => {
            if store.toggle_ext_script(&id, Some(false), None)?.is_some() {
                println!("Disabled browser script `{id}`.");
            } else {
                println!("No browser script found with id `{id}`.");
            }
        }
        ExtAction::Events { json: as_json } => {
            let events = store.list_ext_events(30)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&events)?);
                return Ok(());
            }
            if events.is_empty() {
                println!("No browser script notification events yet.");
                return Ok(());
            }
            for ev in events {
                println!("[{}] {} ({}) · {} · {}", ev.status, ev.script_name, ev.event, ev.id, ev.url);
                if !ev.error.is_empty() {
                    println!("    error: {}", ev.error);
                }
            }
        }
        ExtAction::InstallHost { ext_ids } => {
            let exe = std::env::current_exe().context("cannot determine aslan binary path")?;
            let installed = install_native_host(&exe, &ext_ids)?;
            store.install_native_credential()?;
            let _ = send_daemon_ipc(home, &json!({ "op": "threads_changed" })).await;
            println!(
                "Installed Chrome Native Messaging host `{}` for extension ID(s): {}",
                crate::native_host::NATIVE_HOST_NAME,
                ext_ids.join(", ")
            );
            for p in installed {
                println!("  {}", p.display());
            }
        }
        ExtAction::UninstallHost => {
            store.revoke_chrome("native")?;
            let _ = send_daemon_ipc(home, &json!({ "op": "threads_changed" })).await;
            let removed = uninstall_native_host()?;
            if removed == 0 {
                println!("No Native Messaging host manifests were installed.");
            } else {
                println!("Removed {removed} Native Messaging host manifest(s).");
            }
        }
    }
    Ok(())
}

fn read_stderr_tail(home: &std::path::Path) -> Option<String> {
    let (_, err_path) = service_log_paths(home);
    let raw = std::fs::read_to_string(err_path).ok()?;
    let lines: Vec<&str> = raw.lines().rev().take(5).collect();
    if lines.is_empty() {
        return None;
    }
    let tail: String = lines.into_iter().rev().collect::<Vec<_>>().join(" | ");
    let trimmed = tail.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

async fn cmd_service(
    home: &std::path::Path,
    action: ServiceAction,
    cli_no_open: bool,
) -> Result<()> {
    match action {
        ServiceAction::Install { web_port, no_open } => {
            let exe = std::env::current_exe().context("cannot determine aslan binary path")?;
            prepare_user_service_install();
            let _ = stop_running_daemon(home, std::time::Duration::from_secs(5)).await?;
            let outcome = install_and_start_user_service(&exe, home, web_port)?;
            let ready = wait_for_control_panel_ready(home, std::time::Duration::from_secs(15))
                .await
                .map_err(|err| {
                    if let Some(tail) = read_stderr_tail(home) {
                        anyhow::anyhow!(
                            "Installed user service ({}) at {}, but startup verification failed: {err} (stderr: {tail})",
                            outcome.mechanism,
                            outcome.definition_path.display()
                        )
                    } else {
                        anyhow::anyhow!(
                            "Installed user service ({}) at {}, but startup verification failed: {err}",
                            outcome.mechanism,
                            outcome.definition_path.display()
                        )
                    }
                })?;
            println!(
                "Installed and started Aslan user service ({}) at {}",
                outcome.mechanism,
                outcome.definition_path.display()
            );
            match ready.pid {
                Some(pid) => println!(
                    "Aslan daemon is running (pid {pid}) with Control Panel at {}.",
                    ready.base_url
                ),
                None => println!(
                    "Aslan daemon is running with Control Panel at {}.",
                    ready.base_url
                ),
            }
            let skip_open = no_open || cli_no_open || std::env::var_os("ASLAN_NO_OPEN").is_some();
            if !skip_open {
                match open_in_browser(&ready.authenticated_url) {
                    Ok(()) => println!("Opened Aslan Control Panel at {}.", ready.base_url),
                    Err(err) => println!(
                        "Could not open browser automatically ({err}). Run `aslan service open` to open the Control Panel."
                    ),
                }
            }
            println!("Run `aslan service open` anytime to reopen the Control Panel.");
        }
        ServiceAction::Uninstall => {
            let outcome = uninstall_user_service()?;
            let stopped_daemon =
                stop_running_daemon(home, std::time::Duration::from_secs(5)).await?;
            if let Some(path) = outcome.removed_file {
                println!(
                    "Uninstalled Aslan user service ({}) and removed {}",
                    outcome.mechanism,
                    path.display()
                );
                if stopped_daemon {
                    println!("Stopped running Aslan daemon.");
                }
            } else if outcome.was_registered {
                println!(
                    "Disabled and stopped Aslan user service ({}).",
                    outcome.mechanism
                );
            } else if stopped_daemon {
                println!("No installed service file found; stopped running Aslan daemon.");
            } else {
                println!("No installed service file found.");
            }
        }
        ServiceAction::Status => {
            match service_registration_status() {
                Ok(reg) => println!(
                    "Aslan user service: {} ({})",
                    reg.detail,
                    reg.definition_path.display()
                ),
                Err(err) => println!("Aslan user service: unknown ({err})"),
            }
            cmd_status(home).await?;
        }
        ServiceAction::Open {
            timeout_secs,
            print_url,
            no_open,
        } => {
            let ready = wait_for_control_panel_ready(
                home,
                std::time::Duration::from_secs(timeout_secs.max(1)),
            )
            .await?;
            if print_url {
                println!("{}", ready.authenticated_url);
            }
            let skip_open = no_open || cli_no_open || std::env::var_os("ASLAN_NO_OPEN").is_some();
            if !skip_open {
                open_in_browser(&ready.authenticated_url).with_context(|| {
                    "could not open browser automatically (run `aslan service open --print-url` to print the private URL)"
                })?;
                if !print_url {
                    println!("Opened Aslan Control Panel at {}", ready.base_url);
                }
            } else if !print_url {
                println!("Aslan Control Panel is ready at {}", ready.base_url);
            }
        }
    }
    Ok(())
}
