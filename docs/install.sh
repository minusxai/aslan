#!/bin/sh
# Install Aslan for the current user. No sudo or shell profile changes.
set -eu
install_aslan() (
  version=v0.1.7
  platform=$(uname -s)-$(uname -m)
  case "$platform" in
    Darwin-arm64|Darwin-x86_64|Linux-x86_64|Linux-aarch64) ;;
    *) echo "Aslan has no binary for $platform. See https://github.com/minusxai/aslan" >&2; exit 1 ;;
  esac
  asset=aslan-$platform.tar.gz
  url=https://github.com/minusxai/aslan/releases/download/$version
  bin="$HOME/.local/bin"
  root="$HOME/Aslan"
  mkdir -p "$bin" "$root"
  tmp=$(mktemp -d "$root/.install.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  cd "$tmp"
  echo "Downloading Aslan $version for ${platform}..."
  curl -fsSL --retry 2 --connect-timeout 15 --speed-limit 1 --speed-time 30 --proto '=https' --proto-redir '=https' "$url/$asset" -o "$asset"
  echo "Checking the download..."
  curl -fsSL --retry 2 --connect-timeout 15 --speed-limit 1 --speed-time 30 --proto '=https' --proto-redir '=https' "$url/SHA256SUMS" -o sums
  awk -v file="$asset" '{ name = $2; sub(/^\*/, "", name); if (name == file) print $1 "  " file }' sums > check
  if [ ! -s check ]; then
    echo "Checksum for $asset was not found in SHA256SUMS." >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null; then
    sha256sum -c check
  else
    shasum -a 256 -c check
  fi
  tar -xzf "$asset"
  if [ ! -f aslan ] || [ -L aslan ] || [ ! -f LICENSE ] || [ -L LICENSE ]; then
    echo "Downloaded archive $asset is missing aslan or LICENSE." >&2
    exit 1
  fi
  ./aslan --help >/dev/null
  dest="$root/$version-$platform"
  mkdir bundle
  mv aslan LICENSE bundle/
  if [ -e "$dest" ]; then
    diff -qr bundle "$dest" || { echo "Existing $dest differs. Move it aside first." >&2; exit 1; }
  else
    mv bundle "$dest"
  fi
  if [ -e "$bin/aslan" ] || [ -L "$bin/aslan" ]; then
    case "$(readlink "$bin/aslan" || true)" in
      "$root"/v*/aslan) ;;
      *) echo "Existing $bin/aslan left unchanged. Move it aside and rerun to switch." >&2; exit 1 ;;
    esac
  fi
  ln -sfn "$dest/aslan" "$bin/aslan"
  cd "$HOME"
  rm -rf "$tmp"
  echo "Aslan $version is installed at $bin/aslan."
  echo "Starting Aslan and enabling automatic startup at sign-in..."
  status=0
  "$bin/aslan" service install </dev/null || status=$?
  if [ "$status" -ne 0 ]; then
    echo "" >&2
    echo "Aslan $version is installed at $bin/aslan, but automatic startup could not be enabled (service install exited with status $status)." >&2
    case "$platform" in
      Darwin-*)
        echo "Automatic startup on macOS requires a signed-in desktop session (launchd LaunchAgents)." >&2
        ;;
      Linux-*)
        echo "Automatic startup on Linux requires an active systemd user session (systemctl --user)." >&2
        ;;
    esac
    echo "To start Aslan in the foreground and open the control panel, run:" >&2
    echo '  ~/.local/bin/aslan --web' >&2
    echo "To retry automatic startup once your user session is available, run:" >&2
    echo '  ~/.local/bin/aslan service install' >&2
    exit "$status"
  fi
  echo "Aslan is running. Reopen the control panel anytime with:"
  echo '  ~/.local/bin/aslan service open'
  echo "To stop Aslan and disable automatic startup at sign-in, run:"
  echo '  ~/.local/bin/aslan service uninstall'
)
install_aslan
