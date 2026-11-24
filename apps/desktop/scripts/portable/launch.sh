#!/bin/sh
# Starts the bundled DeepSeek Harness AppImage from its portable folder.
# Each start installs the bundled icon under the user's data home and points the
# folder shortcut at its absolute path, because desktop entries cannot use relative icons.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
app="$here/@APPIMAGE@"
entry="$here/DeepSeek Harness.desktop"
icon_source="$here/.launcher/deepseek-harness.png"
icon_dir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/256x256/apps"
icon="$icon_dir/deepseek-harness-portable.png"

if [ ! -f "$app" ]; then
  echo "DeepSeek Harness: AppImage not found: $app" >&2
  exit 1
fi
[ -x "$app" ] || chmod u+x "$app"

# Icon installation is cosmetic; a read-only home must not prevent startup.
if mkdir -p "$icon_dir" 2>/dev/null && cp -f "$icon_source" "$icon" 2>/dev/null \
  && [ -w "$entry" ] && ! grep -qxF "Icon=$icon" "$entry"; then
  tmp="$entry.tmp.$$"
  replacement=$(printf '%s\n' "$icon" | sed 's/[\\&|]/\\&/g')
  if sed "s|^Icon=.*|Icon=$replacement|" "$entry" > "$tmp" 2>/dev/null; then
    chmod 755 "$tmp" && mv -f "$tmp" "$entry" || rm -f "$tmp"
  else
    rm -f "$tmp"
  fi
fi

# Type 2 AppImages mount through FUSE 2; extract-and-run avoids it when FUSE is unavailable.
if [ ! -e /dev/fuse ] || ! { /sbin/ldconfig -p 2>/dev/null || ldconfig -p 2>/dev/null; } | grep -q 'libfuse\.so\.2'; then
  APPIMAGE_EXTRACT_AND_RUN=1
  export APPIMAGE_EXTRACT_AND_RUN
fi
exec "$app" "$@"
