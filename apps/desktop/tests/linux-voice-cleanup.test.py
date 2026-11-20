"""Exercise package removal against disposable user homes, never real profiles."""

import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).resolve().parents[1] / "scripts" / "linux-voice-cleanup.py"
SPEC = importlib.util.spec_from_file_location("voice_cleanup", SOURCE)
cleanup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cleanup)


class UserCleanupTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="dsh-voice-removal-")
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name).resolve()
        self.voice = self.home.joinpath(*cleanup.VOICE_PARENT)
        self.deb = self.voice / "deb"
        self.deb.mkdir(parents=True, mode=0o700)
        self.uid = os.geteuid()
        self.marker = self.deb / cleanup.MARKER
        self.write_marker()
        (self.deb / "model.onnx").write_text("DEB voice model")

    def write_marker(self, **overrides):
        marker = {"version": 1, "application": "deepseek-harness", "edition": "deb", "uid": self.uid}
        marker.update(overrides)
        self.marker.write_text(json.dumps(marker))
        self.marker.chmod(0o600)

    def test_removes_deb_models_and_overlay_but_preserves_other_data(self):
        appimage = self.voice / "appimage"
        appimage.mkdir()
        (appimage / "model.onnx").write_text("AppImage model")
        profile = self.home / ".dsh" / "profiles" / "desktop"
        profile.mkdir(parents=True)
        (profile / "sessions.json").write_text("sessions and other plugins")
        (self.deb / "voice.patch.yml").write_text("voice settings")
        self.assertTrue(cleanup.cleanup_user(str(self.home), self.uid))
        self.assertFalse(self.deb.exists())
        self.assertEqual((appimage / "model.onnx").read_text(), "AppImage model")
        self.assertEqual((profile / "sessions.json").read_text(), "sessions and other plugins")
        self.assertFalse(cleanup.cleanup_user(str(self.home), self.uid))

    def test_ignores_environment_home_and_dsh_home(self):
        unrelated = self.home / "unrelated"
        unrelated.mkdir()
        (unrelated / "important").write_text("keep")
        with patch.dict(os.environ, {"HOME": str(unrelated), "DSH_HOME": str(unrelated)}):
            cleanup.cleanup_user(str(self.home), self.uid)
        self.assertEqual((unrelated / "important").read_text(), "keep")

    def test_preserves_unmarked_or_foreign_directories(self):
        self.marker.unlink()
        self.assertFalse(cleanup.cleanup_user(str(self.home), self.uid))
        self.assertTrue(self.deb.exists())
        for overrides in ({"edition": "appimage"}, {"uid": self.uid + 1}, {"version": 2}):
            with self.subTest(overrides=overrides):
                self.write_marker(**overrides)
                with self.assertRaises(ValueError):
                    cleanup.cleanup_user(str(self.home), self.uid)
                self.assertTrue((self.deb / "model.onnx").exists())

    def test_rejects_symlink_root_and_marker(self):
        actual = self.voice / "kept"
        self.deb.rename(actual)
        self.deb.symlink_to(actual, target_is_directory=True)
        with self.assertRaises(OSError):
            cleanup.cleanup_user(str(self.home), self.uid)
        self.assertTrue((actual / "model.onnx").exists())
        self.deb.unlink()
        actual.rename(self.deb)
        actual_marker = self.home / "marker.json"
        self.marker.rename(actual_marker)
        self.marker.symlink_to(actual_marker)
        with self.assertRaises(OSError):
            cleanup.cleanup_user(str(self.home), self.uid)
        self.assertTrue((self.deb / "model.onnx").exists())

    def test_rejects_links_below_home_but_allows_system_home_links(self):
        alias = self.home.parent / (self.home.name + "-alias")
        alias.symlink_to(self.home, target_is_directory=True)
        self.addCleanup(alias.unlink)
        self.assertTrue(cleanup.cleanup_user(str(alias), self.uid))
        self.deb.mkdir(mode=0o700)
        self.write_marker()
        real_local = self.home / "kept-local"
        (self.home / ".local").rename(real_local)
        (self.home / ".local").symlink_to(real_local, target_is_directory=True)
        with self.assertRaises(OSError):
            cleanup.cleanup_user(str(self.home), self.uid)
        self.assertTrue(real_local.joinpath("share", "deepseek-harness", "voice", "deb").exists())

    def test_removes_nested_links_without_following_their_targets(self):
        retained = self.home / "retained"
        retained.mkdir()
        (retained / "model.onnx").write_text("not DEB data")
        (self.deb / "linked-directory").symlink_to(retained, target_is_directory=True)
        (self.deb / "linked-file").symlink_to(retained / "model.onnx")
        cleanup.cleanup_user(str(self.home), self.uid)
        self.assertEqual((retained / "model.onnx").read_text(), "not DEB data")

    def test_rejects_writable_or_nonregular_markers_without_blocking(self):
        self.marker.chmod(0o666)
        with self.assertRaises(PermissionError):
            cleanup.cleanup_user(str(self.home), self.uid)
        self.marker.unlink()
        os.mkfifo(self.marker, mode=0o600)
        with self.assertRaises(PermissionError):
            cleanup.cleanup_user(str(self.home), self.uid)
        self.assertTrue((self.deb / "model.onnx").exists())

    def test_does_not_follow_path_traversal(self):
        with self.assertRaises(ValueError):
            cleanup.open_directory(str(self.home / ".local" / ".."))


