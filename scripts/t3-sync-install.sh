#!/usr/bin/env bash
set -euo pipefail

resolve_script_dir() {
  local src="${BASH_SOURCE[0]}"
  local resolved
  resolved="$(readlink -f "$src" 2>/dev/null || python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$src")"
  dirname "$resolved"
}

SCRIPT_DIR="$(resolve_script_dir)"
REPO_DIR="${T3CODE_REPO_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
FEATURE_BRANCH="${T3CODE_FEATURE_BRANCH:-feat/android-compose-preview}"
UPSTREAM_REMOTE="upstream"
UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"
INSTALLED_APP="/Applications/T3 Code (Beta).app"
BUILT_APP="$REPO_DIR/release/mac-arm64/T3 Code (Beta).app"
BACKUP_DIR="$HOME/.t3-backup"
ELECTRON_MIRROR_DEFAULT="https://npmmirror.com/mirrors/electron/"

MODE="full" # full | check | build-only | install-only | rollback
TARGET_TAG=""
SKIP_TESTS=0
DELAY_SECONDS=0

usage() {
  cat <<'EOF'
Usage: t3-sync-install [options]

Sync official T3 Code releases from upstream while keeping local Android Preview features,
rebuild macOS arm64 desktop app, and safely install into /Applications/T3 Code (Beta).app.

Options:
  --check           Check latest upstream release vs current branch & installed app (read-only)
  --build-only      Fetch, rebase, test, and build .app without touching /Applications
  --install-only    Install already-built release/mac-arm64/T3 Code (Beta).app into /Applications
  --rollback        Restore the newest official signed backup from ~/.t3-backup/
  --tag <vX.Y.Z>    Pin a specific upstream tag instead of the latest stable release
  --skip-tests      Skip unit test verification before packaging
  --delay <secs>    Wait N seconds before quitting running T3 Code during install
  -h, --help        Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    --build-only) MODE="build-only"; shift ;;
    --install-only) MODE="install-only"; shift ;;
    --rollback) MODE="rollback"; shift ;;
    --tag) TARGET_TAG="${2:-}"; shift 2 ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    --delay) DELAY_SECONDS="${2:-0}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

mkdir -p "$BACKUP_DIR"

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

