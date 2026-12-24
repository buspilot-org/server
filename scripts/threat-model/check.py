"""Checks the threat model in a pull request, as CI does.

Fails when the plugin's validator finds an error (a wrong hash, wrong counts,
a new citation that is no code) or a count in the prose is wrong. Warns when
the text of a cited line changed, also when the line is now blank, a comment
or gone, and when threat-model.yaml or threat-model.json say something else
than the prose: most changes that move a line have nothing to do with the
model.

Usage and setup: scripts/threat-model/README.md.
"""

import argparse
import html
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

MODEL = "threat-model.md"
MODEL_FILES = (MODEL, "threat-model.yaml", "threat-model.json")
OWN_FILES = ("scripts/threat-model/", ".github/workflows/threat-model.yml")
# `path/file.ts:12` or `path/file.ts:12-20`, as the validator reads them.
CITATION = re.compile(r"`([\w./-]+\.[A-Za-z]\w*):(\d+)(?:\s*[-–]\s*(\d+))?`")
REGENERATE = "python scripts/threat-model/regenerate.py"
HELP = "How to: scripts/threat-model/README.md"


@dataclass(frozen=True)
class Citation:
    path: str
    first: int
    last: int

    def __str__(self) -> str:
        return f"{self.path}:{self.first}" + (f"-{self.last}" if self.last != self.first else "")


@dataclass(frozen=True)
class Moved:
    citation: Citation
    old: str
    new: str | None  # None: the file or the line is gone
    now_at: int | None  # where the old text is now, if at exactly one place


def git(root: Path, *args: str) -> str | None:
    run = subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=False)
    return run.stdout.decode("utf-8", "replace") if run.returncode == 0 else None


def citations(model: str) -> set[Citation]:
    return {Citation(m[1], int(m[2]), int(m[3] or m[2])) for m in CITATION.finditer(model)}


def cited_text(text: str | None, first: int, last: int) -> str | None:
    lines = (text or "").splitlines()
    if first < 1 or last < first or last > len(lines):
        return None
    return "\n".join(line.strip() for line in lines[first - 1:last])


def find_once(text: str | None, wanted: str) -> int | None:
    lines = [line.strip() for line in (text or "").splitlines()]
    parts = wanted.split("\n")
    places = [i + 1 for i in range(len(lines) - len(parts) + 1) if lines[i:i + len(parts)] == parts]
    return places[0] if len(places) == 1 and wanted.strip() else None


def moved_citations(root: Path, base: str) -> list[Moved]:
    """Citations that were there before and now point at another text."""
    before = git(root, "show", f"{base}:{MODEL}")
    if before is None:
        return []
    kept = citations(before) & citations((root / MODEL).read_text(encoding="utf-8"))
    result = []
    for citation in sorted(kept, key=str):
        old = cited_text(git(root, "show", f"{base}:{citation.path}"), citation.first, citation.last)
        if old is None:
            continue  # it was already wrong, or names a file without its folder
        file = root / citation.path
        text = file.read_text(encoding="utf-8", errors="replace") if file.is_file() else None
        new = cited_text(text, citation.first, citation.last)
        if new != old:
            result.append(Moved(citation, old, new, find_once(text, old)))
    return result


def concerned(root: Path, base: str) -> bool:
    """Whether the change touches the model, a file it cites or this check."""
    changed = git(root, "diff", "--name-only", "--no-renames", "-z", base)
    if changed is None:
        raise SystemExit(f"git cannot compare with {base}")
    before = git(root, "show", f"{base}:{MODEL}") or ""
    cited = {c.path for c in citations(before) | citations((root / MODEL).read_text(encoding="utf-8"))}
    return any(path in MODEL_FILES or path in cited or path.startswith(OWN_FILES)
               for path in changed.split("\0") if path)


# --- what the author sees ------------------------------------------------


