#!/bin/sh
# Ogma standalone installer. No sudo, package manager, or existing Node required.
# curl -fsSL https://github.com/shqingda/ogma-releases/releases/latest/download/install.sh | sh
set -eu
main() {
  base=${OGMA_DOWNLOAD_BASE:-https://github.com/shqingda/ogma-releases/releases/latest/download}
  base=${base%/}
  install_dir=${OGMA_INSTALL_DIR:-"$HOME/.local/share/ogma"}
  bin_dir=${OGMA_BIN_DIR:-"$HOME/.local/bin"}
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin-arm64 ;;
    *) echo 'This release supports macOS Apple Silicon only.' >&2; exit 1 ;;
  esac
  for tool in curl tar shasum lockf; do
    command -v "$tool" >/dev/null 2>&1 || { echo "Missing required tool: $tool" >&2; exit 1; }
  done
  owned_link() {
    dest=$(readlink "$1" 2>/dev/null || true)
    [ "$dest" = "$install_dir/current/bin/ogma" ]
  }
  claim() {
    link=$bin_dir/$1
    if [ -e "$link" ] || [ -L "$link" ]; then
      owned_link "$link" || { echo "Refusing to replace an unrelated command: $link" >&2; exit 1; }
    fi
  }
  umask 077
  mkdir -p "$install_dir/releases" "$bin_dir"
  exec 9>>"$install_dir/.install.lock"
  lockf -s -t 0 9 || { echo 'Another Ogma installation is running; retry when it finishes.' >&2; exit 1; }
  claim ogma
  claim og
  staging=$(mktemp -d "$install_dir/.install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  trap 'exit 1' HUP INT TERM
  printf 'Checking latest Ogma release…\n'
  curl -fsSL --retry 3 "$base/latest-$platform.txt" -o "$staging/manifest"
  read -r release checksum asset < "$staging/manifest"
  case "$release" in ''|.*|*[!a-zA-Z0-9.-]*) echo 'Invalid release identifier' >&2; exit 1 ;; esac
  case "$checksum" in ''|*[!a-f0-9]*) echo 'Invalid checksum' >&2; exit 1 ;; esac
  [ "${#checksum}" -eq 64 ] || { echo 'Invalid checksum' >&2; exit 1; }
  case "$asset" in "ogma-$release-$platform.tar.gz") ;; *) echo 'Invalid archive name' >&2; exit 1 ;; esac
  previous=$(readlink "$install_dir/current" 2>/dev/null || true)
  if [ "$previous" = "$install_dir/releases/$release" ] && [ -x "$previous/bin/ogma" ]; then
    printf 'Ogma %s is already installed.\n' "$release"
  else
    printf 'Downloading Ogma %s…\n' "$release"
    curl -fL --progress-bar --retry 3 "$base/$asset" -o "$staging/package.tar.gz"
    printf 'Verifying download…\n'
    actual=$(shasum -a 256 "$staging/package.tar.gz")
    [ "${actual%% *}" = "$checksum" ] || { echo 'Download checksum mismatch; installation unchanged.' >&2; exit 1; }
    printf 'Extracting package…\n'
    mkdir "$staging/package"
    tar -xzf "$staging/package.tar.gz" -C "$staging/package"
    # Remove Gatekeeper quarantine copied from the download, if any.
    xattr -dr com.apple.quarantine "$staging/package" 2>/dev/null || true
    reported=$("$staging/package/bin/ogma" --version)
    [ "$reported" = "ogma $release" ] || { echo "Packaged launcher did not report ogma $release" >&2; exit 1; }
    destination="$install_dir/releases/$release"
    rm -rf "$destination"
    mv "$staging/package" "$destination"
  fi
  destination="$install_dir/releases/$release"
  printf 'Activating installed version…\n'
  "$destination/runtime/bin/node" -e 'const fs=require("node:fs"),path=require("node:path");const [dir,tmp,bin,base]=process.argv.slice(1);fs.writeFileSync(tmp,JSON.stringify({binDir:path.resolve(bin),base}),{mode:0o600});fs.renameSync(tmp,path.join(dir,"install.json"))' "$install_dir" "$staging/install.json" "$bin_dir" "${OGMA_DOWNLOAD_BASE:-}"
  # rename(2) atomically replaces a symlink and refuses a real directory.
  activate_link() {
    ln -s "$1" "$staging/$2"
    "$destination/runtime/bin/node" -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$staging/$2" "$install_dir/$2"
  }
  activate_link "$destination" current
  if [ -n "$previous" ] && [ "$previous" != "$destination" ] && [ -x "$previous/bin/ogma" ]; then
    activate_link "$previous" previous
  fi
  ln -sfn "$install_dir/current/bin/ogma" "$bin_dir/ogma"
  ln -sfn "$install_dir/current/bin/ogma" "$bin_dir/og"
  # Keep the active and the previous release for rollback; remove older ones.
  if [ "$previous" != "$destination" ]; then
    rollback=$(readlink "$install_dir/previous" 2>/dev/null || true)
    for old in "$install_dir"/releases/*; do
      [ -d "$old" ] || continue
      [ "$old" = "$destination" ] || [ "$old" = "$rollback" ] || rm -rf "$old"
    done
  fi
  if [ "${OGMA_NO_MODIFY_PATH:-0}" != 1 ] && [ "$bin_dir" = "$HOME/.local/bin" ]; then
    case ":$PATH:" in
      *":$bin_dir:"*) ;;
      *)
        for profile in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
          [ -f "$profile" ] || [ "$profile" = "$HOME/.zshrc" ] || continue
          grep -Fq '# Ogma CLI' "$profile" 2>/dev/null ||
            printf '\n# Ogma CLI\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$profile"
        done
        ;;
    esac
  fi
  printf '\nOgma %s installed. Run: ogma (or og)\n' "$release"
  case ":$PATH:" in *":$bin_dir:"*) ;; *) printf 'Open a new terminal first, or run: %s/ogma\n' "$bin_dir" ;; esac
  printf 'Update later with: ogma update\n'
  # ripgrep is not bundled; project search and @ file completion need it.
  if ! command -v rg >/dev/null 2>&1; then
    if command -v brew >/dev/null 2>&1; then
      printf '\nOgma needs ripgrep (rg) for project search. Install it with: brew install ripgrep\n'
    else
      printf '\nOgma needs ripgrep (rg) for project search. Install Homebrew from https://brew.sh, then run: brew install ripgrep\n'
    fi
  fi
}
main "$@"
