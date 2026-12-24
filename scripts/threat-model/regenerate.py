"""Brings threat-model.yaml and threat-model.json up to date with threat-model.md.

The prose (threat-model.md) is canonical. This script
  1. counts the provenance tags and the rows of the input table and corrects
     the numbers in the prose,
  2. writes threat-model.yaml again from the tables and lists of the prose,
  3. writes threat-model.json with the plugin's exporter.

What the prose does not say (the components of a property, what a setting
affects, side effects, misuses, texts of the trust boundaries) is taken over
from the committed YAML and JSON, by ID. For a new row the script writes TODO
in those fields and says so: fill them in threat-model.yaml, run it again.

Usage and setup: scripts/threat-model/README.md.
"""

import argparse
import hashlib
import json
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

import yaml

KINDS = ("documented", "maintainer", "inferred", "assumption")
TODO = "TODO"
# A tag at the end of a claim, *(documented, README "Riders")*, and the looser
# form the validator counts.
FULL_TAG = re.compile(r"\*\((documented|maintainer|inferred|assumption),\s*(.*?)\)\*", re.S)
COUNTED_TAG = re.compile(r"\((documented|maintainer|inferred|assumption)(?:,\s*([^)]*?))?\)", re.I)


def fail(message: str) -> None:
    raise SystemExit(f"threat-model.md: {message}")


# --- reading the prose ---------------------------------------------------


def section(prose: str, number: str) -> str:
    match = re.search(rf"^## {re.escape(number)} .*?$(.*?)(?=^## )", prose, re.S | re.M)
    if not match:
        fail(f"section {number} not found")
    return match.group(1)


def tables(text: str) -> list[list[list[str]]]:
    """The rows of every table in the text, without its two heading lines."""
    found, current = [], []
    for line in [*text.splitlines(), ""]:
        if line.startswith("|"):
            current.append(line)
        elif current:
            found.append([[cell.strip() for cell in re.split(r"(?<!\\)\|", row.strip())[1:-1]] for row in current[2:]])
            current = []
    return found


def table(prose: str, number: str, columns: int, index: int = 0) -> list[list[str]]:
    found = tables(section(prose, number))
    if len(found) <= index:
        fail(f"section {number} has no table {index + 1}")
    for row in found[index]:
        if len(row) != columns:
            fail(f"section {number}: a row has {len(row)} cells instead of {columns}: {row[0][:80]}")
    return found[index]


def bullets(text: str, prefix: str) -> list[tuple[str, str]]:
    """The items of a list whose bullets start with **`PREFIX-…`** —."""
    pattern = rf"^- \*\*`({prefix}-[A-Z0-9-]+)`\*\* — (.*?)(?=^- \*\*`{prefix}-|^#|\Z)"
    return [(m.group(1), m.group(2)) for m in re.finditer(pattern, text, re.S | re.M)]


def plain(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("`", "").replace("**", "")).strip()


def untagged(text: str) -> str:
    return re.sub(r"\s+([.;,])(?=\s|$)", r"\1", plain(FULL_TAG.sub("", text))).strip()


def slug(text: str, length: int = 60) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower())[:length].strip("-")


def provenance(text: str) -> dict:
    match = FULL_TAG.search(text)
    if not match:
        fail(f"no provenance tag in: {text[:160]}")
    kind, detail = match.group(1), plain(match.group(2))
    if kind == "documented":
        return {"kind": kind, "source": detail}
    wanted, field = (r"^\d{4}-\d{2}", "date") if kind == "maintainer" else (r"Q\d+", "question_id")
    found = re.search(wanted, detail)
    if not found:
        form = "maintainer, YYYY-MM" if kind == "maintainer" else f"{kind}, Q<number>"
        fail(f"the tag '({kind}, {detail})' should look like ({form})")
    return {"kind": kind, field: found.group(0)}


def bold(cell: str) -> str:
    """The name in bold at the start of a cell, without what follows it."""
    match = re.match(r"\*\*(.+?)\*\*", cell)
    return match.group(1) if match else cell


def items(cell: str) -> list[str]:
    return [] if plain(cell) == "—" else [part.strip() for part in untagged(cell).split(";") if part.strip()]


# --- the parts of the YAML -----------------------------------------------


def component_of(entry: str, edge: list[str]) -> str:
    """The family of a new entry point, where its name says it."""
    function = re.search(r"/functions/v1/([a-z-]+)", entry)
    if function and f"edge-{function.group(1)}" in edge:
        return f"edge-{function.group(1)}"
    if "/v1/positions" in entry:
        return "engine-positions"
    if re.search(r"(GET|POST) /v1/", entry):
        return "engine-live"
    if re.match(r"[a-z_]+\(", entry) or "Data API" in entry:
        return "database"
    return TODO


