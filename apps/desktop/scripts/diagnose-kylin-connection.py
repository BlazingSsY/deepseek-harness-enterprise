#!/usr/bin/env python3
"""Collect bounded, offline Linux Desktop diagnostics using Python 3.6+ only.

Run while the fault is visible: python3 diagnose-kylin-connection.py --duration 180
Add --trace-host to capture Host stderr writes with an already installed strace.
The collector never reads a process's pipe, changes application files, sends a
network request, restarts DSH, or changes ptrace/sandbox/firewall settings.
"""

import argparse
import datetime
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time


HOST_ENTRY = re.compile(r"[/\\]@deepseek-ai[/\\]dsh-desktop-host[/\\]lib[/\\](?:index|cli)\.js$")
APP_NAMES = {"deepseek-harness", "deepseek-harness.bin"}
TCP_STATES = dict(zip(
    ("01", "02", "03", "04", "05", "06", "07", "08", "09", "0A", "0B", "0C"),
    ("ESTABLISHED", "SYN_SENT", "SYN_RECV", "FIN_WAIT1", "FIN_WAIT2", "TIME_WAIT",
     "CLOSE", "CLOSE_WAIT", "LAST_ACK", "LISTEN", "CLOSING", "NEW_SYN_RECV")))
ENV_KEYS = ("HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "DISPLAY",
            "WAYLAND_DISPLAY", "DSH_HOME", "DSH_PORTABLE_HOME", "DSH_LINUX_COMPATIBILITY",
            "APPIMAGE", "APPDIR", "GDK_GL", "GSETTINGS_BACKEND", "ELECTRON_RUN_AS_NODE",
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
            "http_proxy", "https_proxy", "all_proxy", "no_proxy")
LOG_PATTERN = re.compile(
    r"heartbeat|websocket|reconnect|connection|timed?\s*out|timeout|ECONN|ERR_|"
    r"fatal|crash|exited|SIG(?:TERM|KILL|SEGV|ILL)|GPU|Ozone|sandbox|连接|重连|超时", re.I)
MAX_FILE_BYTES = 4 * 1024 * 1024


def timestamp():
    """Use UTC in every stream so samples and strace can be correlated."""
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def redact(value):
    """Mask common credential syntax; arbitrary application prose is not classified."""
    value = value.replace('\\"', '"')
    value = re.sub(r"(?i)([a-z][a-z0-9+.-]*://)[^\s/@]+@", r"\1[REDACTED]@", value)
    value = re.sub(r"(?i)\b(Bearer|Basic)\s+[^\s\"',;\\]+", r"\1 [REDACTED]", value)
    value = re.sub(r"(?im)\b((?:set-)?cookie|authorization)\s*:[^\r\n]+",
                   r"\1: [REDACTED]", value)
    value = re.sub(
        r"(?i)([\"']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)"
        r"[\"']?\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s&,;\"'\\}]+)",
        r"\1[REDACTED]", value)
    return re.sub(r"\bsk-[A-Za-z0-9_-]{12,}\b", "[REDACTED]", value)


def read_text(path, limit=512 * 1024):
    with open(str(path), "rb") as stream:
        return stream.read(limit).decode("utf-8", "replace")