if [[ -f "$HOME/.config/vite-plus/env" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/.config/vite-plus/env"
fi

log() {
  printf '[t3-sync-install %s] %s\n' "$(date '+%H:%M:%S')" "$*"
}

die() {
  log "ERROR: $*" >&2
  exit 1
}

read_app_meta() {
  local app_path="$1"
  if [[ ! -d "$app_path" ]]; then
    echo "missing||"
    return
  fi
  local ver team commit
  ver="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app_path/Contents/Info.plist" 2>/dev/null || echo unknown)"
  team="$(codesign -dv "$app_path" 2>&1 | awk -F= '/^TeamIdentifier=/{print $2; exit}' || echo unknown)"
  commit="$(node -e '
    const fs = require("fs");
    try {
      const fd = fs.openSync(process.argv[1], "r");
      const sizeBuf = Buffer.alloc(16);
      fs.readSync(fd, sizeBuf, 0, 16, 0);
      const headerSize = sizeBuf.readUInt32LE(12);
      const headerBuf = Buffer.alloc(headerSize);
      fs.readSync(fd, headerBuf, 0, headerSize, 16);
      const header = JSON.parse(headerBuf.toString("utf8"));
      const pkgMeta = header.files["package.json"];
      const baseOffset = 8 + sizeBuf.readUInt32LE(4);
      const pkgBuf = Buffer.alloc(pkgMeta.size);
      fs.readSync(fd, pkgBuf, 0, pkgMeta.size, baseOffset + Number(pkgMeta.offset));
      fs.closeSync(fd);
      const pkg = JSON.parse(pkgBuf.toString("utf8"));
      process.stdout.write(pkg.t3codeCommitHash || "");
    } catch {}
  ' "$app_path/Contents/Resources/app.asar" 2>/dev/null || true)"
  echo "${ver}|${team}|${commit}"
}

ensure_upstream_remote() {
  if ! git -C "$REPO_DIR" remote get-url "$UPSTREAM_REMOTE" >/dev/null 2>&1; then
    git -C "$REPO_DIR" remote add "$UPSTREAM_REMOTE" "$UPSTREAM_URL"
  fi
}

resolve_latest_stable_tag() {
  git -C "$REPO_DIR" ls-remote --tags --refs "$UPSTREAM_REMOTE" 'refs/tags/v*' \
    | awk '{print $2}' \
    | sed 's#^refs/tags/##' \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' \
    | sort -V \
    | tail -n 1
}

is_t3_running() {
  ps -axo comm= | grep -Eq '/Contents/MacOS/T3 Code \(Beta\)$'
}

quit_t3_gracefully() {
  if ! is_t3_running; then
    return 0
  fi
  log "Requesting T3 Code (Beta) to quit gracefully..."
  osascript -e 'tell application "T3 Code (Beta)" to quit' >/dev/null 2>&1 || true
  local waited=0
  while is_t3_running; do
    sleep 0.5
    waited=$((waited + 1))
    if [[ "$waited" -ge 40 ]]; then
      die "T3 Code (Beta) did not exit within 20s; aborted before modifying /Applications."
    fi
  done
  # Brief pause so SQLite WAL / file locks finish flushing
  sleep 1
}

ensure_t3_connect_env() {
  if [[ -f "$REPO_DIR/.env" || -f "$REPO_DIR/.env.local" ]]; then
    return 0
  fi
  if [[ -n "${T3CODE_CLERK_PUBLISHABLE_KEY:-}" && -n "${T3CODE_CLERK_JWT_TEMPLATE:-}" && -n "${T3CODE_RELAY_URL:-}" ]]; then
    return 0
  fi
  if [[ -f "$REPO_DIR/.env.example" ]]; then
    log "No .env/.env.local found; copying .env.example -> .env to enable T3 Connect..."
    cp "$REPO_DIR/.env.example" "$REPO_DIR/.env"
  else
    log "WARNING: Neither .env nor .env.example found; build will omit T3 Connect public configuration."
  fi
}

install_app_bundle() {
  local source_app="$1"
  [[ -x "$source_app/Contents/MacOS/T3 Code (Beta)" ]] || die "Built app missing or incomplete at $source_app"

  if [[ "$DELAY_SECONDS" -gt 0 ]]; then
    log "Waiting ${DELAY_SECONDS}s before quitting T3 Code..."
    sleep "$DELAY_SECONDS"
  fi

  local installed_meta installed_ver installed_team backup_target
  installed_meta="$(read_app_meta "$INSTALLED_APP")"
  IFS='|' read -r installed_ver installed_team _ <<< "$installed_meta"

  quit_t3_gracefully

  if [[ -d "$INSTALLED_APP" ]]; then
    if [[ "$installed_team" == "ARK85ZXQ4Z" ]]; then
      backup_target="$BACKUP_DIR/T3 Code (Beta).official-${installed_ver}.app"
    else
      backup_target="$BACKUP_DIR/T3 Code (Beta).previous.app"
    fi
    log "Backing up existing $INSTALLED_APP -> $backup_target"
    rm -rf "$backup_target"
    mv "$INSTALLED_APP" "$backup_target"
  else
    backup_target=""
  fi

  log "Installing $source_app -> $INSTALLED_APP"
  if ! ditto "$source_app" "$INSTALLED_APP" || [[ ! -x "$INSTALLED_APP/Contents/MacOS/T3 Code (Beta)" ]]; then
    log "Install failed! Rolling back..." >&2
    rm -rf "$INSTALLED_APP"
    if [[ -n "$backup_target" && -d "$backup_target" ]]; then
      mv "$backup_target" "$INSTALLED_APP"
      open "$INSTALLED_APP" || true
    fi
    die "Install failed and previous app was restored."
  fi

  log "Launching newly installed T3 Code (Beta)..."
  open "$INSTALLED_APP"
  log "Done! Installed $(read_app_meta "$INSTALLED_APP")"
}

rollback_official() {
  local newest_backup
  newest_backup="$(find "$BACKUP_DIR" -maxdepth 1 -type d -name 'T3 Code (Beta).official-*.app' | sort -V | tail -n 1 || true)"
  [[ -n "$newest_backup" ]] || die "No official signed backup found in $BACKUP_DIR"
  log "Restoring official backup: $newest_backup"
  install_app_bundle "$newest_backup"
}

if [[ "$MODE" == "rollback" ]]; then
  rollback_official
  exit 0
fi

if [[ "$MODE" == "install-only" ]]; then
  install_app_bundle "$BUILT_APP"
  exit 0
fi

ensure_upstream_remote

if [[ -z "$TARGET_TAG" ]]; then
  log "Checking latest official release tag from $UPSTREAM_REMOTE..."
  TARGET_TAG="$(resolve_latest_stable_tag)"
  [[ -n "$TARGET_TAG" ]] || die "Could not resolve latest stable v* tag from $UPSTREAM_REMOTE"
fi

INSTALLED_META="$(read_app_meta "$INSTALLED_APP")"
IFS='|' read -r INSTALLED_VER INSTALLED_TEAM INSTALLED_COMMIT <<< "$INSTALLED_META"
CURRENT_BRANCH="$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD)"
CURRENT_BASE="$(git -C "$REPO_DIR" describe --tags --abbrev=0 HEAD 2>/dev/null || echo unknown)"

if [[ "$MODE" == "check" ]]; then
  echo "Latest upstream release: $TARGET_TAG"
  echo "Local repo branch:       $CURRENT_BRANCH (base tag: $CURRENT_BASE)"
  echo "Installed app:           version=$INSTALLED_VER team=$INSTALLED_TEAM commit=$INSTALLED_COMMIT"
  echo "Built app binary:        $BUILT_APP/Contents/MacOS/T3 Code (Beta)"
  exit 0
fi

cd "$REPO_DIR"

[[ "$CURRENT_BRANCH" == "$FEATURE_BRANCH" ]] || die "Expected branch $FEATURE_BRANCH, currently on $CURRENT_BRANCH"
if [[ -n "$(git status --porcelain)" ]]; then
  die "Working tree in $REPO_DIR has uncommitted changes. Commit or stash first."
fi

log "Fetching $UPSTREAM_REMOTE tag $TARGET_TAG..."
git fetch "$UPSTREAM_REMOTE" "tag" "$TARGET_TAG" --no-tags

TARGET_SHA="$(git rev-parse "$TARGET_TAG^{commit}")"
TARGET_VERSION="${TARGET_TAG#v}"

# Reuse resource-monitor from installed app when native/resource-monitor is unchanged
RM_TARGET="$REPO_DIR/native/resource-monitor/target/aarch64-apple-darwin/release/t3-resource-monitor"
RM_SOURCE=""
if [[ -x "$INSTALLED_APP/Contents/Resources/resource-monitor/t3-resource-monitor" ]]; then
  RM_SOURCE="$INSTALLED_APP/Contents/Resources/resource-monitor/t3-resource-monitor"
fi

REUSE_RM="false"
if [[ -n "$RM_SOURCE" ]]; then
  if [[ -n "$INSTALLED_COMMIT" ]] && git cat-file -e "${INSTALLED_COMMIT}^{commit}" 2>/dev/null; then
    if [[ -z "$(git diff "${INSTALLED_COMMIT}..${TARGET_SHA}" -- native/resource-monitor)" ]]; then
      mkdir -p "$(dirname "$RM_TARGET")"
      cp -f "$RM_SOURCE" "$RM_TARGET"
      chmod +x "$RM_TARGET"
      REUSE_RM="true"
      log "Reusing unchanged arm64 t3-resource-monitor from installed app ($INSTALLED_VER)."
    else
      log "WARNING: native/resource-monitor changed between $INSTALLED_COMMIT and $TARGET_TAG!"
      if ! command -v cargo >/dev/null 2>&1; then
        die "native/resource-monitor changed upstream and cargo/Rust is not installed. Either let official T3 Code update to $TARGET_TAG first (so we can reuse its binary), or install Rust."
      fi
    fi
  else
    if [[ -z "$(git diff "HEAD..${TARGET_SHA}" -- native/resource-monitor)" ]]; then
      mkdir -p "$(dirname "$RM_TARGET")"
      cp -f "$RM_SOURCE" "$RM_TARGET"
      chmod +x "$RM_TARGET"
      REUSE_RM="true"
      log "Reusing arm64 t3-resource-monitor from installed app."
    elif ! command -v cargo >/dev/null 2>&1; then
      die "native/resource-monitor changed upstream and cargo/Rust is not installed."
    fi
  fi
fi

# Rebase feature branch onto target tag if not already based on it
if ! git merge-base --is-ancestor "$TARGET_SHA" HEAD; then
  PRE_REBASE_HEAD="$(git rev-parse HEAD)"
  log "Rebasing $FEATURE_BRANCH ($PRE_REBASE_HEAD) onto $TARGET_TAG ($TARGET_SHA)..."
  set +e
  git rebase "$TARGET_TAG"
  REBASE_RC=$?
  set -e
  while [[ "$REBASE_RC" -ne 0 ]]; do
    CONFLICT_FILES="$(git diff --name-only --diff-filter=U)"
    if [[ -z "$CONFLICT_FILES" ]]; then
      git rebase --abort || true
      die "Rebase onto $TARGET_TAG failed without listed conflict files. Restored $PRE_REBASE_HEAD."
    fi
    NON_I18N="$(echo "$CONFLICT_FILES" | grep -v '^apps/web/src/i18n/translations/.*\.json$' || true)"
    if [[ -n "$NON_I18N" ]]; then
      git rebase --abort || true
      die "Code conflict while rebasing onto $TARGET_TAG in: $(echo "$NON_I18N" | tr '\n' ' '). Rebase aborted cleanly; resolve manually."
    fi
    log "Auto-merging i18n JSON translation conflicts..."
    node -e '
      const { execFileSync } = require("child_process");
      const fs = require("fs");
      const opts = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
      const files = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], opts)
        .trim().split("\n").filter(Boolean);
      for (const file of files) {
        const base = JSON.parse(execFileSync("git", ["show", `:1:${file}`], opts));
        const upstream = JSON.parse(execFileSync("git", ["show", `:2:${file}`], opts));
        const feature = JSON.parse(execFileSync("git", ["show", `:3:${file}`], opts));
        const merged = { ...upstream };
        for (const [k, v] of Object.entries(feature)) {
          if (!(k in base) || JSON.stringify(base[k]) !== JSON.stringify(v)) {
            merged[k] = v;
          }
        }
        fs.writeFileSync(file, JSON.stringify(merged, null, 2) + "\n", "utf8");
      }
    '
    vp fmt apps/web/src/i18n/translations/
    git add apps/web/src/i18n/translations/
    set +e
    GIT_EDITOR=true git rebase --continue
    REBASE_RC=$?
    set -e
  done
  log "Rebase onto $TARGET_TAG succeeded cleanly (HEAD=$(git rev-parse --short HEAD))."