def entry_points(prose: str, old: list[dict], components: list[str]) -> list[dict]:
    known = {entry["id"]: entry for entry in old}
    result: dict[str, dict] = {}
    for entry, operand, attacker, kinds, enforce, source in table(prose, "1.7", 6):
        name, duty = untagged(entry), untagged(enforce)
        if name in known:
            component = known[name]["component"]
        else:
            component = component_of(name, components)
        parameter = {
            "name": untagged(operand),
            "attacker_controllable": plain(attacker).lower().startswith("yes"),
            "control_kinds": [kind.strip() for kind in plain(kinds).replace("—", "data").split(",")],
            "caller_must_enforce": duty,
            "provenance": provenance(source),
        }
        if not duty.startswith("none — "):
            before = {p["name"]: p for p in known.get(name, {}).get("parameters", [])}.get(parameter["name"], {})
            made = f"ob-{hashlib.sha1(duty.encode()).hexdigest()[:6]}-{slug(duty, 30)}"
            parameter["obligation_id"] = before.get("obligation_id", made)
        result.setdefault(name, {"component": component, "id": name, "parameters": []})["parameters"].append(parameter)
    return list(result.values())


def contract_dimensions(prose: str) -> list[dict]:
    result = []
    for component, dimension, status, conditions, route, source in table(prose, "1.7", 6, 1):
        row = {"component": component, "dimension": re.sub(r"[ /]+", "-", dimension)}
        if status.startswith("N/A"):
            reason = plain(status[3:]).lstrip("— ") or "does not apply to this family"
            row.update(status="not-applicable", conditions=reason)
        else:
            target = re.search(r"`([PD]-[A-Z0-9-]+)`", route)
            if not target:
                fail(f"contract matrix, {component} / {dimension}: no P- or D- ID in the route")
            row.update(status=status, conditions=untagged(conditions), property_id=target.group(1))
        row["provenance"] = provenance(source)
        result.append(row)
    return result


def outputs(prose: str, old: list[dict]) -> list[dict]:
    known = {entry["channel"]: entry for entry in old}
    result = []
    for channel, component, _taint, not_assume, source in table(prose, "1.8", 5):
        name = untagged(channel)
        before = known.get(name, {})
        family = plain(component).split(",")[0].strip().replace("engine-*", "engine-positions")
        row = {
            "channel": name,
            "component": before.get("component", family),
            "taint": before.get("taint", TODO),
            "taint_provenance": provenance(source),
            "invariants": before.get("invariants", []),
            "downstream_must_not_assume": [],
        }
        if plain(not_assume) != "—":
            old_ids = [entry["id"] for entry in before.get("downstream_must_not_assume", [])]
            row["downstream_must_not_assume"].append({
                "id": old_ids[0] if old_ids else f"nma-{slug(name, 50)}",
                "statement": untagged(not_assume),
                "provenance": provenance(source),
            })
        result.append(row)
    return result


def adversaries(prose: str) -> list[dict]:
    return [
        {
            "name": slug(plain(bold(actor)).split("(")[0]),
            "scope": "in" if plain(scope).startswith("yes") else "out",
            "capabilities": items(holds),
            "excluded_capabilities": items(excluded),
            "goals": items(goals),
            "provenance": provenance(source),
        }
        for actor, scope, holds, excluded, goals, source in table(prose, "1.10", 6)
    ]


def dependencies(prose: str, old: list[dict]) -> list[dict]:
    known = {entry["name"]: entry for entry in old}
    fixed = {
        "relied_on_properties": [],
        "caller_obligations_acknowledged": [],
        "adversary_capabilities_forwarded": [],
        "outputs_consumed": [],
        "covered_here": False,
        "violation_disposition": "OUT-OF-MODEL: dependency-contract",
    }
    result = []
    for name, purpose, _violation, source in table(prose, "1.9", 4):
        key = slug(untagged(name).split("(")[0])
        before = known.get(key, {})
        kept = {field: before.get(field, default) for field, default in fixed.items()}
        result.append({"name": key, "relied_on_for": untagged(purpose), **kept, "provenance": provenance(source)})
    return result


def build_flags(prose: str, old: list[dict]) -> list[dict]:
    known = {entry["name"]: entry for entry in old}
    result = []
    for name, _where, default, _effect, posture, source in table(prose, "1.6", 6):
        key = untagged(name)
        before = known.get(key)
        stance = "dev-only" if plain(posture).startswith("dev-only") else "supported"
        affects = before["affects_properties"] if before else [{"property_id": TODO, "effect": "narrows"}]
        result.append({
            "name": key,
            "default": untagged(default),
            "security_relevant": bool(affects),
            "maintainer_stance": before["maintainer_stance"] if before else stance,
            "affects_properties": affects,
            "provenance": provenance(source),
        })
    return result


