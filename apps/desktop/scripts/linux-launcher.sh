#!/bin/sh
# Select Linux graphics before Electron initializes Ozone and enable system CAs in Node mode.
set -eu
launcher=$(readlink -f -- "$0")
binary="${launcher}.bin"
if [ "${ELECTRON_RUN_AS_NODE-}" = 1 ]; then
  if [ "${1-}" != --use-system-ca ]; then
    set -- --use-system-ca "$@"
  fi
  exec "$binary" "$@"
fi
compatible=0
case "${DSH_LINUX_COMPATIBILITY-auto}" in
  on) compatible=1 ;;
  auto)
    os_id= os_version=
    if [ -r "/etc/os-release" ]; then
      while IFS='=' read -r key value; do
        value=${value#\"}; value=${value%\"}
        value=${value#\'}; value=${value%\'}
        case "$key" in ID) os_id=$value ;; VERSION_ID) os_version=$value ;; esac
      done < "/etc/os-release"
    fi
    case "$os_id" in
      [kK][yY][lL][iI][nN])
        os_version=${os_version#v}; os_version=${os_version#V}
        case "$os_version" in
          10) compatible=1 ;;
          10.*)
            compatible=1
            rest=${os_version#10.}
            while :; do
              part=${rest%%.*}
              case "$part" in ''|*[!0-9]*) compatible=0; break ;; esac
              case "$rest" in *.*) rest=${rest#*.} ;; *) break ;; esac
            done ;;
        esac ;;
    esac ;;
  *) ;; # The application reports an invalid setting through its startup recovery path.
esac
if [ "$compatible" = 1 ]; then
  display_override=0 gpu_override=0 gtk_override=0
  for argument do
    case "$argument" in
      --) break ;;
      --ozone-platform|--ozone-platform=*|--ozone-platform-hint|--ozone-platform-hint=*) display_override=1 ;;
      --gtk-version|--gtk-version=*) gtk_override=1 ;;
      --enable-gpu|--enable-gpu=*|--disable-gpu|--disable-gpu=*|--use-gl|--use-gl=*|--use-angle|--use-angle=*|--ignore-gpu-blocklist|--ignore-gpu-blocklist=*) gpu_override=1 ;;
    esac
  done
  display_available=0
  case "${DISPLAY-}" in *[![:space:]]*) display_available=1 ;; esac
  if [ "$display_override" = 0 ] && [ "$display_available" = 1 ]; then
    set -- --ozone-platform=x11 "$@"
    if [ "$gtk_override" = 0 ] && [ "${GDK_GL+x}" != x ]; then
      GDK_GL=disable
      export GDK_GL
    fi
  fi
  if [ "$gpu_override" = 0 ]; then
    set -- --disable-gpu "$@"
  fi
fi
exec "$binary" "$@"