def redact_values(value):
    """Sanitize string values before JSON encoding so diagnostic JSON stays valid."""
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, dict):
        return {key: redact_values(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact_values(item) for item in value]
    return value


def process_stat(text):
    """Parse /proc/PID/stat after comm, which may contain spaces or parentheses."""
    fields = text[text.rfind(")") + 2:].split()
    return {"state": fields[0], "ppid": int(fields[1]), "cpu_ticks": int(fields[11]) + int(fields[12]),
            "start_ticks": int(fields[19]), "rss_pages": int(fields[21]), "major_faults": int(fields[9])}


def process_role(arguments, executable):
    if any(HOST_ENTRY.search(argument) for argument in arguments):
        return "host"
    if Path(executable).name in APP_NAMES:
        return next((argument[7:] for argument in arguments if argument.startswith("--type=")), "main")
    return "child"


def read_process(pid, proc=Path("/proc")):
    root = proc / str(pid)
    try:
        facts = process_stat(read_text(root / "stat", 8192))
        arguments = read_text(root / "cmdline", 64 * 1024).split("\0")
        executable = os.readlink(str(root / "exe"))
        facts.update(pid=pid, uid=root.stat().st_uid, arguments=arguments, executable=executable,
                     role=process_role(arguments, executable))
        return facts
    except (OSError, ValueError, IndexError):
        return None


def discover(uid, anchor=None, proc=Path("/proc")):
    """Select DSH processes and their descendants; never select by a loose cmdline substring."""
    processes = {}
    for path in proc.iterdir():
        if not path.name.isdigit():
            continue
        try:
            if path.stat().st_uid != uid:
                continue
        except OSError:
            continue
        facts = read_process(int(path.name), proc)
        if facts is not None and facts["uid"] == uid and facts["pid"] != os.getpid():
            processes[facts["pid"]] = facts
    if anchor is None:
        selected = {pid for pid, facts in processes.items() if facts["role"] != "child"}
    else:
        pid, start = anchor
        selected = {pid} if pid in processes and processes[pid]["start_ticks"] == start else set()
    while True:
        children = {pid for pid, facts in processes.items() if facts["ppid"] in selected}
        if children.issubset(selected):
            break
        selected.update(children)
    return {pid: processes[pid] for pid in selected}


def endpoint(encoded):
    address, port = encoded.split(":")
    raw = b"".join(int(address[offset:offset + 8], 16).to_bytes(4, sys.byteorder)
                   for offset in range(0, len(address), 8))
    return {"address": str(ipaddress.ip_address(raw)), "port": int(port, 16)}


def address_scope(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    for label in ("unspecified", "loopback", "link_local", "private"):
        if getattr(ip, "is_" + label):
            return label
    return "public_or_reserved"


def tcp_rows(text):
    rows = {}
    for line in text.splitlines()[1:]:
        fields = line.split()
        try:
            local, remote = endpoint(fields[1]), endpoint(fields[2])
            tx, rx = fields[4].split(":")
            rows[fields[9]] = {"local": local, "remote": remote,
                               "state": TCP_STATES.get(fields[3], fields[3]),
                               "tx_queue": int(tx, 16), "rx_queue": int(rx, 16),
                               "peer_scope": address_scope(remote["address"])}
        except (ValueError, IndexError):
            continue
    return rows


class Report:
    """Own a private output directory and serialize bounded background writes."""

    def __init__(self, parent):
        self.root = Path(tempfile.mkdtemp(prefix="dsh-diagnose-" + time.strftime("%Y%m%d-%H%M%S-"), dir=str(parent)))
        self.lock = threading.Lock()
        self.errors = set()
        self.capped = set()

    def append(self, name, text):
        self.write(name, redact(text))

    def write(self, name, text):
        data = (text.rstrip("\n") + "\n").encode("utf-8")
        with self.lock:
            path = self.root / name
            size = path.stat().st_size if path.exists() else 0
            if size + len(data) > MAX_FILE_BYTES:
                self.capped.add(name)
                return
            with path.open("ab") as stream:
                stream.write(data)

    def json(self, name, data):
        self.write(name, json.dumps(redact_values(data), ensure_ascii=False, sort_keys=True))

    def error(self, subject, error):
        message = redact("{}: {}".format(subject, error))
        if message not in self.errors and len(self.errors) < 200:
            self.errors.add(message)
            self.append("collector-errors.log", message)


def allowed_environment(pid):
    raw = read_text(Path("/proc") / str(pid) / "environ", 256 * 1024)
    return {key: value for item in raw.split("\0") if "=" in item
            for key, value in [item.split("=", 1)] if key in ENV_KEYS}


def log_locations(environment, arguments):
    home = environment.get("HOME", str(Path.home()))
    config = Path(environment.get("XDG_CONFIG_HOME") or str(Path(home) / ".config"))
    locations = {config / "@deepseek-ai/dsh-desktop/logs", config / "DeepSeek Harness/logs"}
    if environment.get("DSH_PORTABLE_HOME"):
        locations.add(Path(environment["DSH_PORTABLE_HOME"]) / "electron/logs")
    for index, argument in enumerate(arguments):
        if argument.startswith("--user-data-dir="):
            locations.add(Path(argument.split("=", 1)[1]) / "logs")
        elif argument == "--user-data-dir" and index + 1 < len(arguments):
            locations.add(Path(arguments[index + 1]) / "logs")
    return locations


def capture_identity(report, facts, locations, packages):
    pid = facts["pid"]
    record = {key: facts[key] for key in ("pid", "ppid", "role", "start_ticks", "executable")}
    try:
        environment = allowed_environment(pid)
        record["environment"] = {key: redact(value) for key, value in environment.items()}
        locations.update(log_locations(environment, facts["arguments"]))
        record["net_namespace"] = os.readlink("/proc/{}/ns/net".format(pid))
        record["stderr_target"] = os.readlink("/proc/{}/fd/2".format(pid))
    except OSError as error:
        report.error("PID {} metadata".format(pid), error)
    record["graphics_flags"] = [arg for arg in facts["arguments"] if re.match(
        r"^--(?:disable-gpu|enable-gpu|no-sandbox|ozone-platform(?:-hint)?|use-gl|use-angle)(?:=|$)", arg)]
    report.json("process-identities.jsonl", record)
    if facts["role"] == "child":
        return
    root = Path(facts["executable"]).parent / "resources/app"
    if str(root) in packages:
        return
    packages.add(str(root))
    try:
        manifest = json.loads(read_text(root / "package.json"))
        metadata = {key: manifest[key] for key in ("name", "version", "dshKylinVersion", "dshBuildCommit", "dshBuildDirty") if key in manifest}
        metadata["path"] = str(root)
        gateway = root / "dsh/node_modules/@deepseek-ai/dsh-api-gateway/lib/index.js"
        with gateway.open("rb") as stream:
            digest = hashlib.sha256()
            for block in iter(lambda: stream.read(65536), b""):
                digest.update(block)
            metadata["gateway_sha256"] = digest.hexdigest()
        report.json("application.jsonl", metadata)
    except (OSError, ValueError) as error:
        report.error("Application metadata " + str(root), error)


def sample_process(facts, previous, elapsed, report):
    pid = facts["pid"]
    result = {key: facts[key] for key in ("pid", "ppid", "role", "state", "start_ticks", "major_faults")}
    result["rss_bytes"] = facts["rss_pages"] * os.sysconf("SC_PAGE_SIZE")
    if previous is not None and previous["start_ticks"] == facts["start_ticks"] and elapsed > 0:
        result["cpu_percent_one_core"] = round(
            (facts["cpu_ticks"] - previous["cpu_ticks"]) * 100 / os.sysconf("SC_CLK_TCK") / elapsed, 2)
    try:
        result["schedstat"] = [int(value) for value in read_text("/proc/{}/schedstat".format(pid), 1024).split()]
    except (OSError, ValueError) as error:
        report.error("PID {} schedstat".format(pid), error)
    return result


def sample_sockets(processes, report):
    namespaces, result = {}, []
    for pid, facts in processes.items():
        try:
            namespace = os.readlink("/proc/{}/ns/net".format(pid))
            if namespace not in namespaces:
                rows = {}
                for table in ("tcp", "tcp6"):
                    try:
                        rows.update(tcp_rows(read_text("/proc/{}/net/{}".format(pid, table))))
                    except OSError as error:
                        report.error("PID {} {}".format(pid, table), error)
                namespaces[namespace] = rows
            for fd in (Path("/proc") / str(pid) / "fd").iterdir():
                try:
                    target = os.readlink(str(fd))
                except OSError:
                    continue
                inode = target[8:-1] if target.startswith("socket:[") else None
                if inode in namespaces[namespace]:
                    row = dict(namespaces[namespace][inode])
                    row.update(pid=pid, role=facts["role"], start_ticks=facts["start_ticks"], inode=inode,
                               fd=int(fd.name), net_namespace=namespace)
                    result.append(row)
        except OSError as error:
            report.error("PID {} sockets".format(pid), error)
    return sorted(result, key=lambda row: (row["pid"], row["fd"]))


def system_sample():
    result = {"loadavg": read_text("/proc/loadavg", 1024).strip()}
    memory = read_text("/proc/meminfo", 8192)
    result["memory"] = {line.split(":", 1)[0]: line.split(":", 1)[1].strip() for line in memory.splitlines()
                        if line.startswith(("MemTotal:", "MemAvailable:", "SwapTotal:", "SwapFree:"))}
    for kind in ("cpu", "memory", "io"):
        path = Path("/proc/pressure") / kind
        if path.exists():
            try:
                result["pressure_" + kind] = read_text(path, 2048).strip()
            except OSError:
                result["pressure_" + kind] = "unavailable"
    return result


class HostTrace:
    """Trace only the selected Host main thread's stderr writes; own only strace."""

    def __init__(self, executable, pid, report):
        self.report = report
        self.pid = pid
        self.process = subprocess.Popen(
            [executable, "-qq", "-ttt", "-s", "2048", "-e", "trace=write,writev", "-p", str(pid)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            start_new_session=True)
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        try:
            for raw in iter(lambda: self.process.stderr.readline(65536), b""):
                line = raw.decode("utf-8", "replace").strip()
                if re.search(r"\bwrite(?:v)?\(2,", line):
                    self.report.append("host-stderr.log", "PID {} {}".format(self.pid, line))
                elif "strace:" in line:
                    self.report.error("strace PID {}".format(self.pid), line)
        except OSError as error:
            self.report.error("strace output", error)

    def close(self):
        if self.process.poll() is None:
            try:
                self.process.send_signal(signal.SIGINT)
            except ProcessLookupError:
                pass  # The tracee may exit between poll() and detach.
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.report.error("strace PID {}".format(self.pid), "detach deadline exceeded; stopping the tracer only")
                self.process.kill()
                self.process.wait(timeout=5)
        self.thread.join(timeout=5)
        self.process.stderr.close()
        if self.thread.is_alive():
            self.report.error("strace reader", "reader did not finish before the deadline")


def collect_logs(report, locations):
    selected = {}
    for root in sorted(locations, key=str):
        report.append("log-locations.txt", str(root))
        try:
            if root.is_dir():
                for path in root.glob("*.log"):
                    if path.is_file() and not path.is_symlink():
                        selected[path] = path.stat().st_mtime
        except OSError as error:
            report.error("Log directory " + str(root), error)
    for path in sorted(selected, key=lambda item: (-selected[item], str(item)))[:12]:
        try:
            with path.open("rb") as stream:
                stream.seek(max(0, path.stat().st_size - 128 * 1024))
                lines = stream.read(128 * 1024).decode("utf-8", "replace").splitlines()
            matches = [line[:4096] for line in lines if LOG_PATTERN.search(line)]
            modified = datetime.datetime.fromtimestamp(selected[path], datetime.timezone.utc).isoformat()
            report.append("existing-logs.txt", "\n--- {} (mtime={}, diagnostic matches, last 128 KiB) ---\n{}".format(path, modified, "\n".join(matches[-300:])))
        except OSError as error:
            report.error("Log file " + str(path), error)


def write_summary(report, args, stats):
    text = """DSH 内网连接诊断
开始时间（UTC）：{started}
结束时间（UTC）：{ended}
系统架构：{arch}；内核：{kernel}
实际观察：{elapsed:.1f} 秒；采样次数：{samples}
发现的进程实例：{instances}；Host 实例：{hosts}
观察到的进程消失次数：{exits}（消失不等于崩溃或自动重启）
回环 TCP 集合变化次数：{loopback_changes}（不等于 WebSocket 重连次数）
采集器最大调度延迟：{max_lag:.3f} 秒（不是 Host 事件循环延迟）
非回环对端地址：{remote_peers}
Host 标准错误采集：{trace}
Host 标准错误记录：{trace_lines}
\n先查看这些文件：
  application.jsonl：实际安装版本、构建信息和网关文件 SHA-256。
  events.jsonl：进程出现/消失及回环 TCP 集合变化的时间。
  metrics.jsonl：CPU、内存、进程状态、主线程 schedstat 与系统压力。
  sockets.jsonl：仅属于 DSH 进程树的 TCP 端点、状态及收发队列。
  host-stderr.log：可选 strace 捕获的 Host 标准错误，不读取原来的管道。
  existing-logs.txt：已有 .log 文件尾部中与连接/崩溃相关的行。
  collector-errors.log：缺失功能、权限不足及采集错误。
\n判断提示：
  heartbeat timed out：服务端心跳超时证据；仍需结合调度与负载判断原因。
  Host PID/启动时间变化：后端实例发生变化，不能只凭这一项判定崩溃原因。
  同一 Host 下回环连接变化：检查心跳、客户端载体及其他本地请求。
  非回环 SYN_SENT：有连接尝试，不能单凭它认定公网失败导致本机重连。
  没有日志或没有观察到变化：不能证明故障不存在。
\n范围：不发起网络请求、不上传、不导出配置文件、完整环境变量或会话文件，不重启或终止 DSH。
默认只读取 /proc、应用版本信息和已有日志。--trace-host 需要已有 strace 与 ptrace 权限；
附加跟踪会影响时序。未自动安装软件、提权或修改系统设置。
日志已遮盖常见凭据格式，但任意业务文字无法保证完全脱敏；发送前请检查。
截断的输出文件：{capped}
采集错误种类：{errors}
""".format(trace="已请求" if args.trace_host else "未启用（rc.5 的隐藏 stderr 无法仅靠普通采样恢复）",
           trace_lines="已产生 host-stderr.log；详见内容" if (report.root / "host-stderr.log").exists() else "未捕获；可能无写入、未启用或权限不足",
           capped=", ".join(sorted(report.capped)) or "无", errors=len(report.errors), **stats)
    report.append("SUMMARY.txt", text)


def collect(args):
    if not sys.platform.startswith("linux"):
        raise ValueError("请将脚本复制到运行 DSH 的 Linux/麒麟机器，再用 python3 执行。")
    os.umask(0o077)
    uid = int(os.environ.get("SUDO_UID", os.getuid()))
    anchor = None
    if args.pid is not None:
        facts = read_process(args.pid)
        if facts is None or facts["role"] == "child":
            raise ValueError("--pid 必须是仍在运行的 DSH 主进程或 Desktop Host PID。")
        uid = facts["uid"]
        anchor = (args.pid, facts["start_ticks"])
    parent = Path(args.output_dir).expanduser().resolve()
    parent.mkdir(parents=True, exist_ok=True)
    report = Report(parent)
    print("诊断目录：{}\n请保持应用运行并复现闪屏/重连；Ctrl+C 可提前结束并保存。".format(report.root), flush=True)
    stopping = threading.Event()
    previous_signals = {sig: signal.signal(sig, lambda *_: stopping.set()) for sig in (signal.SIGINT, signal.SIGTERM)}
    traces, attempted, seen, packages = [], set(), set(), set()
    locations = {Path(path).expanduser().resolve() for path in args.log_dir}
    if uid == os.getuid():
        locations.update(log_locations({key: os.environ[key] for key in ENV_KEYS if key in os.environ}, []))
    executable = shutil.which("strace") if args.trace_host else None
    stats = dict(started=timestamp(), arch=platform.machine(), kernel=platform.release(), samples=0,
                 instances=0, hosts=0, exits=0, loopback_changes=0, max_lag=0, remote_peers=[])
    start = time.monotonic()
    previous_time = start
    previous, loopback, peers = {}, None, set()
    failed = False
    try:
        report.append("system.txt", read_text("/etc/os-release", 16384))
        report.json("system.txt", {"python": platform.python_version(), "arch": platform.machine(),
                                  "kernel": platform.release(), "uid": uid, "collector_euid": os.geteuid()})
        if args.trace_host and executable is None:
            report.error("strace", "未安装；继续普通采样，不会联网安装")
        while not stopping.is_set():
            now = time.monotonic()
            if stats["samples"] and now - start >= args.duration:
                break
            processes = discover(uid, anchor)
            current_ids = {(pid, item["start_ticks"]) for pid, item in processes.items()}
            previous_ids = {(pid, item["start_ticks"]) for pid, item in previous.items()}
            stamp = timestamp()
            for pid, ticks in current_ids - previous_ids:
                report.json("events.jsonl", {"time": stamp, "event": "process_seen", "pid": pid, "start_ticks": ticks, "role": processes[pid]["role"]})
                if (pid, ticks) not in seen:
                    seen.add((pid, ticks))
                    stats["instances"] += 1
                    stats["hosts"] += int(processes[pid]["role"] == "host")
                    capture_identity(report, processes[pid], locations, packages)
            for pid, ticks in previous_ids - current_ids:
                stats["exits"] += 1
                report.json("events.jsonl", {"time": stamp, "event": "process_no_longer_visible", "pid": pid, "start_ticks": ticks})
            for pid, facts in processes.items():
                identity = (pid, facts["start_ticks"])
                if executable is not None and facts["role"] == "host" and identity not in attempted:
                    attempted.add(identity)
                    try:
                        traces.append(HostTrace(executable, pid, report))
                    except OSError as error:
                        report.error("strace PID {}".format(pid), error)
            sockets = sample_sockets(processes, report)
            local = {(row["pid"], row["start_ticks"], row["inode"], row["state"]) for row in sockets
                     if row["peer_scope"] == "loopback" and row["state"] != "LISTEN"}
            if loopback is not None and local != loopback:
                stats["loopback_changes"] += 1
                report.json("events.jsonl", {"time": stamp, "event": "loopback_tcp_set_changed",
                                             "added": sorted(local - loopback), "removed": sorted(loopback - local)})
            loopback = local
            peers.update(row["remote"]["address"] for row in sockets if row["peer_scope"] not in ("loopback", "unspecified"))
            report.json("sockets.jsonl", {"time": stamp, "sockets": sockets})
            elapsed = now - previous_time
            lag = max(0, elapsed - args.interval) if stats["samples"] else 0
            stats["max_lag"] = max(stats["max_lag"], lag)
            report.json("metrics.jsonl", {"time": stamp, "elapsed_seconds": now - start, "collector_lag_seconds": lag,
                                          "system": system_sample(), "processes": [sample_process(facts, previous.get(pid), elapsed, report)
                                                                                    for pid, facts in sorted(processes.items())]})
            stats["samples"] += 1
            previous, previous_time = processes, now
            if not seen:
                report.error("process discovery", "未找到当前用户的 DSH；请先启动应用，或使用 --pid 指定进程")
                break
            stopping.wait(max(0, min(args.interval - (time.monotonic() - now), args.duration - (time.monotonic() - start))))
    except (OSError, ValueError) as error:
        failed = True
        report.error("collector", error)
    finally:
        for trace in traces:
            try:
                trace.close()
            except (OSError, subprocess.TimeoutExpired) as error:
                report.error("strace shutdown", error)
        for sig, handler in previous_signals.items():
            signal.signal(sig, handler)
    collect_logs(report, locations)
    stats.update(ended=timestamp(), elapsed=time.monotonic() - start, remote_peers=sorted(peers))
    write_summary(report, args, stats)
    archive = report.root.with_name(report.root.name + ".tar.gz")
    with archive.open("xb") as output:
        with tarfile.open(fileobj=output, mode="w:gz") as bundle:
            bundle.add(str(report.root), arcname=report.root.name)
    if os.geteuid() == 0 and uid != 0:
        # Only files created by this collection change owner; the application is untouched.
        for path in list(report.root.iterdir()) + [archive, report.root]:
            os.chown(str(path), uid, -1, follow_symlinks=False)
    print("采集完成：{}\n压缩包：{}".format(report.root / "SUMMARY.txt", archive), flush=True)
    return 1 if failed else 0 if seen else 2


def main():
    parser = argparse.ArgumentParser(description="DSH 麒麟/Linux 离线诊断；支持 ARM64 和 x86_64，无第三方 Python 依赖。")
    parser.add_argument("--duration", type=int, default=180, help="观察秒数，1–3600，默认 180")
    parser.add_argument("--interval", type=float, default=1, help="采样间隔秒数，0.2–60，默认 1")
    parser.add_argument("--pid", type=int, help="只观察指定 DSH 主进程或 Host 及其后代；默认发现当前用户全部 DSH")
    parser.add_argument("--output-dir", default=".", help="诊断目录和压缩包的父目录，默认当前目录")
    parser.add_argument("--log-dir", action="append", default=[], help="额外的应用日志目录；可重复，不扫描会话或配置文件")
    parser.add_argument("--trace-host", action="store_true", help="用已有 strace 观察 Host stderr；需 ptrace 权限，会影响时序")
    args = parser.parse_args()
    if not 1 <= args.duration <= 3600 or not 0.2 <= args.interval <= 60 or (args.pid is not None and args.pid <= 0):
        parser.error("duration、interval 或 pid 超出允许范围")
    try:
        return collect(args)
    except (OSError, ValueError) as error:
        print("诊断未完成：{}；已生成的文件保留在输出目录。".format(redact(str(error))), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