def properties_claimed(prose: str, old: list[dict]) -> list[dict]:
    known = {entry["id"]: entry for entry in old}
    body = re.split(r"^### ", section(prose, "1.11"), flags=re.M)[0]
    result = []
    for key, text in bullets(body, "P"):
        before = known.get(key, {})
        tier = re.search(r"Tier: ([a-z-]+)", text)
        symptoms = re.search(r"Symptom: (.*?)\. Tier", text, re.S)
        if not tier or not symptoms:
            fail(f"{key}: no 'Symptom: … . Tier: …'")
        result.append({
            "id": key,
            "components": before.get("components", [TODO]),
            "kind": before.get("kind", TODO),
            "conditions": before.get("conditions", TODO),
            "tier": tier.group(1),
            "violation_symptoms": re.findall(r"`([a-z-]+)`", symptoms.group(1)),
            "provenance": provenance(text),
        })
    return result


def properties_disclaimed(prose: str, old: list[dict]) -> list[dict]:
    known = {entry["id"]: entry for entry in old}
    return [
        {
            "id": plain(key),
            "components": known.get(plain(key), {}).get("components", [TODO]),
            "statement": untagged(statement),
            "conditions": untagged(conditions),
            "tier": plain(tier),
            "false_friend": plain(false_friend).startswith("yes"),
            "provenance": provenance(source),
        }
        for key, statement, conditions, tier, false_friend, source in table(prose, "1.12", 6)
    ]


def responsibilities(prose: str, old: list[dict]) -> list[dict]:
    known = {entry["id"]: entry for entry in old}
    return [
        {
            "id": key,
            "component": known.get(key, {}).get("component", TODO),
            "statement": untagged(text),
            "enforces": known.get(key, {}).get("enforces", [TODO]),
            "provenance": provenance(text),
        }
        for key, text in bullets(section(prose, "1.13"), "R")
    ]


def non_findings(prose: str) -> list[dict]:
    return [
        {
            "id": plain(key),
            "components": [part.strip() for part in plain(component).split(",")],
            "symptom": plain(symptom),
            "tool_pattern": untagged(report),
            "conditions": untagged(conditions),
            "discharged_by": re.findall(r"`([PD]-[A-Z0-9-]+)`", discharged),
            "provenance": provenance(source),
        }
        for key, component, symptom, report, conditions, discharged, source in table(prose, "1.15", 7)
    ]


# --- writing -------------------------------------------------------------


def with_counts(prose: str) -> tuple[str, dict[str, int]]:
    counts = dict.fromkeys(KINDS, 0)
    for match in COUNTED_TAG.finditer(prose.replace(section(prose, "1.1"), "")):
        counts[match.group(1).lower()] += 1
    line = " / ".join(f"{counts[kind]} {kind}" for kind in KINDS)
    prose, found = re.subn(" / ".join(rf"\d+ {kind}" for kind in KINDS), line, prose, count=1)
    if not found:
        fail("section 1.1 has no line with the counts (… documented / … maintainer / …)")
    rows = len(table(prose, "1.7", 6))
    prose, found = re.subn(r"Coverage: \d+ rows", f"Coverage: {rows} rows", prose, count=1)
    if not found:
        fail("section 1.7 has no 'Coverage: … rows'")
    return prose, counts


class Dumper(yaml.SafeDumper):
    def ignore_aliases(self, data) -> bool:
        return True


def sidecar_text(prose: str, counts: dict[str, int], old_text: str) -> str:
    old = yaml.safe_load(old_text)
    families = [component["name"] for component in old["components"]]
    new = dict(old)
    new.update(
        prose_version=f"threat-model.md@sha256:{hashlib.sha256(prose.encode()).hexdigest()}",
        confidence=counts,
        entry_points=entry_points(prose, old["entry_points"], families),
        contract_dimensions=contract_dimensions(prose),
        outputs=outputs(prose, old["outputs"]),
        adversaries=adversaries(prose),
        dependencies=dependencies(prose, old["dependencies"]),
        build_flags=build_flags(prose, old["build_flags"]),
        properties_claimed=properties_claimed(prose, old["properties_claimed"]),
        properties_disclaimed=properties_disclaimed(prose, old["properties_disclaimed"]),
        downstream_responsibilities=responsibilities(prose, old["downstream_responsibilities"]),
        known_non_findings=non_findings(prose),
    )
    heading = old_text.split("schema:", 1)[0]
    return heading + yaml.dump(new, Dumper=Dumper, sort_keys=False, allow_unicode=True, width=120)


