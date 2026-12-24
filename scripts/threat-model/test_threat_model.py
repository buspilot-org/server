"""Tests of check.py and regenerate.py: python -m unittest discover -s scripts/threat-model"""

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import check  # noqa: E402
import regenerate  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / ".threat-model/plugin"
CODE = "one();\nif (!allowed) return;\nthree();\n"


class Moved(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.git("init", "-q", "-b", "main")
        (self.root / "src").mkdir()
        self.write("src/a.sql", CODE)
        self.write("src/other.ts", "x\n")
        self.write(check.MODEL, "The check at `src/a.sql:2`, all of it at `src/a.sql:1-3`.\n")
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "-m", "x")

    def git(self, *args: str) -> None:
        subprocess.run(["git", "-C", str(self.root), *args], check=True)

    def write(self, path: str, text: str) -> None:
        (self.root / path).write_text(text, encoding="utf-8")

    def moved(self) -> dict[str, check.Moved]:
        return {str(m.citation): m for m in check.moved_citations(self.root, "HEAD")}

    def test_nothing_changed(self) -> None:
        self.assertEqual(self.moved(), {})

    def test_a_line_that_moved_says_where_it_is(self) -> None:
        self.write("src/a.sql", "new();\n" + CODE)
        found = self.moved()["src/a.sql:2"]
        self.assertEqual((found.old, found.new, found.now_at), ("if (!allowed) return;", "one();", 3))
        self.assertEqual(self.moved()["src/a.sql:1-3"].now_at, 2)

    def test_a_changed_line(self) -> None:
        self.write("src/a.sql", CODE.replace("!allowed", "false"))
        found = self.moved()["src/a.sql:2"]
        self.assertEqual((found.new, found.now_at), ("if (false) return;", None))

    def test_a_change_of_the_indent_is_none(self) -> None:
        self.write("src/a.sql", CODE.replace("if", "    if"))
        self.assertEqual(self.moved(), {})

    def test_a_line_or_file_that_is_gone(self) -> None:
        self.write("src/a.sql", "one();\n")
        self.assertIsNone(self.moved()["src/a.sql:2"].new)
        (self.root / "src/a.sql").unlink()
        self.assertIsNone(self.moved()["src/a.sql:2"].new)

    def test_a_corrected_citation_is_not_reported(self) -> None:
        self.write("src/a.sql", "new();\n" + CODE)
        self.write(check.MODEL, "The check at `src/a.sql:3`.\n")
        self.assertEqual(self.moved(), {})

    @unittest.skipUnless(PLUGIN.is_dir(), "needs the plugin")
    def test_only_a_new_citation_of_no_code_fails(self) -> None:
        self.write("src/b.ts", "one();\n\n")
        self.write(check.MODEL, "It is at `src/b.ts:1`.\n")
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "-m", "y")
        self.write("src/b.ts", "\n\none();\n")
        self.assertIsNone(check.new_unresolved(self.root, PLUGIN, "HEAD"))
        self.write(check.MODEL, "It is at `src/b.ts:1`, and at `src/b.ts:2`.\n")
        found = check.new_unresolved(self.root, PLUGIN, "HEAD")
        self.assertIn("src/b.ts:2 is a blank line", found)
        self.assertNotIn("src/b.ts:1", found)

    def test_what_concerns_the_model(self) -> None:
        self.assertFalse(check.concerned(self.root, "HEAD"))
        self.write("src/other.ts", "y\n")
        self.assertFalse(check.concerned(self.root, "HEAD"))
        self.write("src/a.sql", CODE + "four();\n")
        self.assertTrue(check.concerned(self.root, "HEAD"))

    def test_text_from_a_file_cannot_make_a_workflow_command(self) -> None:
        self.write("src/a.sql", CODE.replace("if (!allowed) return;", "::error::x%0A"))
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}), contextlib.redirect_stdout(out):
            os.environ.pop("GITHUB_STEP_SUMMARY", None)
            check.report_moved(list(self.moved().values()))
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertTrue(all(line.startswith("::warning file=src/a.sql,") for line in lines))
        self.assertIn("x%250A", out.getvalue())


class Regenerated(unittest.TestCase):
    """On the real files, in memory."""

    def setUp(self) -> None:
        self.prose = (ROOT / check.MODEL).read_text(encoding="utf-8")
        self.sidecar = (ROOT / "threat-model.yaml").read_text(encoding="utf-8")

    def make(self, prose: str) -> str:
        prose, counts = regenerate.with_counts(prose)
        return regenerate.sidecar_text(prose, counts, self.sidecar)

    def test_a_second_run_changes_nothing(self) -> None:
        first = self.make(self.prose)
        self.sidecar = first
        self.assertEqual(self.make(self.prose), first)

    def test_wrong_counts_are_corrected(self) -> None:
        right, counts = regenerate.with_counts(self.prose)
        wrong = right.replace(f"{counts['documented']} documented", "1 documented", 1)
        self.assertNotEqual(wrong, right)
        self.assertEqual(regenerate.with_counts(wrong)[0], right)

    def test_something_new_asks_for_what_the_prose_does_not_say(self) -> None:
        new = "- **`P-NEW`** — new. Symptom: `info-leak`. Tier: security-critical. *(documented, README \"New\")*\n"
        prose = self.prose.replace("\n- **`P-", f"\n{new}- **`P-", 1)
        self.assertIn("properties_claimed: P-NEW", regenerate.todos(self.make(prose)))

    def test_the_word_todo_in_a_sentence_asks_for_nothing(self) -> None:
        self.assertFalse(regenerate.has_todo({"statement": "The TODO list is public", "components": ["database"]}))
        self.assertTrue(regenerate.has_todo({"statement": "x", "components": ["TODO"]}))

    def test_a_tag_in_another_form_is_named(self) -> None:
        with self.assertRaisesRegex(SystemExit, "maintainer, Dec 2026.*YYYY-MM"):
            regenerate.provenance("x *(maintainer, Dec 2026)*")


if __name__ == "__main__":
    unittest.main()