def annotate(level: str, title: str, message: str, path: str, line: int | None = None) -> None:
    """A message in the log; on GitHub also at the file in the pull request."""
    if os.environ.get("GITHUB_ACTIONS") != "true":
        print(f"{level.upper()} {path}{f':{line}' if line else ''} {title}\n{message}\n")
        return

    def data(text: str) -> str:
        return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")

    def value(text: str) -> str:
        return data(text).replace(":", "%3A").replace(",", "%2C")

    place = f"file={value(path)}" + (f",line={line}" if line else "")
    print(f"::{level} {place},title={value(title)}::{data(message)}")


def summarise(markdown: str) -> None:
    target = os.environ.get("GITHUB_STEP_SUMMARY")
    if target:
        with open(target, "a", encoding="utf-8") as file:
            file.write(markdown + "\n")


def report_moved(moved: list[Moved]) -> None:
    if not moved:
        print("Every line the threat model cites still says the same.")
        return
    rows = []
    for item in moved:
        now = item.new if item.new is not None else "(no such line any more)"
        if item.now_at and item.now_at != item.citation.first:
            advice = f"The old text is now at line {item.now_at}: change the number in {MODEL}."
        else:
            advice = f"Read the place in {MODEL} that cites it: is it still true, and which line shows it now?"
        advice += f" Then run: {REGENERATE}"
        text = f"{MODEL} cites {item.citation}.\nold: {item.old}\nnew: {now}\n{advice}\n{HELP}"
        annotate("warning", "A line the threat model cites changed", text, item.citation.path,
                 item.citation.first if item.new is not None else None)
        rows.append(f"<p><code>{html.escape(str(item.citation))}</code></p>\n"
                    f"<pre>old: {html.escape(item.old)}\nnew: {html.escape(now)}</pre>\n"
                    f"<p>{html.escape(advice)}</p>\n")
    summarise("### Lines the threat model cites changed (a warning only)\n\n" + "\n".join(rows))


def pinned_commit(model: str) -> str:
    match = re.search(r"`([0-9a-f]{40})` \(orchestrator", model)
    if not match:
        raise SystemExit(f"{MODEL}: section 1.1 does not name the plugin's commit")
    return match.group(1)


def check_plugin(root: Path, plugin: Path) -> None:
    pin = pinned_commit((root / MODEL).read_text(encoding="utf-8"))
    head = (git(plugin, "rev-parse", "HEAD") or "").strip()
    top = (git(plugin, "rev-parse", "--show-toplevel") or "").strip()
    if head != pin or Path(top) != plugin.resolve():
        raise SystemExit(f"{plugin} is not the plugin at {pin}, the commit {MODEL} names in section 1.1. {HELP}")


def new_unresolved(root: Path, plugin: Path, base: str) -> str | None:
    """What the validator says about the citations this change added.

    One that was there before and is now blank, a comment or gone has moved.
    That is reported as a warning (report_moved).
    """
    sys.path.insert(0, str(plugin.resolve() / "tests/harness"))
    from threatmodel_eval.citations import check_citations

    before = citations(git(root, "show", f"{base}:{MODEL}") or "")
    added = CITATION.sub(
        lambda m: "" if Citation(m[1], int(m[2]), int(m[3] or m[2])) in before else m[0],
        (root / MODEL).read_text(encoding="utf-8"))
    for finding in check_citations(SimpleNamespace(text=added), root):
        if finding.check_id == "CITE.resolves" and not finding.passed:
            return f"FAIL CITE.resolves {finding.message}"
    return None


