"""Remove only a DEB user's marked voice directory after dropping root privileges."""

import json
import os
import pwd
import shutil
import stat
import sys


EXECUTABLE = "/opt/DeepSeek Harness/deepseek-harness"
VOICE_PARENT = (".local", "share", "deepseek-harness", "voice")
MARKER = ".dsh-voice-owner.json"


def installed_processes(proc_root="/proc"):
    """Return processes still executing the DEB binary, including deleted files."""
    result = []
    for name in os.listdir(proc_root):
        if not name.isdecimal():
            continue
        try:
            executable = os.readlink(os.path.join(proc_root, name, "exe"))
        except FileNotFoundError:
            continue  # Processes may exit while the package manager enumerates them.
        if executable in (EXECUTABLE, EXECUTABLE + " (deleted)"):
            result.append(int(name))
    return sorted(result)


def open_directory(path):
    """Open an absolute directory without following links in any component."""
    if not os.path.isabs(path) or os.path.normpath(path) != path:
        raise ValueError("voice directory path must be absolute and normalized")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    descriptor = os.open("/", flags)
    try:
        for component in path.split("/")[1:]:
            if not component:
                continue
            child = os.open(component, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def cleanup_user(home, uid):
    """Remove the marked DEB directory as its owner; preserve all other data."""
    if os.geteuid() != uid:
        raise PermissionError("voice cleanup must run as its owner")
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("Python does not provide symlink-safe directory removal")
    # System administrators may map /home to another volume. Only the passwd
    # home itself is resolved; links below it are never followed.
    parent = os.path.join(os.path.realpath(home), *VOICE_PARENT)
    try:
        parent_fd = open_directory(parent)
    except FileNotFoundError:
        return False
    directory_fd = None
    previous_cwd = None
    try:
        try:
            directory_fd = os.open(
                "deb", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                dir_fd=parent_fd,
            )
        except FileNotFoundError:
            return False
        directory_stat = os.fstat(directory_fd)
        if directory_stat.st_uid != uid or directory_stat.st_mode & 0o022:
            raise PermissionError("DEB voice directory must belong only to its user")
        try:
            marker_fd = os.open(MARKER, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory_fd)
        except FileNotFoundError:
            return False  # A directory without our ownership marker is never ours to remove.
        marker_stat = os.fstat(marker_fd)
        if (not stat.S_ISREG(marker_stat.st_mode) or marker_stat.st_uid != uid
                or marker_stat.st_mode & 0o022 or marker_stat.st_size > 4096):
            os.close(marker_fd)
            raise PermissionError("invalid DEB voice ownership marker")
        with os.fdopen(marker_fd, "r", encoding="utf-8") as marker_file:
            marker = json.loads(marker_file.read(4097))
        if marker != {"version": 1, "application": "deepseek-harness", "edition": "deb", "uid": uid}:
            raise ValueError("DEB voice ownership marker does not match this user")
        current = os.stat("deb", dir_fd=parent_fd, follow_symlinks=False)
        if (current.st_dev, current.st_ino) != (directory_stat.st_dev, directory_stat.st_ino):
            raise RuntimeError("DEB voice directory changed during cleanup")
        previous_cwd = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        os.fchdir(parent_fd)
        # The current directory is anchored by its descriptor. shutil checks the
        # root again and uses directory descriptors while removing its children.
        shutil.rmtree("deb")
        return True
    finally:
        if previous_cwd is not None:
            os.fchdir(previous_cwd)
            os.close(previous_cwd)
        if directory_fd is not None:
            os.close(directory_fd)
        os.close(parent_fd)


def cleanup_account(account):
    """Fork and permanently drop supplementary groups, gid and uid before access."""
    child = os.fork()
    if child == 0:
        try:
            os.setgroups([])
            os.setgid(account.pw_gid)
            os.setuid(account.pw_uid)
            cleanup_user(account.pw_dir, account.pw_uid)
        except Exception as error:
            print("DeepSeek Harness: voice cleanup skipped for uid {}: {}".format(account.pw_uid, error), file=sys.stderr, flush=True)
            os._exit(1)
        os._exit(0)
    _, status = os.waitpid(child, 0)
    return status == 0


def main(stage, action):
    """Guard removal and retain voice data during upgrades or failed operations."""
    if stage not in ("before-remove", "after-remove"):
        raise ValueError("unknown package maintenance stage")
    if action not in (("remove",) if stage == "before-remove" else ("remove", "purge")):
        return 0
    try:
        running = installed_processes()
    except OSError as error:
        print("DeepSeek Harness: cannot check running applications: {}".format(error), file=sys.stderr)
        return 1 if stage == "before-remove" else 0
    if running:
        print("DeepSeek Harness is still running (PID {}). Quit the application from its close dialog before uninstalling. / 请先在关闭弹窗中选择“退出应用”，再卸载；语音模型已保留。".format(", ".join(map(str, running))), file=sys.stderr)
        return 1 if stage == "before-remove" else 0
    if stage == "before-remove":
        return 0
    if os.geteuid() != 0:
        print("DeepSeek Harness: package cleanup requires root; voice models were retained.", file=sys.stderr)
        return 0
    seen = set()
    for account in pwd.getpwall():
        if account.pw_uid in seen or not os.path.isabs(account.pw_dir) or account.pw_dir == "/":
            continue
        seen.add(account.pw_uid)
        cleanup_account(account)
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("expected maintenance stage and dpkg action")
    raise SystemExit(main(sys.argv[1], sys.argv[2]))
