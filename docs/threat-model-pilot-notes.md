# Threat-model pilot: lessons from the first Buspilot run

Date: 2026-12-02. The first draft of [`threat-model.md`](../threat-model.md)
(with `threat-model.yaml` and `threat-model.json`) was produced with the
Alpha-Omega `threat-model` plugin, version 1.2.1 at commit `192fd60`
(https://github.com/alpha-omega-security/threat-model, MIT), in draft-first
mode: the agent wrote version 1 from the repository and collected the first
wave of questions for the maintainer in §1.18. This is the pilot for the
Buspilot repositories (buspilot-org/internal#29; this repository's issue is
buspilot-org/server#80). The maintainer answered both waves (Q1–Q12) on
2026-12-02; the model is *accepted*, with no **inferred** or **assumption**
tag left, and its triage policy stays `strict`.

## Time spent

| Phase | Agent wall time | Notes |
|---|---|---|
| Read the issues, the Geolonia skill and question bank, the plugin's references and an earlier finished model | about 15 min | The `/plugin` commands were not used; the skills were copied into `.claude/skills/` from the pinned checkout and kept out of git (`.git/info/exclude`). |
| Recon and surface pass | about 20 min | About 23,700 lines in scope (32 migrations, the Engine, the Edge Function, the deployment). Two read-only subagents read the migrations and the Engine in parallel and wrote notes with `file:line` citations; the READMEs, `config.toml`, the deployment files and the GitHub settings were read directly. |
| Draft | about 30 min | Written section by section; most claims are **documented**, because the READMEs and migration headers already state the contract. |
| Backtest, sidecar, JSON export, validator | about 15 min | Synthesized only: the repository has no advisories, security-labelled issues or "by design" rulings. The validator passed on the first run. |
| Fresh-subagent review of the draft, fixes | about 20 min | A reviewer on another model found no blocking problem and about 25 corrections: properties that claimed more than their source (positions shown only when fresh holds in the Engine, not in the database policy; "nothing stored" about unknown IDs, which live as rate-limit keys; logs; retention), limits cited to READMEs that only the code states, a proposed answer on TLS the repository could not support, and repository settings that should not be listed in a public file. All were fixed before wave 1 was sent. |
| Apply wave 1, re-bind to `f3fbecd` (#82, #84: the Engine image workflow, the update timer, the review data), wave 2, `SECURITY.md` | about 30 min | Tags promoted by script; the new release path needed rows in §1.2, §1.4, §1.6, §1.7, §1.9, §1.10, §1.12 and §1.13, one property and two disclaimers. One validator round. |
| Re-binding to `2294c13`, wave 2, final fresh-subagent review and fixes | about 40 min | The final review found no blocking problem; its corrections (a property that reached past the fix's scope, quotes that were stale or only in the code, this note's stale counts) were applied before the PR was marked ready. |
| **Total** | **about 170 min agent time** | Plus the maintainer's reading of two waves. |

Counts (accepted: 232 documented / 52 maintainer / 0 inferred / 0 assumption): first draft 219 documented / 0 maintainer / 4 inferred / 39
assumption; after wave 1 and the re-binding 230 documented / 45 maintainer /
0 inferred / 6 assumption (the six wait for wave 2), counted as the
validator counts.

## Question-bank sections used

From the Geolonia bank (`geolonia-skills:threat-model-geolonia`,
`references/question-bank.md`):

- **A. Hosted service**: Q40 and Q41 (roles; the person who holds no
  credential, here the anonymous account and the holder of a device ID), Q52
  (settings outside the repository), Q53 (platform logs).
- **C. Multi-tenant service**: Q60 (the tenant boundary and its enforcement
  points), Q61 (the co-tenant), Q62 (attribute limits), Q67 (shared
  capacity), Q68 (retention), Q70 (one model for several entry points).
- **E. CLI and GitHub Action**: Q94's idea (a contributor's pull request)
  and, after buspilot-org/server#84 added the Engine image workflow, its
  trigger and token questions (Q93, Q96); the merge path is covered by Q52
  and Q74.
- **F. Infrastructure**: Q99, Q100 and Q103 applied to the Compose
  deployment and the Supabase GitHub integration, not to CDK.
- **G. Meta**: Q110 (binding), Q111 (policy), Q112 (reporting channel).

Wave 1 in the model (Q1 to Q7) maps to: Q1 ← plugin Q1–Q3 and Geolonia Q40,
Q41; Q2 ← Geolonia Q60, Q61, Q67, Q70; Q3 ← plugin Q29; Q4 ← plugin Q26; Q5 ←
Geolonia Q52, Q74, Q100; Q6 ← Geolonia Q110, Q111, Q112 and plugin Q39; Q7 is
project-specific (the four privacy promises against the code).

## What the question bank was missing

Written in the bank's style, as candidates for the Geolonia bank or a
Buspilot extension:

| Area | Buspilot question | Generic form |
|---|---|---|
| A service that reads the database with a role that bypasses RLS and re-implements the rules | Q2 (`P-LIVE-MIRRORS-RLS`, a parity test) | "We believe the service's own copy of the row-level rules is a second enforcement point, kept equal to the database's by `<test>`; a difference is `VALID` against the service. Confirm, and name the test." |
| A product promise kept by data, not by code | Q7, `D-SCHOOL-PUBLIC-BY-CHOICE` | "We believe `<promise>` holds only as long as staff choose `<setting>`; the code knows no such category. Proposed: disclaim it as a false friend and make the choice an obligation." |
| An identifier that is a credential | `D-POSITION-ID-IS-CREDENTIAL` | "We believe `<ID>` is the only credential on `<route>`; whoever learns it can act as the device. Proposed: a stated limit, with the places the ID can leak (logs, QR codes, URLs) as obligations." |
| Free accounts that multiply per-account limits | `D-ANON-ACCOUNTS-FREE` | "We believe accounts cost nothing, so every per-account limit is a per-sign-in limit; only per-IP limits bound one client. Proposed: disclaim, and name the per-IP limits." |
| Location privacy as a contract dimension | `x-location-privacy` | "We believe the service promises where and when a position is stored and shown. Proposed: an `x-location-privacy` dimension per family, with the windows and retention as properties." |
| A demo that is production | Q1 | "We believe the deployment called a demo serves real users; the model treats it as production. Confirm." |

## What did not fit

- **Length.** The validator warns at about 16,600 words (it expects 800 to
  7,000). Seven families, a 47-row input table and a 62-row matrix are what
  a multi-tenant service needs; the earlier hosted-service pilot ended at a
  similar length.
- **Library dimensions.** Recursive topology and callback execution are
  "not applicable" for every family; the two `x-` dimensions carry the
  contract that matters here (tenant isolation, location privacy).
- **The database as one family.** RLS policies, 29 client-callable RPCs,
  triggers, retention jobs and the access token hook are one family,
  `database`, because they share one release (`main`) and one boundary.
  The input table therefore groups RPCs by the guard they share.
- **Sources in a private repository.** The design notes in
  buspilot-org/internal state many of the promises, but a reader of this
  public repository cannot see them; the draft cites only this repository
  and asks in Q6 whether that is right.
- **The JSON export** needed the usual hand completion (`description`,
  `trust_boundaries`); it folds the 39 assumption tags into `inferred`
  (§1.19).

## Wave 1 (answered 2026-12-02)

Answered by the maintainer on 2026-12-02 and applied; the questions are
retired from the model and kept here. Every proposed answer was accepted,
with two changes: the TLS point of Q5 stays open (not checked on the host
yet, so the model disclaims it as `D-DB-TLS-UNVERIFIED`), and for Q7 (c)
the maintainer wants a fix, not only a disclaimer
(buspilot-org/server#87). It was fixed the same day in #89, office#62 and
#90, and the disclaimer was removed at the re-binding to `2294c13`.

- Q1 Roles and deployment context (the demo is production; self-hosting on
  the same terms). Proposed: yes.
- Q2 The operator boundary: RLS and the Engine's mirror are the two
  enforcement points; shared capacity disclaimed; one model. Proposed: yes.
- Q3 Configuration support: `LIVE_CLIENT_IP_HEADER` behind Cloudflare, no
  published port, `LOG_LEVEL=info`, the hook on; the rest unsupported.
  Proposed: yes.
- Q4 Side effects are promises. Proposed: yes.
- Q5 Settings outside the repository (no CI; who may merge to `main`;
  TLS to the pooler): operator configuration and §1.13 obligations.
  Proposed: yes; the maintainer checks `sslmode` on the host. The GitHub
  and organization settings read for this draft go to the maintainer
  directly, not into this public file.
- Q6 Reporting and meta: turn on private vulnerability reporting, add
  `SECURITY.md` after the wave, bind to `01c7b64`, `strict`, cite only this
  repository. Proposed: yes.
- Q7 The privacy promises against the code: `alert_delivery` readable by
  editors (no device, so accepted as correctness-only), the full `operator`
  row for anon (correctness-only), `progress_m` at arrival-time level (a
  deviation to fix, disclaimed until then).

## Wave 2 (answered 2026-12-02)

Answered by the maintainer on 2026-12-02, every proposed answer accepted,
and applied; the questions are retired from the model. They were: Q8 the Engine image (no signature check; the GHCR
package writer is trusted; Geolonia Q96, Q102), Q9 the demo's public review
code (R-DEMO-OPERATOR-FICTIONAL), Q10 input sizes by ruling (Geolonia Q43,
Q62), Q11 per-account and per-process limits and a Cloudflare cache rule
(Geolonia Q44, Q67), Q12 platform logs (Geolonia Q53). What they changed:
`D-IMAGE-NOT-VERIFIED` and `D-DEMO-REVIEW-CODE` rest on rulings;
`D-INPUT-SIZE` is disclaimed by ruling, so it no longer escalates under the
silence rule; two new obligations, `R-EDGE-CACHE` (Q11) and
`R-PLATFORM-LOGS` (Q12).

## Re-binding to `f3fbecd` (2026-12-02)

- **What it covers**: buspilot-org/server#82 (the app-review script now
  creates an always-due review trip and makes the seed's invite code a
  permanent review code on the demo project) and #84 (the first workflow:
  the Engine image is checked, built and pushed to GHCR, and its `main` tag
  moves only after the Supabase check run succeeded; the host follows that
  tag with `engine-update.sh` and a systemd timer, with health-checked
  rollback). Main was merged into the branch, not rebased.
- **What the bank lacked**: a question for *a host that pulls a mutable
  tag*: "We believe the host runs whatever the tag names and checks no
  signature; whoever can write the package is trusted like the operator.
  Proposed: a stated limit, signing a candidate issue." (Q8 here.) And one
  for *review or demo data in a production project*: "We believe data made
  for store reviewers (a public code, an always-due trip) lives only in a
  fictional operator. Proposed: an obligation to keep it fictional." (Q9.)
- **Own setup kept out**: public files name no host, address, path of
  our own, co-hosted service or password-manager entry; the model says "the
  host". buspilot-org/server#88 removes such details from `deploy/`; once it
  is merged, the `deploy/README.md` citations (cited by the stable heading
  "Automatic updates") are checked against main again.
- **Citations**: the re-binding changed no cited file under `engine/src` or
  `supabase/migrations`, so no `file:line` citation moved; the validator
  confirms every one resolves.

## Re-binding to `2294c13` (2026-12-02)

- **What it covers**: #88 (deployment docs and comments without the host's
  name or other services of our own setup), #89 (the staff-only views
  `staff_trip_instance` and `staff_trip`) and #90 (select on
  `trip_instance.progress_m`, `trip_instance.vehicle_id` and
  `trip.vehicle_id` revoked from `anon` and `authenticated`), the fix for
  #87 from wave 1.