def has_todo(value) -> bool:
    """Whether a field is exactly TODO (the word inside a sentence is fine)."""
    if isinstance(value, dict):
        return any(map(has_todo, value.values()))
    return any(map(has_todo, value)) if isinstance(value, list) else value == TODO


def todos(text: str) -> list[str]:
    """What still says TODO, by section and ID."""
    result = []
    for name, value in yaml.safe_load(text).items():
        for entry in value if isinstance(value, list) else []:
            if has_todo(entry):
                result.append(f"{name}: {entry.get('id') or entry.get('name') or entry.get('channel')}")
    return result


def export_json(root: Path, plugin: Path, prose: str, sidecar: str, old: dict) -> tuple[dict, list[str]]:
    """The exporter's JSON, with the texts it cannot derive from the old one."""
    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        (folder / "threat-model.md").write_text(prose, encoding="utf-8")
        (folder / "threat-model.yaml").write_text(sidecar, encoding="utf-8")
        target = folder / "threat-model.json"
        run = subprocess.run(
            [sys.executable, str(plugin.resolve() / "tests/harness/export_json.py"),
             str(folder / "threat-model.md"), str(folder / "threat-model.yaml"),
             "--repository", old["repository"], "--commit", old["commit"], "--date", old["date"],
             "--source-root", str(root.resolve()), "--out", str(target)],
            capture_output=True, text=True, check=False)
        if run.returncode or not target.exists():
            raise SystemExit(f"The plugin's exporter failed:\n{run.stdout}{run.stderr}")
        new = json.loads(target.read_text(encoding="utf-8"))
    new["description"] = old["description"]
    texts = {entry["component"]: entry for entry in old["trust_boundaries"]}
    missing = []
    for entry in new["trust_boundaries"]:
        if entry["component"] in texts:
            entry.update(texts[entry["component"]])
        elif not entry.get("boundary"):
            missing.append(f"trust_boundaries: {entry['component']}")
    # The exporter sorts some lines of §1.5 the wrong way round.
    does_not, assumes = new["environment"]["does_not"], new["environment"]["assumes"]
    for line in [line for line in does_not if line in old["environment"]["assumes"]]:
        does_not.remove(line)
        assumes.insert(min(old["environment"]["assumes"].index(line), len(assumes)), line)
    return new, missing


@dataclass
class Generated:
    """The three files as they should be, and what a person has to add."""

    prose: str
    sidecar: str
    report: dict | None  # None while the YAML has TODO fields
    todo: list[str]
    missing: list[str]


def generate(root: Path, plugin: Path) -> Generated:
    """Works the files out without writing them."""
    prose, counts = with_counts((root / "threat-model.md").read_text(encoding="utf-8"))
    try:
        sidecar = sidecar_text(prose, counts, (root / "threat-model.yaml").read_text(encoding="utf-8"))
        old = json.loads((root / "threat-model.json").read_text(encoding="utf-8"))
    except (yaml.YAMLError, json.JSONDecodeError) as error:
        raise SystemExit(
            f"threat-model.yaml or threat-model.json cannot be read: {error}\n"
            "After a merge conflict: see \"After a merge conflict\" in scripts/threat-model/README.md") from error
    todo = todos(sidecar)
    if todo:
        return Generated(prose, sidecar, None, todo, [])
    report, missing = export_json(root, plugin, prose, sidecar, old)
    return Generated(prose, sidecar, report, [], missing)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--plugin", type=Path, default=Path(".threat-model/plugin"),
                        help="checkout of the threat-model plugin at the pinned commit (default: %(default)s)")
    parser.add_argument("--root", type=Path, default=Path("."), help="the repository (default: here)")
    args = parser.parse_args()

    new = generate(args.root, args.plugin)
    (args.root / "threat-model.md").write_text(new.prose, encoding="utf-8")
    (args.root / "threat-model.yaml").write_text(new.sidecar, encoding="utf-8")
    if new.todo:
        print("New in threat-model.md. Fill in the TODO fields in threat-model.yaml, then run this again:")
        print("\n".join(f"  {line}" for line in new.todo))
        return 1
    text = json.dumps(new.report, ensure_ascii=False, indent=2) + "\n"
    (args.root / "threat-model.json").write_text(text, encoding="utf-8")
    if new.missing:
        print("Write these texts in threat-model.json by hand:")
        print("\n".join(f"  {line}" for line in new.missing))
        return 1
    print("threat-model.yaml and threat-model.json now match threat-model.md.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