class LifecycleTests(unittest.TestCase):
    def test_upgrade_reinstall_and_failed_operations_do_not_inspect_or_clean(self):
        with patch.object(cleanup, "installed_processes") as inspect, patch.object(cleanup, "cleanup_account") as remove:
            for stage in ("before-remove", "after-remove"):
                for action in ("upgrade", "failed-upgrade", "abort-upgrade", "abort-install", "disappear", "configure", ""):
                    self.assertEqual(cleanup.main(stage, action), 0)
            inspect.assert_not_called()
            remove.assert_not_called()

    def test_running_deb_blocks_removal_and_retains_models_on_postrm(self):
        with patch.object(cleanup, "installed_processes", return_value=[23]), patch.object(cleanup, "cleanup_account") as remove:
            self.assertEqual(cleanup.main("before-remove", "remove"), 1)
            self.assertEqual(cleanup.main("after-remove", "remove"), 0)
            self.assertEqual(cleanup.main("after-remove", "purge"), 0)
            remove.assert_not_called()

    def test_process_inspection_failure_blocks_removal_and_retains_models(self):
        with patch.object(cleanup, "installed_processes", side_effect=PermissionError("restricted proc")), patch.object(cleanup, "cleanup_account") as remove:
            self.assertEqual(cleanup.main("before-remove", "remove"), 1)
            self.assertEqual(cleanup.main("after-remove", "remove"), 0)
            remove.assert_not_called()

    def test_checks_exact_installed_executable_including_deleted_processes(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Path(directory)
            for pid, executable in (("41", cleanup.EXECUTABLE), ("42", cleanup.EXECUTABLE + " (deleted)"), ("43", "/tmp/.mount_deepseek/deepseek-harness"), ("44", cleanup.EXECUTABLE + "-other")):
                (proc / pid).mkdir()
                (proc / pid / "exe").symlink_to(executable)
            (proc / "45").mkdir()  # A process which exited before readlink.
            self.assertEqual(cleanup.installed_processes(str(proc)), [41, 42])

    def test_drops_all_privileges_before_reading_user_directories(self):
        actions = []
        account = SimpleNamespace(pw_gid=1100, pw_uid=1000, pw_dir="/home/example")
        with patch.object(cleanup.os, "fork", return_value=0), patch.object(cleanup.os, "setgroups", side_effect=lambda groups: actions.append(("groups", groups))), patch.object(cleanup.os, "setgid", side_effect=lambda gid: actions.append(("gid", gid))), patch.object(cleanup.os, "setuid", side_effect=lambda uid: actions.append(("uid", uid))), patch.object(cleanup, "cleanup_user", side_effect=lambda home, uid: actions.append(("cleanup", home, uid))), patch.object(cleanup.os, "_exit", side_effect=SystemExit):
            with self.assertRaises(SystemExit):
                cleanup.cleanup_account(account)
        self.assertEqual(actions, [("groups", []), ("gid", 1100), ("uid", 1000), ("cleanup", "/home/example", 1000)])

    def test_only_enumerates_passwd_accounts_and_skips_duplicate_uids(self):
        accounts = [SimpleNamespace(pw_uid=0, pw_dir="/root"), SimpleNamespace(pw_uid=1000, pw_dir="/home/a"), SimpleNamespace(pw_uid=1000, pw_dir="/home/duplicate"), SimpleNamespace(pw_uid=1001, pw_dir="relative"), SimpleNamespace(pw_uid=1002, pw_dir="/")]
        with patch.object(cleanup.os, "geteuid", return_value=0), patch.object(cleanup, "installed_processes", return_value=[]), patch.object(cleanup.pwd, "getpwall", return_value=accounts), patch.object(cleanup, "cleanup_account") as remove:
            self.assertEqual(cleanup.main("after-remove", "remove"), 0)
            self.assertEqual([call.args[0] for call in remove.call_args_list], accounts[:2])


if __name__ == "__main__":
    unittest.main()