- **What changed**: `D-ETA-RIDER-PROGRESS` is gone; `P-POSITION-ONLY-ACTIVE-TRIP`
  now states the fixed rule, what riders still read on purpose
  (`off_route_since`, `progress_at`, `last_confirmed_stop_sequence`), and a
  new off-switch (a later grant on those columns, or a staff view without
  the level-3 condition). The backtest case for it now routes `VALID`.
- **Citations**: the `deploy/README.md` citations were checked against the
  new text; the update steps are now cited by the heading "On the host",
  and the quote "so the engine never starts before its schema" by the
  workflow's header, where it actually is. No `file:line` citation moved.
- **Lesson**: a wave-1 answer that asks for a fix rather than a disclaimer
  can land before the model is accepted; re-bind and remove the disclaimer
  in the same pull request rather than leaving it for an amendment.

## The gtfs service (2026-12-24, buspilot-org/server#337)

- **What it covers**: two new families, `gtfs-service` (import from
  gtfs-data.jp and ODPT, validators, timetable and area files) and
  `gtfs-export` (the operators' own feeds), the Engine's side of the bucket,
  the "Host tools" workflow, and the matrix rows of `gtfs-daily-job` and
  `outside-checks`, which were missing. Bound to `cca6103`.
- **Question-bank sections used**: A (Geolonia Q41, Q48, Q52, Q53), D for
  published files (Q71, Q75, Q80, Q81), E for the subprocesses, the parsers
  and the workflows (Q86, Q88, Q89, Q91 to Q95), F, and G (Q110, Q111).
- **Waves 3 and 4** (Q13 to Q20) were answered by the maintainer on
  2026-12-24, every proposed answer accepted, and are retired from the
  model. The answers:
  - Q13: feed publishers are untrusted for the bytes they send; whether a
    timetable is true is not checked (`D-FEED-CONTENT-AS-PUBLISHED`).
  - Q14: the validators may run without a sandbox of their own for now
    (since buspilot-org/server#396 they have a container of their own:
    `P-VALIDATORS-CONTAINED`).
  - Q15: whoever can write the private bucket is trusted like the operator
    (`D-BUCKET-WRITER-DECIDES`).
  - Q16: the setup of the buckets, the cache rule and the one place that
    runs the import stay obligations (`R-FEEDS-BUCKET`, `R-GTFS-BUCKETS`,
    `R-GTFS-ONE-RUN`). The accepted answer was "yes, or not switched on yet",
    so the model does not claim how the hosted service is set up.
  - Q17: a file that stays public longer than gtfs/README.md says, while the
    service, database and storage work, is a vulnerability
    (`P-FEED-WITHDRAWN`).
  - Q18: the public Host tools issues may show the engine's commit
    (`D-HOST-TOOLS-PUBLIC`).
  - Q19: the "not applicable" rows are right, and a published timetable has
    no size limit of its own.
  - Q20: an owner's name and corporate number are checked for format only
    (`D-FEED-IDENTITY-NOT-CHECKED`).
- **Drift found first.** The validator failed on the committed files before
  any change (10 errors): the families added since the pilot had changed the
  prose without the sidecar's hash and counts, three `file:line` citations
  had moved, one property named no line for what voids it, and two families
  had no matrix rows. Run the validator in every pull request that touches
  the model or a cited line.
- **Sidecar**: generated again from the prose tables; what only the sidecar
  holds (components of a property, which flag affects what) was carried over
  by ID. The generator had put `POST /functions/v1/invite-staff` and the
  Data API under `engine-live`; both are corrected.
- **What the bank lacked**: *a file whose hash sits next to it*: "We believe
  the hash proves that `<file>` is intact, not who wrote it; whoever can
  write `<storage>` is trusted. Confirm." (Q15.) And *publishing for others*:
  "We believe `<operator>` decides what is public and we remove it within
  `<time>` when they change their mind; copies stay out there. Which delay
  is a vulnerability?" (Q17.)
- **Self-review**: a fresh report-only subagent checked the new claims
  against the code; one blocking finding (a failed feed file holds back the
  build for everyone), eight corrections and six small ones, all applied.
- **Gap left open**, closed on 2026-12-25 (see "Support access, plans and
  pausing a vehicle" below): the RPCs of these features had no input row.

## Fares and the plan's trip history (2026-12-24)

buspilot-org/server#381 and #382 landed just before the gtfs part of the
model was merged and are covered afterwards: the new fields of a feed, the
switch for plan limits, and `D-PLAN-LIMITS-NOT-ACCESS-RULES`. Everything is
documented in the repository, so there was no question to ask. (Feeds only
for signed-in clients, #383, are covered in pull requests of their own.)

A lesson from the line references: the validator sees that a cited line is
code, not that it is the right line. After a change to a cited file, compare
the text of the line before and after.

## Support access, plans and pausing a vehicle (2026-12-25)

buspilot-org/server#401 closed the gap: eleven input rows, the support
account as an actor of its own, `P-SUPPORT-GRANT-ONLY`, two limits
(`D-SUPPORT-LOG-SCOPE`, `D-SUPPORT-CREATIONS-STAY`) and `R-SUPPORT-ACCOUNTS`.
Everything is documented in the README, the migrations and their tests, so
there was no question to ask.

What helped: a local database with every migration applied. Later migrations
replace functions and policies of earlier ones, so one migration alone does
not show what a function does now; `pg_proc`, `pg_policies` and the column
grants do. Calling each function once as every kind of caller gave the error
codes in the rows.

## Later waves in the pilot: not needed

The topics drafted for later waves in the pilot were covered by the two
answered waves or by documented claims, so no third wave was asked then:

- Tokens valid until expiry: `D-TOKEN-UNTIL-EXPIRY`, correctness-only,
  documented. Unbounded `speed` and `accuracy`, an upper bound for the trip
  windows: candidate issue 10.
- Platform logs (Q12), push text through Google and Apple
  (`D-PUSH-VIA-PLATFORMS`), what is not purged by time (stated in
  `P-RETENTION`), `/healthz` (`D-HEALTHZ-PUBLIC`).
- Base images pinned by tag (§1.9, candidate issue 15), the image path
  (Q8), the Supabase GitHub app's permissions (operator configuration, Q5,
  candidate issue 17), the Cloudflare cache rule (Q11, `R-EDGE-CACHE`),
  re-binding at the first release tag (Q6, §1.16).

## Candidate issues (kept out of the model)

The model describes the server as it is. These came up while reading and
belong in issues, not in the model. This run filed none; the maintainer
filed the ones marked with an issue number.

1. `alert_delivery` (optional, Q7): the policy "editors read alert
   deliveries" shows follow activity per pseudonymous follow to editors.
   Narrowing it to counts would match the promise more closely; add a
   pgTAP test either way.
2. ~~`trip_instance` at arrival-time level: riders read `progress_m`,
   `vehicle_id` and `off_route_since` (Q7).~~ Filed as
   buspilot-org/server#87 by the maintainer (2026-12-02).
3. `operator` for `anon` (optional; accepted as correctness-only in Q7):
   every column is readable for an operator with a public route.
4. A per-device token for `/v1/positions` (engine/README.md already says
   "not done yet").
5. A dedicated database role for the Engine with only the grants it needs,
   instead of the RLS-bypassing `postgres` role.
6. `sslmode=require` in `deploy/.env.example` and a startup check that the
   database connection is encrypted (Q5).
7. Per-IP limits for positions and scans: group IPv6 addresses by /64, as
   the stream limits do.
8. The rate-limit map evicts the oldest of 100,000 keys, so a flood of
   random device IDs can reset a victim's bucket; consider eviction that
   prefers full buckets.
9. No Engine limit on member polling or public `GET`s. The cache rule for
   the public JSON is now an obligation (`R-EDGE-CACHE`, Q11); a limit in
   the Engine itself remains a candidate.
10. Upper bounds for `speed` and `accuracy` (a huge value can fail the
    `real` column, answer `503` and make the phone resend forever) and for
    `TRIP_WINDOW_*_MINUTES`.
11. `/healthz` is public through the tunnel; consider a smaller public
    answer.
12. Repository settings: a workflow that runs `supabase test db` and
    `npm run check` before a merge (the image workflow runs the Engine's
    checks only after it), private vulnerability reporting, and the merge rules
    the maintainer settles in Q5 and Q6.
13. A pgTAP test that no function in `public` is executable by `PUBLIC` or
    `anon` unless listed (today only `private` has such a test).
14. Caps on follows per device, `trigger_value`, invite labels, live-trip
    titles and stop lists, and `device.push_token` (Q10: the maintainer
    disclaimed input sizes for now; filed as buspilot-org/server#98).
15. Base images pinned by digest. (Images built in CI and pulled on the
    host: done in buspilot-org/server#84.)
16. engine/README.md says that nothing about an unknown device is stored,
    "not even the ID", but the ID lives as a rate-limit key in memory for
    up to a few minutes; say so.
17. Review the Supabase GitHub app's permissions (write access to Actions
    and workflows).
18. The database policy on `vehicle_state` has no age check: when the
    Engine stops during a trip, map-level riders keep reading the last
    position through the Data API until the Engine runs again. Add an age
    condition to the policy, as the live API has.
19. Default privileges cannot keep `execute` on new `public` functions from
    `PUBLIC`; item 13's test is the guard.
20. Signed Engine images or provenance attestations, checked by
    `engine-update.sh` before it runs an image (Q8; filed as
    buspilot-org/server#97).

From the gtfs part (2026-12-24), filed as buspilot-org/server#396 to #402
in this order (21, 22, 24, 25, 26 and the size check of 23 are done; 22 with
git instead of a checksum):

21. Run the validators in a stricter sandbox than the service's container:
    no network, no access to the service's credentials (Q14).
22. Check the gtfs-jp-kit archive in the image by checksum, as MobilityData's
    jar is.
23. Sign the timetable manifest, and stop a download that grows past the
    size the manifest names (Q15).
24. Limit the hosts a gtfs-data.jp download may redirect to, as for ODPT.
25. A lock against two imports at the same time (`R-GTFS-ONE-RUN`).
26. Input rows for support access, plans and pausing a vehicle.
27. Run the validator of this model in CI when the model or a cited file
    changes.

Already filed and referenced instead: CAPTCHA for anonymous sign-ins
(buspilot-org/server#10), alerts keyed per run (buspilot-org/server#9).

## Files

- `threat-model.md` — the prose model (canonical).
- `threat-model.yaml` — the sidecar (`threat-model-sidecar/v2`), bound to the
  prose by SHA-256. Generated from the prose tables (§1.6, §1.7, §1.8,
  §1.10, §1.12, §1.15) by a short script kept outside the repository; the
  components, side effects, properties and misuses are listed in that
  script and must be kept in step with the prose by hand.
- `SECURITY.md` — the reporting channel (private vulnerability reporting)
  and a short summary of what counts as a vulnerability, linking the model.
- `threat-model.json` — the flat export (`schema.json`, spec 1), completed
  by hand after each export: `description` and the `trust_boundaries` texts
  are set from fixed strings, and their provenance to `documented` (§1.4).
- `.threat-model/backtest.md` — producer-side routing table of the 32
  synthesized cases, ignored by git; only the figures in §1.1 are published.
- The plugin's skills live in `.claude/skills/` in the working tree and are
  not committed.

To re-validate after a change (needs Python with the harness requirements
and a checkout of the plugin at `192fd60`):

```bash
python tests/harness/validate_model.py threat-model.md threat-model.yaml --json-report threat-model.json --source-root .
```
