import base64
import json
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
import sync_claude_contexts as sc  # noqa: E402

PNG = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF, 0xFE, 0x00, 0x80])
SVG = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>'
MD = "# skill\n"


class InstallTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.claude = pathlib.Path(tmp.name) / ".claude"
        for name, value in {
            "CLAUDE_DIR": self.claude,
            "CONTEXTS_DIR": self.claude / "contexts",
            "SKILLS_DIR": self.claude / "skills",
            "COMMANDS_DIR": self.claude / "commands",
            "CLAUDE_MD": self.claude / "CLAUDE.md",
            "BACKUPS_DIR": self.claude / "backups",
        }.items():
            patcher = mock.patch.object(sc, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for name in ("ensure_cowork_hook", "update_claude_md"):
            patcher = mock.patch.object(sc, name)
            patcher.start()
            self.addCleanup(patcher.stop)

    def installed(self, rel):
        return (self.claude / rel).read_bytes()


class FileTypeTests(unittest.TestCase):
    def test_assets_and_markdown_are_synced_other_types_are_not(self):
        for path in ("a/b.md", "a/b.png", "a/b.JPG", "a/b.jpeg", "a/b.svg"):
            self.assertTrue(sc.is_synced_type(path), path)
        for path in ("a/b.exe", "a/b.py", "a/b"):
            self.assertFalse(sc.is_synced_type(path), path)

    def test_only_assets_are_binary(self):
        self.assertTrue(sc.is_binary("a/logo.svg"))
        self.assertTrue(sc.is_binary("a/logo.PNG"))
        self.assertFalse(sc.is_binary("a/SKILL.md"))


class WorkerModeTests(InstallTestCase):
    def sync(self, files):
        manifest = json.dumps({"synced_at": "t", "files": files}).encode()
        with mock.patch.object(sc, "http_get", return_value=manifest):
            sc.sync_from_worker("https://worker.test", "key", dry_run=False)

    def test_base64_assets_are_written_byte_for_byte(self):
        self.sync({
            "skills/m/SKILL.md": {"content": MD, "encoding": "utf-8"},
            "skills/m/assets/logo.png": {"content": base64.b64encode(PNG).decode(), "encoding": "base64"},
            "skills/m/assets/logo.svg": {"content": base64.b64encode(SVG).decode(), "encoding": "base64"},
        })
        self.assertEqual(self.installed("skills/m/SKILL.md").decode(), MD)
        self.assertEqual(self.installed("skills/m/assets/logo.png"), PNG)
        self.assertEqual(self.installed("skills/m/assets/logo.svg"), SVG)

    def test_manifest_entries_without_encoding_install_as_text(self):
        self.sync({"contexts/index.md": {"content": "idx"}})
        self.assertEqual(self.installed("contexts/index.md"), b"idx")

    def test_paths_outside_managed_directories_are_ignored(self):
        self.sync({"elsewhere/logo.png": {"content": base64.b64encode(PNG).decode(), "encoding": "base64"}})
        self.assertFalse((self.claude / "elsewhere").exists())


class GitHubModeTests(InstallTestCase):
    def test_assets_download_as_bytes_and_markdown_as_text(self):
        tree = {"tree": [
            {"type": "blob", "path": "skills/m/SKILL.md"},
            {"type": "blob", "path": "skills/m/assets/logo.png"},
            {"type": "blob", "path": "skills/m/assets/logo.svg"},
            {"type": "blob", "path": "skills/m/assets/run.exe"},
            {"type": "blob", "path": "README.md"},
        ]}
        bodies = {
            "SKILL.md": MD.encode(),
            "logo.png": PNG,
            "logo.svg": SVG,
        }

        def fake_get(url, headers):
            if "/git/trees/" in url:
                return json.dumps(tree).encode()
            return bodies[url.rsplit("/", 1)[1]]

        with mock.patch.object(sc, "http_get", side_effect=fake_get):
            sc.sync_from_github("token", "akka/org-ai-contexts", "main", dry_run=False)

        self.assertEqual(self.installed("skills/m/SKILL.md").decode(), MD)
        self.assertEqual(self.installed("skills/m/assets/logo.png"), PNG)
        self.assertEqual(self.installed("skills/m/assets/logo.svg"), SVG)
        self.assertFalse((self.claude / "skills/m/assets/run.exe").exists())


if __name__ == "__main__":
    unittest.main()
