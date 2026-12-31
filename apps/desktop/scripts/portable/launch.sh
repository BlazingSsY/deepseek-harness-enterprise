#!/bin/sh
# Starts the bundled JZ Harness AppImage from its portable folder.
# The folder shortcut passes its own location (%k) as the first argument when
# the desktop environment provides it; direct runs fall back to this script's
# own folder. Each start installs the bundled icon under the user's data home,
# records the startup output in the state home, retries once with
# --appimage-extract-and-run when the FUSE launch dies immediately, and shows a
# Chinese error dialog naming the log file when startup still fails.
set -u
HOME="${HOME:-}"

here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)

# Percent-decode a file:// URI path so Chinese characters and spaces survive.
uri_decode() {
  printf '%s' "$1" | LC_ALL=C awk '
    function hex(ch) { return index("0123456789abcdef", tolower(ch)) - 1 }
    {
      n = length($0); out = ""
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (c == "%" && i + 2 <= n) {
          h = substr($0, i + 1, 2)
          if (h ~ /^[0-9A-Fa-f][0-9A-Fa-f]$/) {
            out = out sprintf("%c", hex(substr(h, 1, 1)) * 16 + hex(substr(h, 2, 1)))
            i += 2
            continue
          }
        }
        out = out c
      }
      printf "%s", out
    }'
}

