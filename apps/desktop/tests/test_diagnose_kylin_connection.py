"""Standalone collector checks: python3 apps/desktop/tests/test_diagnose_kylin_connection.py."""

import importlib.util
import json
import os
from pathlib import Path
import signal
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/diagnose-kylin-connection.py"
SPEC = importlib.util.spec_from_file_location("dsh_diagnostics", str(SCRIPT))
DIAG = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DIAG)


def wait_until(predicate, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("fixture did not reach its observable state")


def stop_child(child):
    if child.poll() is None:
        child.terminate()
    try:
        child.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.communicate(timeout=5)


class CollectorTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="dsh-diagnostic-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def test_credentials_are_removed_without_corrupting_json(self):
        report = DIAG.Report(self.root)
        report.json("result.jsonl", {
            "nested": {"message": 'connection failed: api_key="example-secret"; token=query-secret&ok=1'},
            "proxy": "http://user:proxy-secret@127.0.0.1:8080",
            "socks_proxy": "socks5h://user:socks-secret@127.0.0.1:1080",
            "auth": "Authorization: Bearer header-secret",
            "quoted": 'a "quoted" filename',
        })
        text = (report.root / "result.jsonl").read_text()
        for secret in ("example-secret", "query-secret", "proxy-secret", "socks-secret", "header-secret"):
            self.assertNotIn(secret, text)
        result = json.loads(text)
        self.assertEqual(result["quoted"], 'a "quoted" filename')
        self.assertIn("127.0.0.1:8080", result["proxy"])
        report.append("trace.log", r'write(2, "token=trace-secret\n", 19) = 19')
        self.assertNotIn("trace-secret", (report.root / "trace.log").read_text())

    def test_discovery_does_not_select_searches_or_reused_anchor_pid(self):
        self.assertEqual(DIAG.process_role(["grep", "dsh-desktop-host"], "/usr/bin/grep"), "child")
        self.assertEqual(DIAG.process_role([str(SCRIPT)], "/usr/bin/python3"), "child")
        self.assertEqual(DIAG.process_role(["/app/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js"], "/app/deepseek-harness.bin"), "host")
        uid = self.root.stat().st_uid
        records = {
            71: {"pid": 71, "ppid": 1, "uid": uid, "role": "host", "start_ticks": 22},
            72: {"pid": 72, "ppid": 71, "uid": uid, "role": "child", "start_ticks": 23},
            73: {"pid": 73, "ppid": 1, "uid": uid + 1, "role": "main", "start_ticks": 24},
        }
        for pid in records:
            (self.root / str(pid)).mkdir()
        with patch.object(DIAG, "read_process", side_effect=lambda pid, _proc: records[pid]):
            self.assertEqual(set(DIAG.discover(uid, proc=self.root)), {71, 72})
            self.assertEqual(DIAG.discover(uid, anchor=(71, 20), proc=self.root), {})

    def test_native_proc_addresses_and_process_names(self):
        encoded = int.from_bytes(bytes([127, 0, 0, 1]), sys.byteorder)
        self.assertEqual(DIAG.endpoint("{:08X}:0C08".format(encoded)), {"address": "127.0.0.1", "port": 3080})
        self.assertEqual(DIAG.address_scope("::ffff:127.0.0.1"), "loopback")
        self.assertEqual(DIAG.address_scope("192.168.1.5"), "private")
        fields = ["0"] * 22
        fields[0], fields[1], fields[11], fields[12], fields[19], fields[21] = "S", "2", "30", "40", "123", "456"
        parsed = DIAG.process_stat("1 (name (with) spaces) " + " ".join(fields))
        self.assertEqual(parsed["start_ticks"], 123)
        self.assertEqual(parsed["cpu_ticks"], 70)

    def test_log_selection_is_bounded_and_skips_configuration_and_sessions(self):
        logs = self.root / "logs"
        logs.mkdir()
        (logs / "crash.log").write_text("WebSocket timeout token=log-secret\nordinary business text\n")
        (logs / "session.jsonl").write_text("private-session-sentinel")
        (logs / "config.yml").write_text("private-config-sentinel")
        report = DIAG.Report(self.root)
        DIAG.collect_logs(report, {logs})
        text = (report.root / "existing-logs.txt").read_text()
        self.assertIn("WebSocket timeout", text)
        for forbidden in ("log-secret", "private-session-sentinel", "private-config-sentinel", "ordinary business text"):
            self.assertNotIn(forbidden, text)
        with patch.object(DIAG, "MAX_FILE_BYTES", 12):
            report.append("bounded.log", "a" * 9)
            report.append("bounded.log", "b" * 9)
        self.assertLessEqual((report.root / "bounded.log").stat().st_size, 12)
        self.assertIn("bounded.log", report.capped)
        for index in range(13):
            path = logs / ("recent-{}.log".format(index))
            path.write_text("connection event {}\n".format(index))
            os.utime(str(path), (index + 1, index + 1))
        os.utime(str(logs / "crash.log"), (0, 0))
        recent = DIAG.Report(self.root)
        DIAG.collect_logs(recent, {logs})
        text = (recent.root / "existing-logs.txt").read_text()
        self.assertEqual(text.count("diagnostic matches, last 128 KiB"), 12)
        self.assertNotIn("recent-0.log", text)
        self.assertNotIn("crash.log", text)
        self.assertLess(text.index("recent-12.log"), text.index("recent-11.log"))

    @unittest.skipUnless(sys.platform.startswith("linux"), "real /proc fixture requires Linux")
    def test_live_socket_changes_and_early_stop_preserve_the_application(self):
        entry = self.root / "node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js"
        entry.parent.mkdir(parents=True)
        ready = self.root / "ready"
        entry.write_text("""
import json, socket, sys
from pathlib import Path
listener = socket.socket()
listener.bind(('127.0.0.1', 0))
listener.listen()
client = socket.create_connection(listener.getsockname())
peer, _ = listener.accept()
Path(sys.argv[1]).write_text(json.dumps(listener.getsockname()))
for line in sys.stdin:
    if line.strip() == 'change':
        client.close(); peer.close()
        client = socket.create_connection(listener.getsockname())
        peer, _ = listener.accept()
""")
        host = subprocess.Popen([sys.executable, str(entry), str(ready)], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(stop_child, host)
        wait_until(ready.exists)
        output = self.root / "reports"
        collector = subprocess.Popen([sys.executable, str(SCRIPT), "--duration", "30", "--interval", "0.2",
                                      "--pid", str(host.pid), "--output-dir", str(output)],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(stop_child, collector)

        def records(name):
            paths = list(output.glob("dsh-diagnose-*/" + name))
            if not paths:
                return []
            try:
                return [json.loads(line) for line in paths[0].read_text().splitlines()]
            except ValueError:
                return []

        wait_until(lambda: any(row["sockets"] for row in records("sockets.jsonl")))
        host.stdin.write(b"change\n")
        host.stdin.flush()
        wait_until(lambda: any(row["event"] == "loopback_tcp_set_changed" for row in records("events.jsonl")))
        collector.send_signal(signal.SIGTERM)
        stdout, stderr = collector.communicate(timeout=10)
        self.assertEqual(collector.returncode, 0, (stdout, stderr))
        self.assertIsNone(host.poll())
        archive = next(output.glob("*.tar.gz"))
        self.assertEqual(stat.S_IMODE(archive.stat().st_mode), 0o600)
        with tarfile.open(str(archive)) as bundle:
            self.assertTrue(any(name.endswith("/SUMMARY.txt") for name in bundle.getnames()))
        metric = records("metrics.jsonl")[0]
        self.assertEqual(metric["processes"][0]["pid"], host.pid)
        for snapshot in records("sockets.jsonl"):
            self.assertTrue(all(row["pid"] == host.pid for row in snapshot["sockets"]))

    @unittest.skipUnless(sys.platform.startswith("linux"), "tracer process lifecycle requires Linux")
    def test_stderr_trace_filters_other_file_descriptors_and_stops_only_its_helper(self):
        executable = self.root / "strace-fixture"
        executable.write_text("#!" + sys.executable + "\n" + """
import signal, sys, time
stopped = False
def stop(*_):
    global stopped
    stopped = True
signal.signal(signal.SIGINT, stop)
sys.stderr.write('123 write(4, "socket-private-sentinel", 23) = 23\\n')
sys.stderr.write('124 write(2, "heartbeat token=trace-secret", 28) = 28\\n')
sys.stderr.flush()
while not stopped:
    time.sleep(0.02)
""")
        executable.chmod(0o700)
        report = DIAG.Report(self.root)
        trace = DIAG.HostTrace(str(executable), os.getpid(), report)
        self.addCleanup(trace.close)
        wait_until(lambda: (report.root / "host-stderr.log").exists())
        trace.close()
        self.assertIsNotNone(trace.process.poll())
        self.assertFalse(trace.thread.is_alive())
        text = (report.root / "host-stderr.log").read_text()
        self.assertIn("heartbeat", text)
        self.assertNotIn("socket-private-sentinel", text)
        self.assertNotIn("trace-secret", text)

    @unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("strace"), "requires an installed strace on Linux")
    def test_real_strace_observes_stderr_without_consuming_it_or_stopping_the_tracee(self):
        ready = self.root / "trace-ready"
        fixture = self.root / "trace-fixture.py"
        fixture.write_text("""
import ctypes, os, sys, time
from pathlib import Path
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(0x59616d61, ctypes.c_ulong(-1), 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), 'test tracee could not permit its tracer')
Path(sys.argv[1]).write_text('ready')
while True:
    os.write(2, b'heartbeat fixture token=native-trace-secret\\n')
    time.sleep(0.05)
""")
        host = subprocess.Popen([sys.executable, str(fixture), str(ready)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(stop_child, host)
        wait_until(ready.exists)
        report = DIAG.Report(self.root)
        trace = DIAG.HostTrace(shutil.which("strace"), host.pid, report)
        self.addCleanup(trace.close)
        wait_until(lambda: (report.root / "host-stderr.log").exists())
        trace.close()
        self.assertIsNone(host.poll())
        self.assertFalse(trace.thread.is_alive())
        self.assertNotIn("native-trace-secret", (report.root / "host-stderr.log").read_text())
        host.terminate()
        _, stderr = host.communicate(timeout=5)
        self.assertIn(b'heartbeat fixture token=native-trace-secret', stderr)


if __name__ == "__main__":
    unittest.main()