def validates(root: Path, plugin: Path, base: str) -> bool:
    run = subprocess.run(
        [sys.executable, str(plugin.resolve() / "tests/harness/validate_model.py"), *MODEL_FILES[:2],
         "--json-report", MODEL_FILES[2], "--source-root", "."],
        cwd=root, capture_output=True, text=True, check=False)
    print(run.stdout + run.stderr)
    if run.returncode:
        findings = [line.strip() for line in run.stdout.splitlines() if line.strip().startswith("FAIL")]
        cited = [line for line in findings if line.startswith("FAIL CITE.resolves")]
        if cited:
            added = new_unresolved(root, plugin, base)
            findings = [line for line in findings if line not in cited] + ([added] if added else [])
            if not findings:
                annotate("warning", "A line the threat model cites is no code any more",
                         f"{cited[0]}\nThis alone does not fail the check. Correct the line number in {MODEL}, "
                         f"then run {REGENERATE}. {HELP}", MODEL)
                return True
        message = "\n".join(findings or ["The validator did not finish, see the log."])
        fix = (f"A wrong hash or wrong counts: run {REGENERATE} and commit the three files. "
               f"CITE.resolves: correct the line number in {MODEL} first. {HELP}")
        annotate("error", "The threat model does not validate", f"{message}\n{fix}", MODEL)
        summarise(f"### The threat model does not validate\n\n<pre>{html.escape(message)}</pre>\n\n{html.escape(fix)}")
    return run.returncode == 0


def differences(old, new, place: str = "") -> list[str]:
    """Where two parsed files differ, as short paths."""
    if old == new:
        return []
    if isinstance(old, dict) and isinstance(new, dict):
        return [d for key in {**old, **new} for d in differences(old.get(key), new.get(key), f"{place}.{key}")]
    if isinstance(old, list) and isinstance(new, list) and len(old) == len(new):
        return [d for i, pair in enumerate(zip(old, new)) for d in differences(*pair, f"{place}[{i}]")]
    return [place.lstrip(".")]


def in_step(root: Path, plugin: Path) -> bool:
    """Whether the files are what regenerate.py makes. Only a wrong count fails."""
    import yaml  # needed here only: --if-concerned runs before it is installed

    from regenerate import generate

    prose = (root / MODEL).read_text(encoding="utf-8")
    new = generate(root, plugin)
    good = new.prose == prose
    if not good:
        annotate("error", "Wrong counts in the threat model",
                 f"The number of tags (section 1.1) or of input rows (section 1.7, Coverage) is wrong. "
                 f"Run {REGENERATE} and commit the three files. {HELP}", MODEL)
    stale = [f"threat-model.yaml: {d}" for d in
             differences(yaml.safe_load((root / MODEL_FILES[1]).read_text(encoding="utf-8")), yaml.safe_load(new.sidecar))
             if good or d.split(".")[0] not in ("prose_version", "confidence")]
    if new.report is not None:
        committed = json.loads((root / MODEL_FILES[2]).read_text(encoding="utf-8"))
        stale += [f"threat-model.json: {d}" for d in differences(committed, new.report)]
    if stale:
        shown = "\n".join(stale[:15]) + (f"\nand {len(stale) - 15} more" if len(stale) > 15 else "")
        annotate("warning", "YAML or JSON are behind the threat model",
                 f"{shown}\nRun {REGENERATE} and commit the three files. {HELP}", MODEL_FILES[1])
    return good


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", required=True, help="the commit to compare with, for example origin/main")
    parser.add_argument("--plugin", type=Path, default=Path(".threat-model/plugin"),
                        help="checkout of the threat-model plugin at the pinned commit (default: %(default)s)")
    parser.add_argument("--root", type=Path, default=Path("."), help="the repository (default: here)")
    parser.add_argument("--if-concerned", action="store_true",
                        help="only print concerned=true or false: whether the change touches the model or a cited file")
    args = parser.parse_args()
    if not (args.root / MODEL).is_file():
        raise SystemExit(f"{MODEL} is missing. If it moved, change its name in scripts/threat-model/ too.")
    # What changed since the branches parted, not what main got meanwhile.
    base = (git(args.root, "merge-base", args.base, "HEAD") or "").strip()
    if not base:
        raise SystemExit(f"git finds no common commit of {args.base} and HEAD")

    if args.if_concerned:
        print(f"concerned={'true' if concerned(args.root, base) else 'false'}")
        return 0
    check_plugin(args.root, args.plugin)
    report_moved(moved_citations(args.root, base))
    valid = validates(args.root, args.plugin, base)
    good = in_step(args.root, args.plugin)
    return 0 if valid and good else 1


if __name__ == "__main__":
    raise SystemExit(main())