# Resolve the folder that holds the AppImage: the shortcut location passed as
# %k (a file:// URI or a plain path, possibly with Chinese characters or
# spaces) when the desktop environment supplies it, otherwise this script's
# own folder. Anything else is kept as an AppImage argument.
root=""
if [ $# -gt 0 ]; then
  case "$1" in
    file://localhost/*)
      decoded=$(uri_decode "${1#file://localhost}")
      [ -n "$decoded" ] && [ -d "$(dirname -- "$decoded")" ] && root=$(dirname -- "$decoded")
      shift
      ;;
    file://*)
      decoded=$(uri_decode "${1#file://}")
      [ -n "$decoded" ] && [ -d "$(dirname -- "$decoded")" ] && root=$(dirname -- "$decoded")
      shift
      ;;
    /*.desktop)
      [ -d "$(dirname -- "$1")" ] && root=$(dirname -- "$1")
      shift
      ;;
    '')
      shift
      ;;
  esac
fi
[ -n "$root" ] || root=$here

app="$root/@APPIMAGE@"
entry="$root/JZ Harness.desktop"
icon_source="$here/.launcher/jz-harness.png"
data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
icon_dir="$data_home/icons/hicolor/256x256/apps"
icon="$icon_dir/jz-harness-portable.png"
apps_dir="$data_home/applications"
menu_entry="$apps_dir/jz-harness-appimage.desktop"
legacy_entry="$apps_dir/deepseek-harness-appimage.desktop"
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/jz-harness"

# Startup log: the state home first, a per-user temporary file when the home
# is read-only, and /dev/null only when nothing at all is writable. Startup
# output is never discarded silently while a writable location exists.
log_file=""
if mkdir -p "$state_dir" 2>/dev/null && true 2>/dev/null >"$state_dir/last-run.log"; then
  log_file="$state_dir/last-run.log"
elif tmp_log="${TMPDIR:-/tmp}/jz-harness-$(id -u 2>/dev/null || printf 0)-last-run.log" \
  && true 2>/dev/null >"$tmp_log"; then
  log_file="$tmp_log"
fi
log_target=${log_file:-/dev/null}

# Report a failure to the terminal and, when a graphical notifier is
# available, as a Chinese error dialog that also names the log file.
fail() {
  message="$1"
  printf 'JZ Harness: %s\n' "$message" >&2
  if [ -n "$log_file" ]; then
    message="$message
日志文件：$log_file"
  fi
  for tool in zenity kdialog xmessage notify-send; do
    command -v "$tool" >/dev/null 2>&1 || continue
    case "$tool" in
      zenity) zenity --error --no-markup --title 'JZ Harness' --text "$message" >/dev/null 2>&1 && exit 1 ;;
      kdialog) kdialog --title 'JZ Harness' --error "$message" >/dev/null 2>&1 && exit 1 ;;
      xmessage) xmessage -near -default okay "JZ Harness：$message" >/dev/null 2>&1 && exit 1 ;;
      notify-send) notify-send -a 'JZ Harness' -u critical 'JZ Harness 启动失败' "$message" >/dev/null 2>&1 && exit 1 ;;
    esac
  done
  exit 1
}

if [ ! -f "$app" ]; then
  fail "未找到 AppImage：$app"
fi
[ -x "$app" ] || chmod u+x "$app" 2>/dev/null || fail "无法为 AppImage 添加可执行权限：$app"

# Icon installation is cosmetic; a read-only home must not prevent startup.
# The bundled icon is installed under the hicolor theme as the pure icon name
# referenced by the shortcut, and the shortcut is pointed at the installed file.
icon_installed=0
icon_changed=0
if [ -f "$icon_source" ]; then
  if [ ! -f "$icon" ] || ! cmp -s "$icon_source" "$icon" 2>/dev/null; then
    icon_needs_update=1
  else
    icon_needs_update=0
  fi
  if mkdir -p "$icon_dir" 2>/dev/null && cp -f "$icon_source" "$icon" 2>/dev/null; then
    icon_installed=1
    if [ "$icon_needs_update" -eq 1 ]; then
      icon_changed=1
      if command -v gtk-update-icon-cache >/dev/null 2>&1; then
        gtk-update-icon-cache -f -t "$data_home/icons/hicolor" >/dev/null 2>&1 || true
      fi
    fi
  fi
fi

if [ "$icon_installed" -eq 1 ] && [ -f "$entry" ] && [ -w "$entry" ] \
  && ! grep -qxF "Icon=$icon" "$entry"; then
  tmp="$entry.tmp.$$"
  replacement=$(printf '%s\n' "$icon" | sed 's/[\\&|]/\\&/g')
  if sed "s|^Icon=.*|Icon=$replacement|" "$entry" >"$tmp" 2>/dev/null; then
    chmod 755 "$tmp" && mv -f "$tmp" "$entry" || rm -f "$tmp"
  else
    rm -f "$tmp"
  fi
fi

# Escape a Desktop Entry string value (backslash and control characters).
desktop_value() {
  DSH_DESKTOP_VALUE=$1 LC_ALL=C awk 'BEGIN {
    s = ENVIRON["DSH_DESKTOP_VALUE"]
    n = length(s); out = ""
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1)
      if (c == "\\") out = out "\\\\"
      else if (c == "\n") out = out "\\n"
      else if (c == "\r") out = out "\\r"
      else if (c == "\t") out = out "\\t"
      else out = out c
    }
    printf "%s", out
  }'
}

# Build the Exec value with the same two-stage escaping as appimage-shortcut.ts:
# quote the launcher path (percent doubled, then \, ", `, $ escaped), then apply
# Desktop Entry string escaping. /usr/bin/env -- keeps %-bearing paths intact.
desktop_exec() {
  DSH_DESKTOP_PATH=$1 LC_ALL=C awk 'BEGIN {
    s = ENVIRON["DSH_DESKTOP_PATH"]
    n = length(s); p = ""
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1)
      if (c == "%") p = p "%%"
      else p = p c
    }
    n = length(p); q = ""
    for (i = 1; i <= n; i++) {
      c = substr(p, i, 1)
      if (c == "\\" || c == "\"" || c == "`" || c == "$") q = q "\\" c
      else q = q c
    }
    s = "\"" q "\""
    n = length(s); out = ""
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1)
      if (c == "\\") out = out "\\\\"
      else if (c == "\n") out = out "\\n"
      else if (c == "\r") out = out "\\r"
      else if (c == "\t") out = out "\\t"
      else out = out c
    }
    printf "/usr/bin/env -- %s %%U", out
  }'
}

# Register or update the per-user application menu entry so it shares the same
# ownership marker and desktop ID as the in-app shortcut. Registration is
# best-effort: read-only homes, conflicting files, and symlinks never block
# startup or overwrite unrelated files.
menu_owned=0
if [ -e "$menu_entry" ] || [ -L "$menu_entry" ]; then
  if [ ! -L "$menu_entry" ] && [ -f "$menu_entry" ] \
    && grep -qxF 'X-DeepSeek-Harness-AppImage=true' "$menu_entry" 2>/dev/null; then
    menu_owned=1
  fi
else
  menu_owned=1
fi

menu_changed=0
if [ "$menu_owned" -eq 1 ] && mkdir -p "$apps_dir" 2>/dev/null; then
  menu_icon="$icon_source"
  [ "$icon_installed" -eq 1 ] && menu_icon="$icon"
  menu_icon_value=$(desktop_value "$menu_icon")
  menu_exec_value=$(desktop_exec "$root/.launcher/launch.sh")
  menu_tmp="$apps_dir/.jz-harness-appimage.desktop.tmp.$$"
  menu_ready=0
  if {
    printf '%s\n' \
      '[Desktop Entry]' \
      'Type=Application' \
      'Version=1.0' \
      'Name=JZ Harness' \
      'Name[zh_CN]=机载Harness办公助手' \
      "Exec=$menu_exec_value" \
      "Icon=$menu_icon_value" \
      'Terminal=false' \
      'Categories=Development;' \
      'StartupWMClass=jz-harness-appimage' \
      'MimeType=x-scheme-handler/dsh;' \
      'X-DeepSeek-Harness-AppImage=true'
  } >"$menu_tmp" 2>/dev/null; then
    if [ -f "$menu_entry" ] && [ ! -L "$menu_entry" ] \
      && cmp -s "$menu_tmp" "$menu_entry" 2>/dev/null; then
      rm -f "$menu_tmp" 2>/dev/null
      menu_ready=1
    elif chmod 644 "$menu_tmp" 2>/dev/null && mv -f "$menu_tmp" "$menu_entry" 2>/dev/null; then
      menu_ready=1
      menu_changed=1
    else
      rm -f "$menu_tmp" 2>/dev/null
    fi
  else
    rm -f "$menu_tmp" 2>/dev/null
  fi

  if [ "$menu_ready" -eq 1 ] && [ ! -L "$legacy_entry" ] && [ -f "$legacy_entry" ] \
    && grep -qxF 'X-DeepSeek-Harness-AppImage=true' "$legacy_entry" 2>/dev/null; then
    if rm -f "$legacy_entry" 2>/dev/null; then
      menu_changed=1
    fi
    for legacy_icon in "$icon_dir"/deepseek-harness-appimage-*.png; do
      [ -f "$legacy_icon" ] && [ ! -L "$legacy_icon" ] || continue
      if rm -f "$legacy_icon" 2>/dev/null; then
        menu_changed=1
      fi
    done
  fi

  if [ "$icon_changed" -eq 1 ]; then
    menu_changed=1
  fi
  if [ "$menu_changed" -eq 1 ] && command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$apps_dir" >/dev/null 2>&1 || true
  fi
fi

# Type 2 AppImages mount through FUSE 2: the device must exist and be
# writable, the fusermount helper (fusermount3 does not substitute for FUSE 2)
# must be present, and libfuse.so.2 must be findable. Otherwise the launcher
# falls back to --appimage-extract-and-run.
fuse_ok=1
[ -e /dev/fuse ] && [ -w /dev/fuse ] || fuse_ok=0
if [ "$fuse_ok" -eq 1 ] && ! command -v fusermount >/dev/null 2>&1; then
  fuse_ok=0
fi
fuse_lib_found=0
if { /sbin/ldconfig -p 2>/dev/null || ldconfig -p 2>/dev/null; } | grep -q 'libfuse\.so\.2'; then
  fuse_lib_found=1
elif ls /lib*/libfuse.so.2* /usr/lib*/libfuse.so.2* >/dev/null 2>&1; then
  fuse_lib_found=1
fi
if [ "$fuse_ok" -eq 1 ] && [ "$fuse_lib_found" -eq 0 ]; then
  fuse_ok=0
fi

extract=0
if [ "$fuse_ok" -eq 0 ]; then
  extract=1
  tmp_dir=${TMPDIR:-/tmp}
  [ -d "$tmp_dir" ] && [ -w "$tmp_dir" ] \
    || fail "FUSE2 不可用，且解压模式所需目录不可写：$tmp_dir"
fi

# Start the AppImage detached with its output appended to the startup log,
# then check that the process is still alive after a short window.
# Returns: 0 = running, 1 = completed with success, 2 = failed.
start_app() {
  if [ "$extract" -eq 1 ]; then
    APPIMAGE_EXTRACT_AND_RUN=1 "$app" "$@" >>"$log_target" 2>&1 </dev/null &
  else
    "$app" "$@" >>"$log_target" 2>&1 </dev/null &
  fi
  app_pid=$!
  sleep 1
  if kill -0 "$app_pid" 2>/dev/null; then
    return 0
  fi
  app_status=0
  wait "$app_pid" 2>/dev/null || app_status=$?
  if [ "$app_status" -eq 0 ]; then
    return 1
  fi
  return 2
}

if [ "$extract" -eq 1 ]; then
  start_app "$@"
  if [ $? -eq 2 ]; then
    fail "AppImage 启动失败（已使用解压模式），详见日志。"
  fi
else
  start_app "$@"
  if [ $? -eq 2 ]; then
    # The regular FUSE launch died immediately: retry once with
    # --appimage-extract-and-run before reporting the failure.
    printf 'JZ Harness: 常规 FUSE 启动失败，正在以解压模式重试……\n' >&2
    extract=1
    start_app "$@"
    if [ $? -eq 2 ]; then
      fail "AppImage 启动失败（FUSE 与解压模式均未成功），详见日志。"
    fi
  fi
fi
exit 0
