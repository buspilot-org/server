# Keeping the threat model in step

[`threat-model.md`](../../threat-model.md) is written by hand and decides. `threat-model.yaml` and `threat-model.json` are made from it, and the YAML holds a hash of its text. So after **every** change to `threat-model.md`, also a merge, make the other two again and commit all three.

## Setup (once)

Needs Python 3.12 or newer. From the root of the repository:

```bash
git clone https://github.com/alpha-omega-security/threat-model.git .threat-model/plugin
```

```bash
git -C .threat-model/plugin checkout 192fd60cd0afe8851128ce4c68ed68c174c11948
```

```bash
python3 -m venv .threat-model/venv && .threat-model/venv/bin/pip install -r scripts/threat-model/requirements.txt
```

Git ignores `.threat-model/`. The commit is the one that section 1.1 of the model names; a newer plugin may expect other files. To move to another one, change it in section 1.1, in `.github/workflows/threat-model.yml` and here.

## After a change to threat-model.md

```bash
.threat-model/venv/bin/python scripts/threat-model/regenerate.py
```

This corrects the counts in the text (section 1.1 and "Coverage" in section 1.7) and writes the YAML and the JSON.

**Something new** (a property, a limit, a setting, an output, …) needs a few fields that the text does not say, such as the components it belongs to. The script writes `TODO` there and names the entries: fill them in `threat-model.yaml`, look at a similar entry, and run it again. What you filled in stays. Side effects, misuses and components exist only in the YAML; add those there by hand. A new dependency (section 1.9) gets the usual values without a `TODO`; check them.

**After a merge conflict:** solve it in `threat-model.md` and take the other two files from `main`:

```bash
git checkout origin/main -- threat-model.yaml threat-model.json
```

Run the script. Then compare with your side, before you commit the merge:

```bash
git diff HEAD -- threat-model.yaml threat-model.json
```

Lines with `-` are what your side had. The script asks for new entries with `TODO`, but it **cannot** know about your changes to fields that only the YAML has (components, side effects, misuses, a property's `conditions`) or only the JSON (`description`, the texts of `trust_boundaries`): put those back by hand and run the script again.

## The check

`.github/workflows/threat-model.yml` runs when a change touches the model, a file it cites by line, or this folder. The same on your machine:

```bash
.threat-model/venv/bin/python scripts/threat-model/check.py --base origin/main
```

| Finding | Result | What to do |
| --- | --- | --- |
| The plugin's validator finds an error, for example a wrong hash, or a new citation of a line that is no code | fails | Run `regenerate.py`. If it still fails, the message names the place in the text. |
| Wrong counts in the text | fails | Run `regenerate.py`. |
| A line the model cites (`path/file.ts:12`) has another text than before, is now blank or a comment, or is gone | warns | The message shows the old and the new text. Did it only move? Change the number in `threat-model.md`. Did the code change? Read the claim that cites it, and correct it if it is no longer true. Then run `regenerate.py`. |
| The YAML or the JSON say something else than the text | warns | Run `regenerate.py`. |

A moved line only warns, because most changes that move a line have nothing to do with the model. The validator alone would miss most of them: it only checks that a cited line is code, and not at all for `.sql` files. A citation that a pull request adds or changes is not compared with anything; check it by eye.
