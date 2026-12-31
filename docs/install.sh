#!/bin/sh
# Install Aslan for the current user. No sudo or shell profile changes.
set -eu
install_aslan() (
  version=v0.1.4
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
  awk -v file="$asset" '$2 == file { print $1 "  " file }' sums > check
  if command -v sha256sum >/dev/null; then
    sha256sum -c check
  else
    shasum -a 256 -c check
  fi
  tar -xzf "$asset"
  ./aslan --help >/dev/null
  dest="$root/$version-$platform"
  mkdir bundle
  mv aslan extension LICENSE bundle/
  if [ -e "$dest" ]; then
    diff -qr bundle "$dest" || { echo "Existing $dest differs. Move it aside first." >&2; exit 1; }
  else
    mv bundle "$dest"
  fi
  if [ -e "$root/extension" ] && [ ! -L "$root/extension" ]; then
    echo "Move the existing $root/extension aside first." >&2; exit 1
  fi
  if [ -e "$bin/aslan" ] || [ -L "$bin/aslan" ]; then
    case "$(readlink "$bin/aslan" || true)" in
      "$root"/v*/aslan) ;;
      *) echo "Existing $bin/aslan left unchanged. Move it aside and rerun to switch." >&2; exit 1 ;;
    esac
  fi
  ln -sfn "$dest/aslan" "$bin/aslan"
  ln -sfn "$dest/extension" "$root/extension"
  echo "Installed Aslan in $bin. Load $root/extension in Chrome."
  case ":$PATH:" in
    *":$bin:"*) ;;
    *) echo 'Run this in your terminal and add it to your shell profile for future sessions:'
       echo 'export PATH="$HOME/.local/bin:$PATH"' ;;
  esac
  echo "Next, run aslan init"
)
install_aslan
