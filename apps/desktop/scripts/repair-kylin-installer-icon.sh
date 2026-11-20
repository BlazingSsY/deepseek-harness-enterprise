#!/bin/sh
# Register the packaged whale in the current user's Kylin Installer preview cache.
set -eu

expected_sha256=b5de135a8c3d68dd366fb6339e8c1099d5281e1a3135d77da4f42f85481da207
temporary_icon=''

message() {
    case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
        zh*) printf '%s\n' "$1" ;;
        *) printf '%s\n' "$2" ;;
    esac
}

fail() {
    message "$1" "$2" >&2
    exit 1
}

cleanup() {
    if [ -n "$temporary_icon" ]; then rm -f -- "$temporary_icon"; fi
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

if [ "$(id -u)" -eq 0 ] || [ -n "${SUDO_USER-}${SUDO_UID-}${SUDO_GID-}" ]; then
    fail '请以当前桌面登录用户运行，不要使用 sudo 或 root。' \
        'Run as the current desktop login user, without sudo or root.'
fi
if [ "$#" -gt 1 ]; then
    fail '用法：sh repair-kylin-installer-icon.sh [deepseek-harness.png]' \
        'Usage: sh repair-kylin-installer-icon.sh [deepseek-harness.png]'
fi
case "${HOME-}" in
    /*) ;;
    *) fail '无法确定用户主目录；请在桌面用户的终端重试。' \
        'Cannot locate the user home directory; retry in the desktop user terminal.' ;;
esac
[ -d "$HOME" ] || fail '用户主目录不存在；未修改图标。' 'The user home directory does not exist; the icon was not changed.'

script_directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
icon_source=${1:-"$script_directory/deepseek-harness.png"}
command -v sha256sum >/dev/null 2>&1 || fail '缺少 sha256sum；请使用麒麟系统自带的终端运行。' \
    'sha256sum is unavailable; run this tool in the Kylin system terminal.'
[ -f "$icon_source" ] && [ -r "$icon_source" ] || fail '找不到配套 PNG；请完整解压修复工具后重试。' \
    'The supplied PNG is missing or unreadable; extract the complete repair archive and retry.'
source_sha256=$(sha256sum < "$icon_source")
[ "${source_sha256%% *}" = "$expected_sha256" ] || fail '配套 PNG 校验失败；请重新获取完整修复工具。原图标未改变。' \
    'PNG verification failed; obtain the complete repair archive again. The previous icon was not changed.'

umask 077
for directory in "$HOME/.cache" "$HOME/.cache/uksc" "$HOME/.cache/uksc/icons"; do
    [ ! -L "$directory" ] || fail '缓存目录是符号链接；未修改图标，请检查用户缓存目录。' \
        'A cache directory is a symbolic link; the icon was not changed. Check the user cache directory.'
    if [ ! -d "$directory" ]; then
        mkdir -- "$directory" || fail '无法创建用户缓存目录；请检查权限后重试。' \
            'Cannot create the user cache directory; check its permissions and retry.'
    fi
done
target_directory=$HOME/.cache/uksc/icons
target_icon=$target_directory/deepseek-harness.png
if [ -L "$target_icon" ] || { [ -e "$target_icon" ] && [ ! -f "$target_icon" ]; }; then
    fail '目标图标不是普通文件；未替换，请检查该路径。' \
        'The target icon is not a regular file; it was not replaced. Check that path.'
fi

temporary_icon=$(mktemp "$target_directory/.deepseek-harness.XXXXXXXX") || fail \
    '无法创建临时图标；请检查缓存目录权限。' 'Cannot create the temporary icon; check cache directory permissions.'
cat -- "$icon_source" > "$temporary_icon" || fail '写入临时图标失败；原图标未改变。' \
    'Writing the temporary icon failed; the previous icon was not changed.'
copied_sha256=$(sha256sum < "$temporary_icon")
[ "${copied_sha256%% *}" = "$expected_sha256" ] || fail '临时图标校验失败；原图标未改变。' \
    'Temporary icon verification failed; the previous icon was not changed.'
chmod 644 -- "$temporary_icon" || fail '无法设置图标权限；原图标未改变。' \
    'Cannot set icon permissions; the previous icon was not changed.'
mv -fT -- "$temporary_icon" "$target_icon" || fail '无法保存图标；原图标未改变，请检查缓存目录权限。' \
    'Cannot save the icon; the previous icon was not changed. Check cache directory permissions.'
temporary_icon=''
message '已注册安装器预览图标。请关闭安装器窗口，再双击原来的 DEB 安装包。' \
    'Installer preview icon registered. Close the installer window, then reopen the original DEB package.'