else
  log "$FEATURE_BRANCH is already based on $TARGET_TAG."
fi

log "Syncing dependencies with vp i..."
vp i

if [[ "$SKIP_TESTS" -eq 0 ]]; then
  log "Verifying i18n catalogs and Android preview tests..."
  vp run i18n:check
  vp test run \
    apps/server/src/android/ \
    apps/web/src/components/android/ \
    apps/web/src/rightPanelStore.test.ts \
    apps/web/src/closedViewStore.test.ts \
    apps/web/src/reopenClosedView.test.ts \
    apps/desktop/src/updates/LocalSyncUpdater.test.ts
fi

ensure_t3_connect_env

log "Building macOS arm64 desktop app for $TARGET_TAG..."
T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR="$REUSE_RM" \
ELECTRON_MIRROR="${ELECTRON_MIRROR:-$ELECTRON_MIRROR_DEFAULT}" \
node scripts/build-desktop-artifact.ts \
  --platform mac \
  --target dir \
  --arch arm64 \
  --build-version "$TARGET_VERSION"

# Restore generated CSS file if build touched it
git checkout -- apps/desktop/src/preview/AnnotationStyles.generated.ts 2>/dev/null || true

if [[ "$MODE" == "build-only" ]]; then
  log "Build complete (--build-only): $BUILT_APP"
  exit 0
fi

install_app_bundle "$BUILT_APP"
