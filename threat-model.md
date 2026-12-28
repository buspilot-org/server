# Threat model — Buspilot server

## 1.1 Header

- **Project**: Buspilot server (buspilot-org/server): the Supabase project
  (schema, row-level security, RPCs, retention jobs, the Edge Functions
  `invite-staff`, `bus-screen-sign-in`, `register-shared-phone`, `staff-card`, `card-sign-in`, `add-driver`, `delete-checklist-photos`, `sign-up-account`,
  `create-operator` and `send-auth-email`) and the Engine (position intake, trip matching, arrival alerts,
  live API) with its Docker Compose deployment behind a Cloudflare tunnel;
  the gtfs service, which imports Japan's open GTFS-JP feeds, builds the
  timetable and area files the Engine reads, and publishes the operators' own
  timetables; and the scheduled jobs around them.
- **Version binding**: commit `2294c13d344ed6cf0f50cf21799430d547ee8212` on
  `main` (2026-12-02, buspilot-org/server#90, the last step of the fix for
  #87). The first draft was bound to `01c7b64`; the re-bindings cover
  buspilot-org/server#82 (the app-review script), #84 (the Engine image
  workflow and the update timer on the host), #88 (deployment docs) and
  #89 and #90 (trip vehicle and progress hidden from riders, the fix for
  #87). Later feature changes updated the prose with their pull requests;
  bus screens (buspilot-org/server#269 and #271, merged as #270 and #272)
  were added afterwards in buspilot-org/server#273, bound to `ff3b72f`
  (2026-12-15); revoking a bus screen stops its positions since
  buspilot-org/server#274 (`P-BUS-SCREEN-REVOKE-STOPS-TRACKING`).
  Self-service sign-up (buspilot-org/server#259, merged as #308, and its
  hardening in #307) was added with #307 (`P-SIGNUP-GATED`,
  `P-SIGNUP-NO-ACCOUNT-ORACLE`).
  The gtfs daily job on GitHub Actions (buspilot-org/server#333, merged as
  #334) and the outside checks (#335, merged as #336) were added afterwards,
  bound to `3086661` (2026-12-22): only where they change the release path
  and what leaves the project. The engine check in the outside checks
  (buspilot-org/server#24) was added the same way. The gtfs service itself
  (`gtfs-service`: the import, the ODPT source, the timetable and area files;
  `gtfs-export`: the operators' own feeds), the Engine's side of the bucket
  and the "Host tools" workflow were added on 2026-12-24
  (buspilot-org/server#337), bound to
  `cca61038c2852ecfb848114ec165cff3399dd008` (buspilot-org/server#380).
  Fares, boarding rules and stop headsigns of imported feeds
  (buspilot-org/server#381) and the trip history limit of a plan
  (buspilot-org/server#382) were added the same day, bound to
  `2ce71f9d51524ccb0216ae225c5c872f47ed4b4c`, and so were late positions
  after an automatic end, shifts started without signal
  (buspilot-org/server#394) and the driver's own end of a shift
  (buspilot-org/server#405), bound to
  `16c2693d7467b6cc59e8bcfbd6c98d0b8fff10af`.
  Registered shared phones (buspilot-org/server#390, pull request #403)
  were added on 2026-12-24 (`P-SHARED-PHONE-REGISTERED`), bound to
  `09ad7c3adaf0b30c81d303fb36e063556fcc582c`: only making a code,
  registering and removing a phone.
  Staff cards (buspilot-org/server#391, pull request #411) were added the same
  day (`P-STAFF-CARD-ISSUE`, `P-CARD-SESSION-CONTAINED`), bound to
  `068e207535676b72ab9040a0c594160dc454ddb3`: making and cancelling cards and
  start codes, the log, and what ends or limits a card's sessions.
  Signing in with a card and PIN (the Edge Function `card-sign-in` and one more
  refusal in the access token hook, buspilot-org/server#392) was added with its
  pull request (`P-CARD-SIGN-IN`, `D-STAFF-CARD-PIN-GUESS`,
  `D-CARD-SIGN-IN-BURST`).
  Drivers without an email address (the Edge Function `add-driver`, the
  address lent to `card-sign-in`, one more refusal in the access token hook,
  buspilot-org/server#393) were added with their pull request
  (`P-CARD-ONLY-DRIVER`, `D-CARD-ONLY-ADDRESS-SEEN`).
  Support access (buspilot-org/server#189), the functions of plans and their
  limits (buspilot-org/server#165, #182) and pausing a vehicle
  (buspilot-org/server#168) are older than most of the above but were added
  only on 2026-12-25 (buspilot-org/server#401: `P-SUPPORT-GRANT-ONLY`,
  `D-SUPPORT-LOG-SCOPE`, `D-SUPPORT-CREATIONS-STAY`), bound to
  `dcb3a90b5df4884c1b92bd1f57dd2124e737c097`. Two later changes
  were added on the same day, bound to
  `9c8888eaaef8511c6d0ff794f7096a5f92e19f04`: support accounts are never
  riders of an operator they help (buspilot-org/server#457), and the log of
  their changes covers more cases (buspilot-org/server#449).
  Notices from the office with crew pushes, late messages to riders and notes
  from the crew (buspilot-org/server#425, #426 and #427) were added with their
  pull request (`P-CREW-PUSH-CONTAINED`, `P-LATE-MESSAGE-TEMPLATE`,
  `P-SHIFT-NOTES-CREW-ONLY`).
  Shift reminders, plan change pushes and a person's own planned shifts
  (buspilot-org/server#467) were added with their pull request
  (`P-OWN-PLAN-ONLY`, `P-CREW-PUSH-CONTAINED`).
  Joining a running shift by its bus (buspilot-org/server#35) was added with
  its pull request (`D-SHIFT-JOIN-ANY-STAFF`, `P-SHIFT-NOTES-CREW-ONLY`).
  The lock against two imports at once (buspilot-org/server#400) was added
  with its pull request (`P-IMPORT-ONE-AT-A-TIME`), and so was the validators'
  own container (buspilot-org/server#396; `P-VALIDATORS-CONTAINED`,
  `D-VALIDATOR-VERDICT`).
  Supabase Auth's Send Email hook (the Edge Function `send-auth-email`,
  buspilot-org/server#13) was added with its pull request
  (`P-AUTH-EMAIL-SIGNED`, `D-AUTH-EMAIL-REPLAY`, `D-AUTH-EMAIL-SMTP-DOWN`).
  The Engine's emails to owners about support access (buspilot-org/server#198)
  were added with their pull request: a new outbound connection and the mail
  login on the host.
  The public API (buspilot-org/server#450) was added on 2026-12-25 before any
  of it was built: as requirements (`API-…`) at the end of §1.16, not as
  properties. The keys in the database and their emails (buspilot-org/server#451)
  were added with their pull request (`P-API-KEY-OWNERS-ONLY`,
  `P-API-KEY-HASH-ONLY`, `D-API-KEY-NO-PERSON`), and so was the frame of the
  API in the Engine (buspilot-org/server#452: `P-API-KEY-CHECKED`,
  `P-API-APART`, `D-API-KEY-BEARER`), reading routes and trips
  (buspilot-org/server#453: `P-API-READ-COVERED`, `P-API-POSITION-MAP-ONLY`,
  `P-API-NO-PEOPLE`, `D-API-BUS-FOLLOWED`, `D-API-ARRIVALS-TELL`) and notices
  (buspilot-org/server#454: `P-API-WRITE-CHECKED`, `P-API-NOTICE-OWN`,
  `P-API-NOTICE-LIMITS`, `P-API-NOTICE-ONCE`, `P-API-READ-NOTICES`,
  `D-API-NOTICE-UNCHECKED`, `D-API-NOTICE-OUTLIVES-KEY`). The address for an
  operator's own AI assistant (buspilot-org/server#489: `P-MCP-SAME-AS-KEY`,
  `P-MCP-READ-ONLY`, `D-MCP-ASSISTANT`) was added with its pull request.
  Live data and notices that publishers of imported timetables offer
  (buspilot-org/server#47, older than most of the above, and
  buspilot-org/server#91) were added with the pull request for the notices
  (`P-PUBLISHER-LIVE-GUARDED`).
  The repository has no release tags, so the model is bound to the commit. A
  report against a later commit is triaged against the model as it stood at
  that commit.
- **Date / author**: 2026-12-02, drafted for the maintainer, who answered
  both waves of questions on 2026-12-02; the gtfs part drafted 2026-12-24,
  its questions (Q13–Q20) answered the same day. Tracking: buspilot-org/server#80, part of
  buspilot-org/internal#29.
- **Generation metadata**: produced with AI assistance. Model/agent: Claude
  Opus 5.5 (`claude-opus-5-5`) in Claude Code; effort: default. Skills used:
  the Alpha-Omega `threat-model` plugin, version 1.2.1 at commit
  `192fd60cd0afe8851128ce4c68ed68c174c11948` (orchestrator plus
  `threat-model-recon`, `threat-model-surface`, `threat-model-interview` in
  draft-first mode, `threat-model-authoring`, `threat-model-backtest`,
  `threat-model-sidecar`), and the Geolonia question bank
  (`geolonia-skills:threat-model-geolonia`), sections A (hosted service),
  C (multi-tenant service), E (GitHub Actions: the Engine image workflow;
  since 2026-12-22 also the gtfs daily job; since 2026-12-24 also the
  validators and the feed parsers), D (published artefacts, since 2026-12-24
  for the operators' feeds, the timetable files and the area files),
  F (infrastructure, used for the Compose deployment, the update timer and
  the Supabase GitHub integration) and G (meta). Two
  read-only survey subagents read the migrations and the Engine. No MCP
  servers were used. The gtfs part (2026-12-24): Claude Opus 5.6
  (`claude-opus-5-6`) in Claude Code, the same plugin version and commit,
  the question bank's sections A, D, E, F and G.
- **Reporting cross-reference**: a finding that violates a §1.11 property
  is reported privately, as `SECURITY.md` says: through GitHub's private
  vulnerability reporting for this repository, which the maintainer turns
  on *(maintainer, 2026-12)*, not in a public issue. A finding that lands in §1.3 or §1.12 is closed
  citing this document.
- **Status**: accepted, 2026-12-24. The maintainer answered the first two
  waves of questions (Q1–Q7 and Q8–Q12) on 2026-12-02 and the two on the gtfs
  part (Q13–Q20) on 2026-12-24; the claims they ratified carry
  *(maintainer, 2026-12)* and no **inferred** or **assumption** tag remains.
  Closure constraint: an **inferred** claim may escalate a report but never
  close it, and an **assumption** closes only what the triage policy below
  permits.
- **Triage policy**: `strict` (kept by maintainer ruling, 2026-12). Should an
  **assumption** be added in a later revision, it escalates and never closes.
  See §1.17.
- **Provenance legend**: *(documented, source)* = stated in the named source
  of this repository (README, `engine/README.md`, `deploy/README.md`, a
  migration's or source file's header comment); *(maintainer, YYYY-MM)* =
  confirmed by the maintainer in answer to this process; *(assumption, QN)*
  = a conservative default the author applies now, to be ratified by
  question `QN` in §1.18; *(inferred, QN)* = reasoned from code without a
  committed default, open as question `QN` in §1.18. The design notes in the
  private repository buspilot-org/internal (`concept/*.md`) are not cited as
  sources: a reader of this public repository cannot check them
  *(maintainer, 2026-12)*.
- **Glossary**: a short plain-language glossary is at the end of this
  document (Appendix A).
- **Draft confidence**: 685 documented / 86 maintainer / 0 inferred / 0 assumption. Counted as the plugin's
  validator counts, over §1.2 to §1.19: one count per parenthesised tag, by
  its first kind; the tags in this header and its legend are not counted.
- **Backtest note**: no historical corpus was available; the backtest routed N synthesized cases only (N = 32). The repository has no advisories, no issues labelled security, and no issues closed as "by design" or "wontfix". The first 22 cases (2026-12-02) cover the seven families of the first draft, the out-of-scope seed and both project-specific dimensions, in 18 clusters; ten more (2026-12-24, one cluster each) cover `gtfs-service`, `gtfs-export` and the Host tools workflow. The families added in between (bus screens, shared phones, staff cards, drivers without an email address, sign-up, auth emails, the gtfs daily job, the outside checks) have no cases of their own. Dispositions: 8 `VALID`, 1 `KNOWN-NON-FINDING` (closed), 14 `BY-DESIGN: property-disclaimed` (closed), 5 `OUT-OF-MODEL: adversary-not-in-scope` (closed), 1 `OUT-OF-MODEL: non-default-build` (closed), 1 `OUT-OF-MODEL: dependency-contract` (closed), 2 `OUT-OF-MODEL: unsupported-component` (closed), 0 `VALID-HARDENING`, 0 `MODEL-GAP`. Fail-safe figure: 0 of 0 historically-fixed items route to a closing disposition (there are none). 24 of 32 close, each licensed by a **documented** or **maintainer** claim; the other 8 are the `VALID` ones. No contradictions, because there is no historical call to contradict. The routing table is producer-side (`.threat-model/backtest.md`, ignored by git) and not in the repository; the figures here are its only published part.
- **Sibling models**: none yet. The Buspilot apps that use this server get
  models of their own under buspilot-org/internal#29: Office
  (buspilot-org/office#60), the rider app (buspilot-org/rider-app#65), the
  crew app (buspilot-org/vehicle-app#76) and the website
  (buspilot-org/website#36). This model covers what those clients can reach
  on the server; how a client stores tokens or shows data is theirs.

Buspilot tracks privately operated buses (schools, kindergartens, driving
schools, hotel shuttles, sports clubs) and tells riders and parents when the
bus arrives. The crew app on the bus sends positions to the Engine; the
Engine matches them to the running trip, writes trip state to Supabase,
sends arrival alerts by push, and serves live positions and arrival times to
the rider app and to public web pages. Supabase holds schedules, access,
follows and content, each operator's data behind row-level security. Riders
are anonymous devices; staff sign in with an email code.

> **Triager quick-start.** Given an inbound finding:
> 0. Read the triage policy above (`strict`). It decides what an
>    **assumption** may do in step 8.
> 1. Locate the sink → look up its row in the §1.7 input-trust table (or the
>    §1.8 output statement, for "downstream may assume X" findings).
> 2. Locate the contract dimension → for numeric domain and representational
>    limits, failure/exception atomicity, recursive or cyclic topology,
>    callback/collaborator execution, serialization/reconstruction,
>    reference/object lifecycle, concurrency/reentrancy, resource
>    complexity, or the project-specific `x-tenant-isolation` and
>    `x-location-privacy` dimensions, follow the component's row in the §1.7
>    matrix to its owning claim.
> 3. Check the required attacker capability and control kind against
>    §1.7/§1.10; distinguish data from size, rate, resource name, serialized
>    state and collaborator behaviour.
> 4. Check the affected component against §1.2/§1.3, and any required
>    configuration against §1.6.
> 5. If the root cause is in a dependency or a platform (Supabase,
>    PostgREST, Cloudflare, FCM), apply §1.9.
> 6. Apply §1.17's precedence order, beginning with an exact §1.15 match.
> 7. Assign exactly one §1.17 disposition, citing the licensing section and
>    its provenance. If none fits, assign `MODEL-GAP` and trigger §1.16; do
>    not improvise.
> 8. **Before closing, check the provenance of the claim that licenses the
>    close.** This gate applies to every `OUT-OF-MODEL: *`, `BY-DESIGN: *`
>    and `KNOWN-NON-FINDING` route; `VALID` and `MODEL-GAP` are unaffected.
>    - **documented** or **maintainer** → close.
>    - **inferred** → **escalate, never close**, under either policy.
>    - **assumption** → escalate under `strict` (this model). Under `relaxed`
>      it licenses only a **provisional** close for `trusted-input`,
>      `adversary-not-in-scope`, `unsupported-component`,
>      `non-default-build` or a non-security-critical `property-disclaimed`.
>    - An **assumption** never closes `KNOWN-NON-FINDING`, a
>      security-critical `property-disclaimed` or `dependency-contract`.
>    - A disclaimer that rests on the **absence** of a statement never closes
>      a security-critical report, whatever its tag. §1.12 marks the basis of
>      each disclaimer.
>    Record the outcome as `closed`, `provisional` or `escalated` (§1.17).
>    An escalated finding keeps its disposition; it is not a `MODEL-GAP`.

## 1.2 Scope and intended use

The server is the back end of one hosted Buspilot service: positions from
the buses come in, trip state, arrival times and push alerts go out, and
each operator (a school, a driving school, a hotel) keeps its schedules,
staff, audiences and invite codes in the same Supabase project *(documented,
README "Database"; engine/README.md, first paragraph)*. Every table except
the shared reference data carries `operator_id`, and row-level security
keeps operators apart (§1.11 `P-TENANT-RLS`).

Deployment shape *(documented, README "Hosted project (demo)";
deploy/README.md, first paragraph)*:

- one Supabase project (`buspilot-demo`, free plan, Tokyo), deployed from
  `main` by the Supabase GitHub integration: merging a pull request applies
  its migrations, Edge Functions and `config.toml` settings;
- one Engine process on one host, built from this repository with Docker
  Compose and reached only through a Cloudflare named tunnel at
  `engine.buspilot.org`;
- the gtfs service, off by default: a container on the same host (Compose
  profile `gtfs`) or, for the daily import only, a job on GitHub Actions;
  one of the two at a time *(documented, deploy/README.md "gtfs service";
  gtfs/README.md "Running on GitHub Actions")*;
- one private bucket for the gtfs service (our copies of the feeds, the
  timetable and area files), which the Engine reads, and a second bucket
  with a public address for the operators' own feeds *(documented,
  gtfs/README.md "The bucket (Cloudflare R2)", "The feeds bucket")*.

The code is AGPL and can be self-hosted (Supabase plus the Engine); a
self-hosted deployment is supported on the same terms as the hosted one when
it meets the obligations in §1.13 *(maintainer, 2026-12)*. The hosted project is
called a demo, but it serves real operators and riders, and this model
treats it as production *(maintainer, 2026-12)*.

Roles, as this model uses them *(maintainer, 2026-12)*:

- **Rider device**: an anonymous Supabase Auth user, one per app install. No
  name, email or phone; it joins audiences with invite codes or adds public
  routes, follows stops and receives pushes *(documented, README "Database",
  "Identities")*. Anyone can create one, so it is **untrusted**, and its
  rights are limited to what its memberships and follows allow. It may also
  download the area files and shapes of feeds only for signed-in clients
  (`D-RESTRICTED-FEED-ANY-ACCOUNT`).
- **Staff**: a Supabase Auth user with a role per operator in `staff_role`
  (`owner`, `editor`, `driver`) who signs in with an email code *(documented,
  README "Identities")*. Trusted for their own operator within their role;
  **untrusted towards every other operator** (the co-tenant, §1.10).
- **Position sender**: a phone (crew app) or tracker that posts positions
  with a device ID. It holds no account on this route; the device ID is its
  only credential (§1.11 `P-POSITION-SENDER-BOUND`).
- **Bus screen**: a tablet or a car's centre screen that stays in one bus,
  signed in as a hidden Auth user of its own (a *bus account*) with a
  one-time code that an owner or editor made in Office. At the start of a
  shift a person taps their name in today's crew list of the bus, and the
  screen runs the shift for them through the `bus_*` functions
  *(documented, README "Bus screens"; `supabase/migrations/20270126100000_bus_screen.sql` header)*. The
  screen holds the bus account's session; the person who taps holds
  nothing. Trusted for its own bus within what those functions allow;
  **untrusted towards every other bus and operator**.
- **Shared phone**: a phone an operator uses for several drivers. It
  registers, without a session, with a one-time code that an owner or editor
  made in Office, and gets a secret of its own. The secret opens nothing by
  itself: no session, no data. A sign-in with a staff
  card (buspilot-org/vehicle-app#24) asks for it. **Untrusted**:
  the server knows only that it used a valid code
  *(documented, README "Shared phones"; `supabase/migrations/20270225100000_shared_phones.sql` header)*.
- **Driver with a staff card**: a driver for whom an owner or editor made a
  printed card (a secret in a QR code) and a start code, and who chose a PIN
  at the first use. All three things (registered phone, card, PIN) together
  open a session of the driver's own account, 16 hours at most
  *(documented, README "Staff cards"; `supabase/migrations/20270226100000_staff_cards.sql` header)*.
- **Driver without an email address**: a driver whom an owner added by name
  only. The account has no password and no address; a staff card on a shared
  phone is its only way in
  *(documented, README "Drivers without an email address")*.
- **Public visitor**: anyone on the internet who reads a public route or
  stop by its short code, or reports a scan of a printed sheet.
- **Person signing up** (only while sign-up is on, which it is not by
  default): anyone on the internet. They get an account for an email
  address from `sign-up-account`, prove the address with the usual email
  code when they sign in, and create one operator with `create-operator`,
  of which they become the owner, and so **Staff** of that operator only
  *(documented, README "Self-service sign-up")*. Untrusted until then, and
  afterwards untrusted towards every other operator, like any staff member.
- **Feed publisher**: a bus company or municipality that publishes a GTFS-JP
  feed at gtfs-data.jp or ODPT, which the gtfs service imports. It has no
  account here and usually does not know Buspilot; it writes the bytes of
  its file and the metadata the repository lists. **Untrusted for the
  bytes** (§1.7) *(documented, `gtfs/src/zip.ts` header: "Reads a GTFS zip
  from untrusted input")*; that its timetable is true is not checked
  (`D-FEED-CONTENT-AS-PUBLISHED`).
- **Feed consumer**: anyone who downloads an operator's own GTFS-JP file from
  its public address, such as a journey planner. Anonymous; can read what
  is stored there, and keep it.
- **Operator of the deployment** (the Buspilot team): holds the Supabase
  project, the host, the Cloudflare account, the Firebase key and merge
  rights on `main`. Trusted; has already won.
- **Platforms**: Supabase (Auth, PostgREST, Postgres, Edge runtime),
  Cloudflare (edge, tunnel), Google (FCM), Apple (APNs, later). Trusted
  collaborators (§1.9).

### Component families

| Family | Representative entry point | Touches outside the process | In model |
| --- | --- | --- | --- |
| `database` | the Data API (PostgREST) on `public` tables and views, RPCs such as `redeem_invite_code`, `follow_stop`, `resolve_public_code`, `save_pattern_stops`; triggers; pg_cron jobs; the custom access token hook | Postgres only; `pg_notify` to the Engine | yes |
| `edge-invite-staff` | `POST /functions/v1/invite-staff` | Supabase Auth admin API (invite email), SMTP (notice to existing accounts), Postgres | yes |
| `edge-bus-screen-sign-in` | `POST /functions/v1/bus-screen-sign-in` (no session) | Supabase Auth admin API (creates the bus account, a sign-in link that is used at once and never sent), Postgres | yes |
| `edge-register-shared-phone` | `POST /functions/v1/register-shared-phone` (no session) | Postgres only | yes |
| `edge-staff-card` | `POST /functions/v1/staff-card` | Supabase Auth (checks the caller's token), SMTP (notice to the driver), Postgres | yes |
| `edge-card-sign-in` | `POST /functions/v1/card-sign-in` | Supabase Auth (a sign-in link made and used on the server, one refresh), Postgres | yes |
| `edge-add-driver` | `POST /functions/v1/add-driver` | Supabase Auth (checks the caller's token; admin API: makes an account, deletes it again on failure), Postgres | yes |
| `edge-delete-checklist-photos` | `POST /functions/v1/delete-checklist-photos` (no session) | Postgres, Supabase Storage (deletes files) | yes |
| `edge-sign-up-account` | `POST /functions/v1/sign-up-account` (no session) | Cloudflare Turnstile siteverify, Supabase Auth admin API (creates or confirms an account, sends nothing), Postgres | yes |
| `edge-create-operator` | `POST /functions/v1/create-operator` (access token) | Cloudflare Turnstile siteverify, Supabase Auth (checks the token), Postgres | yes |
| `edge-send-auth-email` | `POST /functions/v1/send-auth-email` (no session; called by Supabase Auth as its Send Email hook, signed with `SEND_EMAIL_HOOK_SECRET`) | SMTP (the sign-in code and the invitation, HTML and plain text) | yes |
| `engine-positions` | `GET`/`POST /v1/positions` (OsmAnd), the trip assigner, matcher, privacy windows, the tick and scheduler | Postgres; the operator's own Valhalla when `ROUTING_URL` is set (server#124) | yes |
| `engine-live` | `GET /v1/live/…` (with `GET /v1/live/centrifugo/token`), `GET /v1/member/areas…`, `GET /v1/public/…`, `POST /v1/public/scans`, `GET /v1/staff/…`, `POST /v1/vehicle-events` (server#35), `GET /api/v1/…`, `POST` and `PATCH /api/v1/notices…` (the public API, only with `PUBLIC_API`, server#452, server#454), `GET /healthz` | Postgres; JWKS at `SUPABASE_URL`; Centrifugo's server API when `CENTRIFUGO_*` are set (server#312) | yes |
| `engine-alerts` | the follows loader, due logic and FCM dispatcher; the emails to owners about support access (server#198) | Google OAuth token endpoint, FCM HTTP v1, Postgres; the SMTP server when `SMTP_*` are set | yes |
| `deploy-host` | `deploy/compose.yaml` (with the optional `centrifugo` service and `deploy/centrifugo/config.json`, server#313), the cloudflared ingress, the host files `.env`, `fcm.json`, tunnel credentials | the host, Cloudflare | yes |
| `release-path` | merging to `main` (Supabase GitHub integration → hosted project); the workflow `.github/workflows/engine-image.yml` (check, build, push to GHCR, move the `main` tag after the migrations are live); the workflow `.github/workflows/gtfs-image.yml` (check, build, push to GHCR, sign); `deploy/engine-update.sh` with its systemd timer on the host, or `git pull` and `docker compose up --build`; the workflow `.github/workflows/host-tools.yml` (every six hours: is a newer cosign out, does the engine run the newest image; opens and closes at most two issues, server#375) | GitHub, GitHub Actions, GHCR, Supabase, the host; the engine's public `/healthz`; public issues in this repository | yes |
| `gtfs-daily-job` | `.github/workflows/gtfs-daily.yml` (scheduled and by hand, on `main` only, off until the repository variable `GTFS_DAILY_RUN` is `on`) with `.github/scripts/mask-deployment.mjs` | GitHub Actions (the environment `gtfs-import` holds the database URL with the role that bypasses RLS and a read-write bucket key), the database, the bucket, the feed repositories; public workflow logs | yes (the service it runs is `gtfs-service`) |
| `outside-checks` | `checks/` (a Cloudflare Worker on a daily and a five-minute cron, no route; `CHECK_GTFS_DAILY` and `CHECK_ENGINE` off by default) | GitHub's REST API (read), the engine's public `GET /healthz`, a Durable Object holding the engine check's state, Cloudflare Email Service (one email to the team's address) | yes |
| `gtfs-service` | `gtfs/src/main.ts` `check`, `apply` and the import part of `run`: lists and downloads feeds of gtfs-data.jp and ODPT, guards and validates them, applies them to read-only operators, builds the timetable files, the area files and the manifest | the feed repositories, two validators in a container of their own, the database (a role that bypasses RLS), the private bucket, a work folder | yes |
| `gtfs-export` | `gtfs/src/export/` (`publish` and the publishing part of `run`, server#44): builds the GTFS-JP file of each operator that publishes, checks it and stores or removes it | the database (the same role), the same validators, the feeds bucket (public address) or, without one, the private bucket | yes |
| `seed-and-scripts` | `supabase/seed.sql`, `supabase/scripts/*` | local database; the demo project when an operator runs a script by hand | no (§1.3) |
| tests and tooling | `supabase/tests/`, `engine/test/`, `gtfs/test/`, `.serena/`, lint config | none | no (§1.3) |

## 1.3 Out of scope (explicit non-goals)

- **The client apps.** Office, the rider app, the crew app and the website
  have models of their own (§1.1). How they store an access token, the
  anon key or a device ID, and what they render, is theirs. This model
  covers what any client can do with the server's APIs, whether or not the
  official apps would ever send it.
- **`supabase/seed.sql`**: a fictional demo operator with a short device ID
  and a fixed invite code, for the local stack; it never runs on the hosted
  project *(documented, README "Hosted project (demo)": "`seed.sql` never
  runs on the hosted project")*. Its invite code is also the rider app's
  review code, which `play-review-account.sql` creates on the demo project
  (§1.6, `D-DEMO-REVIEW-CODE`).
- **`supabase/scripts/`**: operator tools run by hand with the operator's
  own rights (`national-holidays.mjs` writes a migration file for review;
  `play-review-account.sql` sets up the app-review account on the demo
  project) *(documented, README "National holidays", "Sign-in for app
  review")*. They read trusted input; a report that needs control of their
  input is `OUT-OF-MODEL: trusted-input`. The account they create is in
  scope (`database`, §1.11 `P-PASSWORD-SIGNIN-REVIEW-ONLY`).
- **Tests and tooling** (`supabase/tests/`, `engine/test/`, `gtfs/test/`,
  `.serena/`, the lint configuration): not shipped; a finding there is
  `OUT-OF-MODEL: unsupported-component`. The tests are evidence for claims,
  not part of the service.
- **The Supabase platform itself** (Auth, PostgREST, Supavisor, Storage,
  the Edge runtime, the dashboard) and **Cloudflare's** edge and tunnel:
  trusted platforms (§1.9). Their defects route to
  `OUT-OF-MODEL: dependency-contract`; this project's settings for them are
  in scope (§1.6, §1.13).
- **Hardware trackers and Traccar**: not in the path any more; the Engine's
  Traccar route was removed *(documented, deploy/README.md, first section:
  "the engine's former Traccar route is gone")*.
- **Things not built** *(documented, engine/README.md "Not yet")*: the
  tag events of the vehicle events endpoint (it takes only the phone's
  health, server#35), Realtime broadcast, staff alerts.
- **The rest of the public API** (buspilot-org/server#455, #456: the load
  test, webhooks; office#209: releasing a key's drafts in Office): decided, not
  built; only the keys (server#451), their check and `GET /api/v1/operator`
  (server#452), reading routes and trips (server#453) and notices
  (server#454) exist and are in scope. What the rest must fulfil is
  written down in advance at the end of §1.16. This entry closes no report: one
  about code that exists, also code merged for the public API before this
  model names it, is triaged by the other sections, else `MODEL-GAP`.
- **Parts of GTFS that are not built**: GTFS-RT in either direction
  (buspilot-org/server#45), and feeds behind an ODPT key
  (buspilot-org/server#216). The service refuses to start with a listed
  ODPT feed under any licence but CC BY 4.0, CC0 1.0 or the ODPT Basic
  License (`P-ODPT-OPEN-ONLY`); no feed under the last one is listed yet,
  and the engine would serve it in bulk only to signed-in clients, while
  single public pages by short code would still show it *(documented,
  gtfs/README.md "Second source: ODPT",
  "The sources' terms";
  engine/README.md "Feeds only for signed-in clients")*. A report about them is
  `OUT-OF-MODEL: unsupported-component`, and building them is a §1.16
  trigger.
- **The feed repositories and the validators' own code** (gtfs-data.jp,
  ODPT, gtfs-jp-kit, MobilityData's gtfs-validator): third parties (§1.9).
  How this project calls them, and what it does with their answers, is in
  scope.
- **Theft or loss of a phone, and a person who reads a rider's screen**:
  out of layer, except what the server lets the finder do with a credential
  on it: a device ID, a bus screen's session, a shared phone's secret (§1.10).
- **Physical safety outside the data**: the model protects where a bus is
  and who follows which stop; it does not claim that hiding that data makes
  a route safe.

## 1.4 Trust boundaries and data flow

```mermaid
flowchart LR
  subgraph Untrusted
    PH[Position sender\ncrew app / tracker]
    RD[Rider device\nanonymous user]
    PV[Public visitor]
    ST[Staff of another operator]
    BS[Bus screen\nbus account]
    SP[Shared phone]
    SU[Person signing up]
    FP[Feed publisher]
    FC[Feed consumer]
  end
  subgraph Cloudflare
    CF[Edge + tunnel]
  end
  subgraph Host["Host (Docker Compose)"]
    CFD[cloudflared] --> EN[Engine]
    GS[gtfs service\nor daily job on GitHub]
  end
  subgraph Buckets
    PB[(Private bucket)]
    FB[(Feeds bucket\npublic address)]
  end
  subgraph Supabase["Supabase project"]
    AU[Auth] --> HK[access token hook]
    PR[PostgREST Data API] --> DB[(Postgres + RLS)]
    EF[invite-staff] --> DB
    EB[bus-screen-sign-in] --> DB
    ERP[register-shared-phone] --> DB
    ESC[staff-card] --> DB
    ECS[card-sign-in] --> DB
    ECS -- sign-in link, never sent --> AU
    EAD[add-driver] --> DB
    EAD -- account without mail --> AU
    EDP[delete-checklist-photos] --> DB
    EDP -- delete files --> STO[(Storage)]
    ESU[sign-up-account] --> DB
    ECO[create-operator] --> DB
    ESE[send-auth-email]
  end
  PH -- device ID + fix --> CF --> CFD
  RD -- access token --> CF
  PV --> CF
  RD -- anon key + access token --> PR
  ST -- access token --> PR
  ST -- access token --> EF
  BS -- one-time code --> EB
  SP -- one-time code --> ERP
  SP -- phone secret, card, PIN --> ECS
  ST -- access token --> ESC
  BS -- access token, bus_* RPCs --> PR
  SU -- email + Turnstile token --> ESU
  SU -- access token + Turnstile token --> ECO
  ESU -- siteverify --> TS[Cloudflare Turnstile]
  ECO -- siteverify --> TS
  AU -- signed hook call --> ESE
  ESE -- HTML + text email --> SM[SMTP server]
  ESC -- text notice --> SM
  EN -- RLS-bypassing role --> DB
  DB -- pg_notify --> EN
  EN -- JWKS --> AU
  EN -- daily call, no key --> EDP
  ST -- access token, checklist photos --> STO
  EN -- push --> FCM[FCM / APNs]
  EN -- publish, unsubscribe --> CG[Centrifugo\noptional]
  EN -- stops, bus position --> VA[Valhalla\noptional, own, no way out]
  RD -- Engine-signed token --> CG
  FP --> RP[gtfs-data.jp / ODPT]
  RP -- feed zip, listings --> GS
  GS -- RLS-bypassing role --> DB
  GS -- copies, timetable files, manifest --> PB
  PB -- manifest, timetable and area files --> EN
  GS -- operators' own feeds --> FB
  FB -- gtfs.zip --> FC
  GH[main on GitHub] -- merge applies migrations --> Supabase
```

Boundaries, each a trust transition *(documented, README "Database"; engine/README.md "API", "Live API"; deploy/README.md, first section)*:

1. **Client → PostgREST/Postgres.** Every request carries the anon key and,
   once signed in, an access token. Postgres decides with row-level
   security and grants; the client chooses every column, filter and RPC
   argument. This is the main multi-tenant boundary.
2. **Client → Engine** (through Cloudflare and the tunnel). The Engine
   verifies access tokens itself and then reads the whole database with a
   role that bypasses RLS *(documented, engine/README.md "Running",
   `DATABASE_URL`: "A role that bypasses RLS")*, so every Engine read for a
   viewer passes the Engine's own copy of the RLS rules (§1.11
   `P-LIVE-MIRRORS-RLS`).
3. **Position sender → Engine.** No account: the device ID decides which
   vehicle a position belongs to.
4. **Engine → Supabase.** The Engine is trusted with every operator's data.
5. **Engine → FCM/APNs.** Push messages leave Buspilot with stop and route
   names and times.
6. **GitHub `main` → hosted project and host.** A merge is a deployment of
   the schema, the RLS policies and the Auth settings (§1.11
   `P-MIGRATIONS-FROM-MAIN`, §1.13). With automatic updates, a merge that
   changes `engine/` is also a deployment of the Engine: the workflow
   publishes an image to GHCR and moves its `main` tag once the migrations
   are live, and the host pulls that tag within about 5 minutes (§1.11
   `P-ENGINE-AFTER-MIGRATIONS`) *(documented, deploy/README.md "Automatic
   updates")*.
7. **Engine → Centrifugo, client → Centrifugo** (only with `CENTRIFUGO_*`
   set, server#312). The Engine publishes route views to Centrifugo's
   server API and signs the tokens clients subscribe with; Centrifugo
   checks those tokens and never calls the Engine. Who may hold a channel
   is decided by the Engine when it signs a token and again on every
   change of the channel (§1.11 `P-LIVE-CHANNEL-REVOKE`); Centrifugo is
   trusted to accept only tokens signed with the shared key and to deliver a
   channel only to its subscribers *(documented, engine/README.md "Route
   channels on Centrifugo")*.

8. **GitHub environment `gtfs-import` → database and bucket** (only with
   `GTFS_DAILY_RUN` on, server#333). The daily job on `main` receives the
   database URL with the role that bypasses RLS and a read-write key for
   the bucket, runs the gtfs image, and writes its log where anyone can
   read it. Whoever can change a workflow on `main` can read those secrets,
   as with merging (boundary 6) *(documented, gtfs/README.md "Running on
   GitHub Actions")*.
9. **Outside checks → GitHub, the engine and email** (server#335,
   server#24). The Worker reads public run data from GitHub's API and the
   engine's public `/healthz`, and sends one plain-text email to the team's
   address; it receives nothing from outside *(documented,
   checks/README.md)*.
10. **Supabase Auth → `send-auth-email` → SMTP** (only with the Send Email
    hook on, server#13). The function is reachable by anyone
    (`verify_jwt = false`), but serves only calls that Auth signed with
    `SEND_EMAIL_HOOK_SECRET` (Standard Webhooks) within 5 minutes; it trusts
    the signed payload and sends the sign-in code or the invitation to the
    payload's address over the SMTP server the `SMTP_*` secrets name
    (§1.11 `P-AUTH-EMAIL-SIGNED`) *(documented, README "Staff sign-in
    email", "Auth emails with a plain-text part"; supabase/config.toml
    `[functions.send-auth-email]` comment)*.
11. **Feed repositories → gtfs service.** The service asks gtfs-data.jp's API
    and ODPT's catalogue and file server, one request at a time, and gets
    bytes that feed publishers wrote. Everything in a feed is untrusted: the
    zip is checked before anything else reads it, and two third-party
    validators then read it in a container of their own (§1.11
    `P-FEED-GUARDED`, `P-FEED-CONTAINED`, `P-VALIDATORS-CONTAINED`, §1.12
    `D-VALIDATOR-VERDICT`) *(documented,
    gtfs/README.md "What it does", "Second source: ODPT")*.
12. **gtfs service → private bucket → Engine** (server#173). The service
    writes the timetable file, the area files and a manifest that names them
    with size and SHA-256; the Engine downloads what the manifest names and
    answers for imported operators from it. The manifest is not signed, so
    whoever can write the bucket decides what the Engine serves there (§1.11
    `P-TIMETABLE-FILE-CHECKED`, §1.12 `D-BUCKET-WRITER-DECIDES`)
    *(documented, gtfs/README.md "Timetable files"; engine/README.md
    "Timetable file")*.
13. **Office data → gtfs service → public** (server#44). For an operator
    that publishes, the service reads its timetable with the role that
    bypasses RLS and puts a file at a public address. What may be in it is
    decided in the database, by `private.gtfs_export_scope()` (§1.11
    `P-FEED-PUBLIC-ROUTES-ONLY`, `P-FEED-WITHDRAWN`) *(documented,
    gtfs/README.md "Export (publishing GTFS-JP)")*.
14. **Host tools → public issues** (server#375). The workflow reads the
    engine's public `/healthz` and GHCR without a credential, and the cosign
    release with the job's own token, with which it also writes issues in
    this public repository *(documented, deploy/README.md, first section;
    `.github/workflows/host-tools.yml` header)*.
15. **An operator's own system → Engine** (only with `PUBLIC_API` on,
    server#452). A program sends an API key, not an access token; the key
    stands for the operator, not for a person. For reading routes and trips the
    Engine decides alone, from its copy of the keys in memory; about notices
    the database decides again, in functions that only the Engine's role can
    call (server#454). Never with the rights of staff
    (§1.11 `P-API-KEY-CHECKED`, `P-API-APART`, `P-API-READ-COVERED`,
    `P-API-WRITE-CHECKED`, `P-API-READ-NOTICES`, §1.12 `D-API-KEY-BEARER`)
    *(documented, engine/README.md "Public API")*. With `PUBLIC_API_MCP` on,
    the program can also be an AI assistant that calls tools for reading
    (server#489, `P-MCP-SAME-AS-KEY`, `P-MCP-READ-ONLY`, `D-MCP-ASSISTANT`):
    the same key, the same checks, no further rights *(documented,
    engine/README.md "AI assistants (MCP)")*.

Reachability preconditions:

- `database`: in model when reachable through the Data API or an RPC by a
  rider device, staff or the anon key, or from a trigger such a request
  fires. Functions granted only to `service_role` are reachable only by the
  Edge Function and the operator.
- `edge-invite-staff`: reachable with any access token; acts only for an
  owner of the named operator.
- `edge-bus-screen-sign-in`: reachable by anyone, without a session; it does
  anything beyond a `400` only for a code that an owner or editor issued
  less than 30 minutes before and that was not used yet.
- `edge-register-shared-phone`: reachable by anyone, without a session; it
  registers a phone only for a code that an owner or editor issued less than
  30 minutes before, that was not used yet, and whose maker is still an owner
  or editor of the operator.
- `edge-staff-card`: reachable with any access token; acts only for an owner or
  editor (not support) of the named operator, for a driver there.
- `edge-card-sign-in`: reachable by anyone, without a session; acts only with
  the secret of a registered phone, the secret of a card of the same operator,
  and its PIN or start code.
- `edge-add-driver`: reachable with any access token; acts only for an owner of
  the named operator.
- `edge-delete-checklist-photos`: reachable by anyone, without a session; it
  takes no input and deletes only files whose photo is no longer in the
  database.
- `edge-sign-up-account`: reachable by anyone, without a session; it writes
  anything only while `private.signup_setting.enabled` is true, for a
  request with a valid Turnstile token of the `sign-up` widget (unless
  `SIGNUP_CAPTCHA=off`) and under the daily caps.
- `edge-create-operator`: reachable with an access token of a confirmed,
  non-anonymous account; it creates an operator only while sign-up is on,
  with a valid Turnstile token of the `create-operator` widget (unless
  `SIGNUP_CAPTCHA=off`), for a person who is staff of no operator and never
  signed up before.
- `edge-send-auth-email`: reachable by anyone, without a session
  (`verify_jwt = false`); it sends anything only for a call signed with
  `SEND_EMAIL_HOOK_SECRET` (in practice Supabase Auth's, while the Send
  Email hook is on) within 5 minutes, and only with that secret and the
  `SMTP_*` secrets set; otherwise `401` or `500`, and nothing is sent.
- `engine-positions`: reachable from the body or query string of
  `/v1/positions` by anyone; it changes trip state only for a device ID that
  belongs to an open tracking shift, one that ended within a day (with the
  limits in `P-POSITION-SENDER-BOUND`) or a vehicle without sign-in.
- `engine-live`: reachable by anyone for `/v1/public/…`, `/v1/public/scans`
  and `/healthz`, and for `/v1/public/areas…` while a timetable source is
  set (`/v1/public/listed-areas…` always); by a holder of a valid access token for `/v1/live/…`,
  `/v1/member/…`, `/v1/staff/…` and `/v1/vehicle-events`; route channels on Centrifugo by a holder of a token the
  Engine signed for that channel.
- `engine-alerts`: reachable only through state the other families write
  (follows, trip state, push tokens).
- `gtfs-daily-job`: reachable only by whoever can merge to `main`, run
  workflows on `main` or change the environment `gtfs-import`; its log by
  anyone.
- `outside-checks`: reachable by no one from outside (no route); it acts
  only on its schedule, on what GitHub and the engine's `/healthz` answer.
- `gtfs-service`: reachable by whoever can publish or change a feed that
  `sources.json` includes (for gtfs-data.jp every listed feed of Japan that
  is not excluded), through the feed's bytes and its listed metadata, once a
  day; by the operator through its commands and settings. It listens on no
  port.
- `gtfs-export`: reachable by an operator's owner (the settings) and staff
  (the timetable) while the operator may publish; its stored file by anyone
  with the feeds bucket's public address and the feed code.
- `deploy-host`, `release-path`: reachable only by the operator, by whoever
  can merge to `main` or run the image workflow on `main`, and by whoever
  can write the GHCR package `buspilot-engine`.

## 1.5 Assumptions about the environment

- **Runtime, Engine**: Node.js 26 with type stripping, one process, in a
  container that runs as the `node` user on a read-only file system with no
  Linux capabilities, `no-new-privileges` and a 384 MB memory limit
  *(documented, deploy/README.md "What the containers get")*. All Engine
  state (trips, caches, rate-limit buckets, open streams, claimed alerts) is
  in that one process (the current timetable file, the area files and a note
  of how the last process ended are kept on a volume); the deployment runs one process; alert claims are made in
  the database and stay correct even with several processes *(documented,
  engine/README.md "Arrival alerts", "Exactly once": "several engine
  processes")*. Rate limits and stream limits are per process.
- **Runtime, gtfs service**: Node.js 26, one process, in a container that
  runs as the `node` user on a read-only file system with no capabilities,
  `no-new-privileges`, a 512 MB tmpfs at `/tmp`, a volume for building
  timetable files, a 2 GB memory limit and no published port *(documented,
  deploy/README.md "gtfs service")*. On GitHub Actions the job runs the same
  image with 4 GB *(documented, `.github/workflows/gtfs-daily.yml`)*. The
  validators run in a second container from the same image, with the same
  limits but no network, no env file and no volume except the folder of a Unix
  socket (`P-VALIDATORS-CONTAINED`).
- **Runtime, database**: Supabase Postgres 17 with PostGIS, pgcrypto and
  pg_cron (`supabase/migrations/20261123111624_extensions.sql`), in the
  Tokyo region *(documented, README "Hosted project (demo)" table)*.
  PostgREST exposes the `public` and `graphql_public` schemas only
  *(documented, supabase/config.toml `[api]` `schemas`)*; the `private`
  schema holds helpers and private tables and is not exposed.
- **Network position**: the Engine publishes no port; it is reached only
  through the Cloudflare tunnel, whose ingress sends `engine.buspilot.org`
  to the Engine and everything else to a 404 *(documented, deploy/README.md,
  first paragraph: "No port is published on the host";
  deploy/data/cloudflared/config.example.yml `ingress`)*. Every request
  therefore carries `CF-Connecting-IP` set by Cloudflare, which the per-IP
  limits rely on (§1.6 `LIVE_CLIENT_IP_HEADER`).
- **Engine → database**: through the Supabase session pooler with a role
  that bypasses RLS (in the hosted setup the project's `postgres` role)
  *(documented, deploy/README.md "Settings", `DATABASE_URL`;
  engine/README.md "Running")*. Whether that connection is encrypted depends
  on the connection string on the host, which the repository does not set
  and the maintainer has not checked yet (`D-DB-TLS-UNVERIFIED`)
  *(maintainer, 2026-12)*.
- **Clock**: the Engine sets its database session to UTC, which the live
  API's access rules rely on (`current_date`) *(documented,
  engine/README.md "Running", `DATABASE_URL`)*. Fix times come from the
  phone; fixes more than 48 hours old or far in the future are dropped
  *(documented, engine/README.md "How a position is processed", step 2)*;
  "far" is 5 minutes in the code (`engine/src/config.ts:205`).
- **Change notification to the gtfs service**: the channel `buspilot_gtfs`
  names an operator whose published timetable or settings changed; after a
  lost connection every feed is built again *(documented, gtfs/README.md
  "Export (publishing GTFS-JP)")*.
- **Change notification**: the database tells the Engine about changes on
  the channels `buspilot_live`, `buspilot_shift` and `buspilot_trip_ended`
  (and on `buspilot_api` about keys of the public API and plans, to which it
  listens while `PUBLIC_API` is on, server#452);
  timers reload everything as a safety net (the live API's schedule and
  trips only every `LIVE_SLOW_RELOAD_SECONDS`, 15 minutes; a LISTEN
  (re)connect reloads all of it, server#239). A trip instance change reloads
  only the instances named in the payload (server#241); a payload the
  Engine does not understand reloads more, never less *(documented, README "Database",
  "The engine"; engine/README.md "Shifts", "Reloads", "Ending a trip early",
  "Who sees what")*.
- **Concurrency, gtfs service**: one import runs at a time, by a lock in the
  database (`P-IMPORT-ONE-AT-A-TIME`); uploads and removals of an
  operator's feed are kept apart by a claim on its row *(documented, gtfs/README.md
  "One import at a time", "Export (publishing GTFS-JP)")*.
- **Concurrency**: positions of one vehicle are processed one at a time, in
  order *(documented, engine/README.md "How a position is processed", step
  1)*; races between writers are settled in the database (an optimistic
  lock on `save_pattern_stops`, unique keys on alert claims) *(documented,
  README "Editing a pattern's stops"; engine/README.md "Exactly once")*.

### No-surprise side-effects inventory

Negative claims are tagged by how good the scan was. Commands run in the
modeled tree.

- **Outbound network, Engine**: only the database at `DATABASE_URL`, the
  JWKS at `<SUPABASE_URL>/auth/v1/.well-known/jwks.json`
  (`engine/src/live/auth.ts:45`), the Google OAuth `token_uri` from the
  service-account key and `fcm.googleapis.com` (`engine/src/alerts/fcm.ts:38`)
  *(maintainer, 2026-12)*, and, only with `CENTRIFUGO_*` set, Centrifugo's
  server API at `CENTRIFUGO_API_URL` (`engine/src/live/centrifugo.ts`,
  server#312) *(documented, engine/README.md "Route channels on Centrifugo")*,
  and, only with `SMTP_*` and `MAIL_FROM` set, the SMTP server they name
  (`engine/src/mail/smtp.ts`, TLS required, server#198, server#451, server#521) *(documented,
  engine/README.md "Emails about support access", "Emails about API keys",
  "Emails about timetables that end soon")*, the
  Edge Function `delete-checklist-photos` at `SUPABASE_URL`, once a day and
  without a key (`engine/src/checklist-photos.ts`, server#32) *(documented,
  engine/README.md "Running")*, and, only with
  `ROUTING_URL` set, the operator's own routing service (`engine/src/routing/client.ts`,
  server#124; a public address is refused, redirects are not followed)
  *(documented, engine/README.md "Drive times by road")*, and, only with
  `TIMETABLES_SOURCE=s3`, the gtfs service's private bucket, read only
  (`engine/src/timetables/source.ts:126`, server#173) *(documented,
  engine/README.md "Timetable file")*, and, only with `PUBLISHER_REALTIME`
  set, the live data addresses that feed publishers entered at the
  repository, over https on the standard port and only at public addresses
  (`engine/src/publisher-rt/fetch.ts`, server#47; `P-PUBLISHER-LIVE-GUARDED`)
  *(documented, engine/README.md "Live data of publishers")*. Search: `grep -rn "fetch(\|node:net\|node:https\?\b\|WebSocket" engine/src` —
  five `fetch` calls (`auth.ts`, `fcm.ts`, `centrifugo.ts`,
  `routing/client.ts`, `timetables/source.ts`) and `request` of `node:https` in
  `publisher-rt/fetch.ts`; the HTTP server comes from `@hono/node-server`.
- **Outbound network, gtfs service**: gtfs-data.jp's API and, over https,
  the storage host its file addresses redirect to (`gtfs/src/gtfsdatajp.ts:236`); ODPT's catalogue, file server and, over https,
  the storage host its redirects may name (`gtfs/src/odpt.ts:67`); the
  database; the private bucket and, when set, the feeds bucket. A file
  address from a listing is requested only on the API's own origin
  (`gtfs/src/gtfsdatajp.ts:229`), and no address found inside a feed is
  requested *(documented, gtfs/README.md "What
  it does", "Second source: ODPT")*. Search:
  `grep -rn "fetch(\|request(" gtfs/src`.
  The validators have no network (`P-VALIDATORS-CONTAINED`).
- **Outbound network, database**: none. No `pg_net` or `http` extension is
  created; the extensions are PostGIS, pgcrypto and pg_cron *(maintainer, 2026-12)*. Search: `grep -rn "create extension" supabase/migrations` — 3 hits,
  all in `20261123111624_extensions.sql`.
- **Outbound network, `invite-staff`**: Supabase Auth's admin API (which
  sends the invitation email) and the database, with the service-role key
  *(maintainer, 2026-12)*; and, when the `SMTP_*` secrets are set, the SMTP
  server they name (TLS required, through `supabase/functions/_shared/smtp.ts`),
  for the notice to an address that already has an account (office#156)
  *(documented, README "Staff")*.
- **Outbound network, `send-auth-email`**: only the SMTP server the
  `SMTP_*` secrets name (TLS required: port 465 TLS from the start, any
  other port STARTTLS), through `supabase/functions/_shared/smtp.ts`, with
  a 3.5-second deadline for the whole send (short SMTP timeouts per step)
  because Auth waits about 5 seconds; no database, no Auth API, no other
  host *(documented, README "Staff sign-in email", "Auth emails with a
  plain-text part"; `supabase/functions/_shared/smtp.ts` header)*. Search:
  `grep -rn "fetch(\|createTransport\|Deno.connect" supabase/functions/send-auth-email supabase/functions/_shared/smtp.ts` —
  the one transport at `supabase/functions/_shared/smtp.ts:35`.
- **Logs, `send-auth-email`**: refusals and failures only, with the email
  kind and the SMTP error's `code`, `responseCode` and `command`; never the
  address, the code, a name or the SMTP server's reply text *(documented,
  `supabase/functions/send-auth-email/index.ts` comment "No addresses,
  codes or names in logs"; `supabase/functions/send-auth-email/handler.ts`
  comment "log only the codes")*.
- **Outbound network and logs, `register-shared-phone`**: only the database,
  with the service-role key. It logs failures only, with the database's
  error message and code, never the code or the secret *(documented,
  `supabase/functions/register-shared-phone/index.ts` comment "No codes or
  secrets in logs")*.
- **Outbound network and logs, `staff-card`**: the database and Supabase Auth
  (the check of the caller's token), with the service-role key, and the SMTP
  server the `SMTP_*` secrets name (`supabase/functions/_shared/smtp.ts`), for
  one plain-text notice to the driver after the answer. It logs failures only:
  the database's error message and code, and for the notice the SMTP error's
  `code`, `responseCode` and `command`; never the secret, the start code, a
  name or an address *(documented, `supabase/functions/staff-card/index.ts`
  comment "No secrets, codes, addresses or names in logs";
  `supabase/functions/staff-card/handler.ts` comment "log only the codes")*.
- **Outbound network and logs, `card-sign-in`**: only the database and Supabase
  Auth (a sign-in link that is used at once and never sent, one refresh, the
  check of a caller's token when a PIN is changed), with the service-role key.
  It logs failures only: the step and the error's message, code and status;
  never a secret, a PIN, a code, a token or an address *(documented,
  `supabase/functions/card-sign-in/index.ts` comment "No secrets, codes, PINs,
  tokens or addresses in logs")*.
- **Outbound network and logs, `add-driver`**: only the database and Supabase
  Auth (the check of the caller's token; the admin API to make an account, and
  to delete it again on failure), with the service-role key; nothing is sent
  to anybody. It logs failures only: the error's message and code, and the id
  of an account it could not delete; never a name or an address *(documented,
  `supabase/functions/add-driver/handler.ts` header: "Nothing is sent")*.
- **Outbound network and logs, `delete-checklist-photos`**: only the database
  and Supabase Storage, with the service-role key. It logs how many files it
  deleted, and an error's message; never a file name *(documented,
  `supabase/functions/delete-checklist-photos/index.ts` comment "Counts only,
  no file names")*.
- **Outbound network, `sign-up-account` and `create-operator`**: Cloudflare
  Turnstile's siteverify at `challenges.cloudflare.com` (the secret, the
  token and, only when `SIGNUP_CLIENT_IP_HEADER` is set, the client's
  address), Supabase Auth (the admin API to create or confirm an account in
  `sign-up-account`; the token check in `create-operator`) and the database,
  with the service-role key; neither sends an email
  *(documented, `supabase/functions/_shared/turnstile.ts` header;
  `supabase/functions/sign-up-account/handler.ts` header: "nothing is
  sent")*. Search: `grep -rn "fetch(\|fetchFn(" supabase/functions/_shared/turnstile.ts supabase/functions/sign-up-account supabase/functions/create-operator` —
  the one call at `supabase/functions/_shared/turnstile.ts:52`.
- **Logs, sign-up functions**: failures only, with the dependency's error
  message and code; the functions themselves log neither the email address
  nor the operator name *(documented,
  `supabase/functions/sign-up-account/handler.ts` comment "No email in
  logs"; `supabase/functions/create-operator/index.ts` comment "No names or
  emails in logs")*.
- **Child processes**: none in the Engine (no `child_process`); the
  container healthcheck runs `wget` against `127.0.0.1:8080/healthz`
  *(maintainer, 2026-12)*. Search: `grep -rn "child_process\|spawn\|exec(" engine/src` — 0 hits.
- **Child processes, gtfs service**: only the two validators, each without a
  shell string built from input, with only `PATH` and `LANG` in the
  environment, a timeout that ends in `SIGKILL`, a memory limit (for
  MobilityData's, the Java heap) and capped console output (`gtfs/src/validate.ts:85`), started in the validators' container *(documented, `gtfs/src/validate.ts`
  header)*. Search: `grep -rn "child_process" gtfs/src` — 1 hit.
- **Files**: the Engine reads the FCM key file once at start
  (`engine/src/alerts/fcm.ts:78`) *(maintainer, 2026-12)* and writes only
  under `TIMETABLES_DATA_DIR`: the current timetable file and area files,
  and `engine-lifecycle.json`, how the last process ended *(documented,
  engine/README.md "Timetable file", "Area files", "How the last process
  ended")*.
- **Files, gtfs service**: feed copies for the validators under `/tmp`,
  timetable builds in `GTFS_WORK_DIR`, emptied after each run *(documented,
  deploy/README.md "gtfs service")*.
- **Environment**: read only in `engine/src/config.ts` *(maintainer, 2026-12)*.
- **Logs**: JSON lines on stdout, rotated by Docker at 5 × 10 MB. Never
  coordinates, request paths, tokens, push targets or client IPs; device IDs
  of known devices only at `LOG_LEVEL=debug`; nothing about unknown devices
  *(documented, deploy/README.md "Logs and status": "The engine never logs
  coordinates or request paths"; engine/README.md "Positions (OsmAnd)",
  "Logs"; `engine/src/log.ts` header)*. cloudflared logs the full URL of a
  failed request *(documented, deploy/README.md "What reaches the logs")*.
- **Logs, gtfs service**: feed ids, counts, states and errors, with the
  database password and the bucket keys replaced; on GitHub Actions they are
  public (`D-JOB-LOG-MASKING`) *(documented, gtfs/README.md "Running on
  GitHub Actions": "The service logs only feed ids, counts and states")*.
- **Database writes by the gtfs service**: `gtfs_source` and
  `gtfs_source_version`, the imported operators, the public codes of their
  routes and stops, the end of follows whose stop, route or trip left a
  feed, and `gtfs_feed` *(documented, gtfs/README.md "Import", "Timetable
  files", "Export (publishing GTFS-JP)")*.
- **Bucket writes by the gtfs service**: feed copies (written once, never
  deleted), timetable and area files, the manifest, and the operators' own
  feeds *(documented, gtfs/README.md "The bucket (Cloudflare R2)")*.
- **Database writes by the Engine**: trip state, stop events, ETAs,
  `vehicle_state`, `recent_position`, `alert_delivery`, `follow_notice.pushed_at`,
  `private.pause_told` and `subscription.pause_push_requested_at`
  (`private.claim_pause_push`),
  `device.push_token` (cleared on an invalid target), crew push targets
  (deleted when invalid) and what was pushed, late messages of the crew as
  posts to riders (`late_message`, `post`), notices of operators' own systems
  with their log (`post`, `api_notice`, `private.api_key_event`,
  `private.api_notice_request`; server#454), automatic shift ends,
  `print_sheet_scan`, the state of emails to owners (`private.support_mail`,
  `private.api_key_mail`, `private.timetable_end_mail`, with
  `private.timetable_end_told`) *(documented, README "The engine"; engine/README.md
  "How a position is processed", "Arrival alerts", "Printed sheets",
  "Emails about support access", "Emails about API keys", "Emails about
  timetables that end soon", "Public API")*.
- **Scheduled jobs in the database**: `buspilot-purge-expired-data` (daily),
  `buspilot-purge-positions` (hourly), `buspilot-purge-unstarted-trips`
  (daily), `buspilot-purge-catalog-changes`
  (hourly, server#253; also deletes the run log of the next job after a
  day), `buspilot-purge-shared-phone-codes` (hourly, server#390: expired
  codes), `buspilot-purge-staff-cards` (hourly, server#391: ends card sessions
  past their time, deletes old session rows and log entries),
  `buspilot-sweep-card-only-addresses` (hourly, server#393: takes back an
  address left over from a broken-off sign-in),
  `buspilot-purge-card-only-accounts` (hourly, server#393: deletes accounts of
  drivers without an address once no shift, checklist record or entry of
  the staff card log refers to them),
  `buspilot-purge-api-keys` (daily, server#451: emails, log, usage and ended
  keys of the public API past their time, and remembered requests for notices,
  server#454), `buspilot-purge-timetable-end-mails` (daily, server#521),
  `buspilot-purge-checklist-photos` (daily, server#32: the rows
  of checklist photos past their time),
  `buspilot-catalog-timed-posts` (every minute, server#256: raises
  catalog versions and logs post ids when a post's publish or expiry time
  passes), `buspilot-keep-alive` (every 6 hours)
  *(documented, README "Keep-alive"; deploy/README.md "Positions in the
  database"; `supabase/migrations/20261123111634_retention.sql` header;
  `supabase/migrations/20261216130000_scheduler_retention.sql`;
  `supabase/migrations/20270123100000_catalog_timed_posts.sql` header;
  `supabase/migrations/20270225100000_shared_phones.sql`;
  `supabase/migrations/20270226100000_staff_cards.sql`;
  `supabase/migrations/20270227100000_card_sign_in.sql`;
  `supabase/migrations/20270302100000_card_only_drivers.sql`;
  `supabase/migrations/20270308110000_api_keys.sql`;
  `supabase/migrations/20270313100000_checklist_photos.sql`;
  engine/README.md "Catalog versions", "Timed posts")*.
- **Global state**: the Engine holds a snapshot of every operator's access
  tables (memberships, staff roles, audiences, follows) and the latest fix
  per vehicle in memory *(documented, engine/README.md "Live API", "Who sees
  what")*.

## 1.6 Build-time and configuration variants

Support posture, not defaultness, controls routing. A defect in a supported
configuration is in-model even when the configuration is not the default.

| Knob | Where | Default | Effect on the model | Posture | Provenance |
| --- | --- | --- | --- | --- | --- |
| `DATABASE_URL` role | Engine `.env` | none (required) | the Engine's role bypasses RLS; the live API's own checks then decide what viewers see | required as documented; a role under RLS is unsupported (the Engine would see nothing) | *(documented, engine/README.md "Running": "A role that bypasses RLS")* |
| `SUPABASE_URL` unset | Engine `.env` | unset | `/v1/live/…`, `/v1/member/…`, `/v1/staff/…` and `/v1/vehicle-events` answer 503; public endpoints work | supported (members off) | *(documented, engine/README.md "Running", `SUPABASE_URL`)* |
| `LIVE_CLIENT_IP_HEADER` | Engine `.env` | unset; `CF-Connecting-IP` in `deploy/.env.example` | set: per-IP limits for positions, streams, scans and wrong API keys; unset: none of them, and scan counts can be inflated by one client | set behind Cloudflare is the production posture; unset only for local development; set while the Engine is reachable directly is unsupported (the header can be forged) | *(documented, engine/README.md "Running": "Only set it if every request comes through that proxy")*; posture *(maintainer, 2026-12)* |
| `CENTRIFUGO_*` (`_API_URL`, `_API_KEY`, `_TOKEN_SECRET`, `_CLIENT_URL`, `_TOKEN_TTL_SECONDS`) | Engine `.env` | unset (off) | set: route views also go out on Centrifugo channels, the token endpoint answers, and a client that subscribes again with an unexpired token can keep a channel until the token expires (`D-CHANNEL-TOKEN-TTL`, 600 s by default); unset: SSE only, the token endpoint answers `404`. All four of the first or none (the Engine refuses to start otherwise); the token key at least 32 characters, the API key at least 16 | supported both ways; Centrifugo's server API must be reachable only from the Engine (`R-CENTRIFUGO-PRIVATE`) | *(documented, engine/README.md "Running", "Route channels on Centrifugo")* |
| `ROUTING_URL` | Engine `.env` | unset (off) | set: the Engine sends the stops of live trips without planned times and, while a bus on such a trip is on its way to the first stop or has left the routed line, its position to the routing service there, as coordinates only; its answers change arrival times and when "N minutes before" alerts go out. An IP address that is neither loopback nor private, or a name with a dot outside `.internal`, `.local`, `.lan`, `.home.arpa` and `.localhost`, is refused and routing stays off | supported with the operator's own service on a private network (`R-ROUTING-PRIVATE`); a public service behind a private name is unsupported | *(documented, engine/README.md "Running", "Drive times by road")* |
| `FCM_SERVICE_ACCOUNT_FILE` / `_JSON` | Engine `.env` | unset | unset: no arrival alerts, no follow-notice pushes | both supported | *(documented, engine/README.md "Running")* |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`, `OFFICE_URL` | Engine `.env` | unset | all five of the first set: the Engine emails every owner of an operator when support access starts, is renewed or ends (server#198) and when a key of the public API is made, replaced, widened or ends soon (server#451), and 30 days before a timetable runs out (server#521), TLS required; any unset or wrong: no such emails, support access, keys and timetables are unchanged; the server they name sees owners' addresses, names of operators and routes, and names and first characters of keys | both supported | *(documented, engine/README.md "Running", "Emails about support access", "Emails about API keys", "Emails about timetables that end soon")* |
| `LOG_LEVEL=debug` | Engine `.env` | `info` | logs each known device ID per position | debugging only; not for normal production *(maintainer, 2026-12)* | *(documented, deploy/README.md "Phones": "with `LOG_LEVEL=debug`, which logs each known device's ID")* |
| `TRIP_WINDOW_BEFORE_MINUTES`, `TRIP_WINDOW_AFTER_MINUTES` | Engine `.env` | `15`, `30` | they are the privacy windows: larger values store and show coordinates longer | defaults supported; other values supported as an operator choice that widens §1.11 `P-NO-COORDS-OUTSIDE-WINDOW` *(maintainer, 2026-12)* | *(documented, engine/README.md "Privacy windows")* |
| `LIVE_MAX_AGE_SECONDS` | Engine `.env` | `300` | how long revoked access, and an ended key of the public API, can keep working when the Engine cannot reload | supported | *(documented, engine/README.md "Running": "fail closed")* |
| `PUBLIC_API` | Engine `.env` | off | on: the Engine accepts keys of the public API under `/api/v1/…` (server#452); off: no address of it exists, and no key is read | both supported | *(documented, engine/README.md "Running", "Public API")* |
| `PUBLIC_API_HOST` | Engine `.env` | unset | set: that host name shows only the public API, everything else on it is `404`, also while `PUBLIC_API` is off (`P-API-APART`); unset: the Engine knows no such name, and one that a tunnel sends to it shows the internal addresses too; not a plain host name: the Engine refuses to start | both supported; set before a host name for the API leads to the Engine (`R-API-HOST-FIRST`) | *(documented, engine/README.md "Running", `PUBLIC_API_HOST`)* |
| `PUBLIC_API_MCP` | Engine `.env` | off | on, and `PUBLIC_API` on too: AI assistants may read with a key of the public API at `POST /api/mcp` (on `PUBLIC_API_HOST`: `/mcp`, server#489); off, or `PUBLIC_API` off: that address is `404` | both supported | *(documented, engine/README.md "Running", "AI assistants (MCP)")* |
| `POSITIONS_*`, `LIVE_STREAMS_*` limits | Engine `.env` | see engine/README.md | rate and stream limits | supported | *(documented, engine/README.md "Running")* |
| custom access token hook | `config.toml` `[auth.hook.custom_access_token]`; on self-hosted Auth `GOTRUE_HOOK_*` | on (local and `[remotes]`) | on: password sign-in only for review accounts; off: Supabase Auth allows password sign-in for any account with a password, `card-sign-in` opens no session, and nothing keeps a driver without an email address to card sessions | on is required; a deployment without the hook is unsupported for production | *(documented, README "Sign-in for app review": "without the hook, Supabase Auth allows it")*; posture *(maintainer, 2026-12)* |
| Send Email hook (server#13) | hosted dashboard (Authentication → Hooks), kept out of `config.toml`; on self-hosted Auth `GOTRUE_HOOK_SEND_EMAIL_ENABLED`, `_URI`, `_SECRETS` | off locally (`config.toml` declares only the function); on the hosted project switched on by hand | on: Auth calls `send-auth-email` for every auth email instead of its own mailer, and the sign-in code and the invitation go out as HTML and plain text over the `SMTP_*` server; every other email kind is refused, and when the function or SMTP fails nobody gets a code (`D-AUTH-EMAIL-SMTP-DOWN`); off: Auth sends through its own SMTP settings, HTML only | both supported; switch it on only after `SEND_EMAIL_HOOK_SECRET` and the `SMTP_*` secrets are set (`R-SEND-EMAIL-HOOK-SETUP`); undo by disabling the hook | *(documented, README "Set by hand in the dashboard": "Keep `[auth.hook.send_email]` out of `config.toml`, so a merge cannot switch it off"; README "Staff sign-in email", "Auth emails with a plain-text part")* |
| app review account and review data | `private.review_account`, `supabase/scripts/play-review-account.sql` | none | one password account, a driver of the demo operator only; an always-due review trip on its "Bus 2"; the rider review code (the seed's published invite code) with no expiry or use limit | supported on the demo project only | *(documented, README "Sign-in for app review")* |
| anonymous sign-ins, sign-ups, email confirmation | `config.toml` `[auth]`, set by hand first | on, on, off | anyone can create an anonymous or email account without a role | supported | *(documented, README "Hosted project (demo)": "Anonymous sign-ins on, email confirmation off, sign-ups allowed")* |
| CAPTCHA on anonymous sign-in | `config.toml` `[auth.captcha]` | off (commented out) | without it, anonymous accounts are limited only by Supabase's per-IP rate (`anonymous_users`, 30 per hour per IP locally) | supported now; buspilot-org/server#10 plans Turnstile *(maintainer, 2026-12)* | *(documented, supabase/config.toml `[auth.rate_limit]` `anonymous_users`)* |
| settings set by hand in the dashboard | hosted project | SMTP through Cloudflare, email limit 30 per hour, "enable RLS on new tables automatically", the Send Email hook (server#13) with its secret | outside `config.toml`, so the integration leaves them alone; a merge cannot switch the Send Email hook off | supported; not visible in this repository | *(documented, README "Hosted project (demo)", "Set by hand in the dashboard"; README "RLS")* |
| `private.signup_setting.enabled` | database, one row; changed by SQL as the operator of the service | `false` | off: both sign-up functions answer `403 sign_up_closed` and `signup_open()` is false; on: anyone can get an account and create one operator of their own (`P-SIGNUP-GATED`) | both supported; off by default, so an installation changes only when it opts in *(maintainer, 2026-12)* | *(documented, `supabase/migrations/20270203100000_self_service_signup.sql` header: "enabled false (default): both steps refuse")* |
| `private.signup_setting.plan` | as above | `demo` (every feature) | the plan of every operator made by sign-up | supported; `demo` until billing starts *(maintainer, 2026-12)* | *(documented, README "Self-service sign-up": "`demo` by default; the hosted service sets `free` when billing starts")* |
| `private.billing_setting.enforce_limits` | SQL, by the operator of the deployment | off (every operator gets everything) | on: the limits of each operator's plan apply, among them how many days back `trip_track` and `stop_event` can be read (`history_days`, server#365); followers of a route that pauses are told (server#260) | both supported | *(documented, README "Plans and entitlements")* |
| `max_accounts_per_day`, `max_accounts_per_client_per_day`, `max_operators_per_day` | `private.signup_setting` | 100, 5, 20 per rolling 24 hours | caps on `sign-up-account` for the whole installation and per client address (only when the address is known), and on `create-operator` for the whole installation; `0` stops that step | supported | *(documented, README "Self-service sign-up")* |
| `private.signup_setting.hash_key` | as above | 32 random bytes, made by the migration | the key of the HMACs of client addresses and normalised email addresses; a new key starts the per-client counts and the same-person check afresh | supported; service role only | *(documented, `supabase/migrations/20270205100000_signup_hardening.sql` comment on `hash_key`)* |
| `TURNSTILE_SECRET_KEY` | Edge Function secrets | unset | unset: both sign-up functions answer `503 captcha_not_configured`, unless `SIGNUP_CAPTCHA=off`; set: every request needs a token Turnstile accepts | required before sign-up is switched on in a deployment that uses Turnstile (`R-SIGNUP-SETUP`) | *(documented, README hosted setup: "Set it before switching sign-up on; without it the sign-up functions answer 503")* |
| `SIGNUP_CAPTCHA=off` | Edge Function secrets | unset | with no secret, the Turnstile check is skipped and only `enabled` and the caps limit sign-up (voids the CAPTCHA part of `P-SIGNUP-GATED`); with a secret set it changes nothing | supported for self-hosted installations without Turnstile | *(documented, README "Self-service sign-up": "unless `SIGNUP_CAPTCHA=off` skips the check on purpose")* |
| `TURNSTILE_HOSTNAMES` | Edge Function secrets | unset (any host) | set: a token solved on any other host is refused; unset: a token from any page that shows a widget with the site key and the right action is accepted (voids the hostname part of `P-SIGNUP-GATED`) | supported either way; set to Office's host on the hosted service (`R-SIGNUP-SETUP`) | *(documented, README hosted setup: "Also set `TURNSTILE_HOSTNAMES` to Office's host")* |
| `SIGNUP_CLIENT_IP_HEADER` | Edge Function secrets | unset (address unknown) | set: the last entry of that header is the client's address, for the per-client cap and for Turnstile; unset: no per-client cap and no address sent to Turnstile | set only to a header the proxy in front of the functions sets or appends itself *(maintainer, 2026-12)*; a header the client controls is unsupported, since a forged address escapes the per-client cap (`R-SIGNUP-CLIENT-IP-HEADER`) | *(documented, README "Self-service sign-up": "never one the client controls")* |
| `SEND_EMAIL_HOOK_SECRET` | Edge Function secrets | unset | unset: `send-auth-email` answers every call `500` and sends nothing; set: only calls signed with it (Standard Webhooks, within 5 minutes) are served, and whoever holds it can have the function send the sign-in or invitation email to any address (`P-AUTH-EMAIL-SIGNED`) | required before the Send Email hook is switched on; the same secret as the hook's in the dashboard (`R-SEND-EMAIL-HOOK-SETUP`) | *(documented, README "Set by hand in the dashboard": "copy that secret to Edge Functions → Secrets as `SEND_EMAIL_HOOK_SECRET`"; `supabase/functions/send-auth-email/index.ts` header: "Without them every call is refused")* |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` | Edge Function secrets, shared by `invite-staff`, `staff-card` and `send-auth-email` | unset | all five set: all three functions send over that server, TLS required (port 465 TLS from the start, any other port STARTTLS); any unset: `invite-staff` tells no existing account, `staff-card` makes the card but tells no driver, `send-auth-email` answers `500` and sends nothing; `OFFICE_URL` (Office's address in the invitation) unset: `send-auth-email` refuses invitations with `500`, sign-in codes still go out | supported; the sender and server are the operator's choice; a server that is not the operator's would receive every sign-in code (`P-AUTH-EMAIL-SIGNED`, voided), and the drivers' addresses and the names in the notices | *(documented, `supabase/functions/_shared/smtp.ts` header: "Configured only when SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and MAIL_FROM are all set")* |
| `[remotes.demo]` overrides | `config.toml` | site URL `https://office.buspilot.org`, no redirect URLs, TOTP on, seed off | the hosted Auth settings | supported | *(documented, README "Hosted project (demo)", "Deploys")* |
| `seed.sql` | local stack | on locally, off on hosted | a fixed demo invite code and a short device ID | dev-only | *(documented, README "Database": "`seed.sql` adds a fictional demo school"; supabase/config.toml `[remotes.demo]`)* |
| `ENGINE_IMAGE=buspilot-engine:deployed` and the update timer | host `.env`, `deploy/systemd/` | unset (manual: Compose builds from the clone) | automatic: the host runs the image GHCR's `main` tag names, pulled every 5 minutes without credentials (with `coolify/update.env`, Coolify starts it, asked by the updater); manual: the host builds from its clone | both supported, one at a time | *(documented, deploy/README.md "Updating": "There are two ways; use one at a time.")* |
| `engine-update.sh pin`, `rollback` | host | follows `main` | the host stays on a chosen published build or the previous local image | supported | *(documented, deploy/README.md "Everyday commands")* |
| `ENGINE_VERIFY=off`, `ENGINE_SIGNER*` | host (environment of `engine-update.sh`) | on; this repository's image workflow on `main` | off: pulls without checking the signature; another signer: trusts that one (`P-IMAGE-SIGNED` void) | supported, for builds from before signing and for forks | *(documented, deploy/README.md "Signed images")* |
| Engine port published on the host | `compose.yaml` | none published | a published port lets clients bypass Cloudflare and forge the client IP header | unsupported | *(documented, deploy/compose.yaml `engine` comment: "No published port")*; posture *(maintainer, 2026-12)* |
| `TIMETABLES_SOURCE`, `TIMETABLES_S3_*`, `TIMETABLES_DIR`, `TIMETABLES_DATA_DIR`, `TIMETABLES_SYNC_SECONDS` | Engine `.env` | `off`; checked every 300 s | `s3`: imported timetables and area files come from the bucket, over https; `off`: the live API finds no imported stops and trips, and there are no area files; `fs`: a folder, for development | `s3` and `off` supported, with a token that can only read that bucket (`R-GTFS-BUCKETS`); `fs` is dev-only | *(documented, engine/README.md "Running", `TIMETABLES_SOURCE`)* |
| Compose profile `gtfs` | host, `deploy/gtfs.env` | off | on: the host runs the daily import and publishes the operators' feeds; with the daily job on GitHub, it may run only `publish` | supported; never together with `GTFS_DAILY_RUN` for the import (`R-GTFS-ONE-RUN`) | *(documented, deploy/README.md "gtfs service"; gtfs/README.md "Running on GitHub Actions")* |
| `GTFS_DAILY_RUN` | repository variable | unset (off) | `on`: the scheduled job on GitHub Actions runs the import with the secrets of the environment `gtfs-import` and a public log | supported; as above | *(documented, gtfs/README.md "Running on GitHub Actions")* |
| `DATABASE_URL`, `GTFS_S3_*` | `deploy/gtfs.env` or the environment `gtfs-import` | none (required) | the role bypasses RLS; the bucket token can read and write | required as documented, the token for that bucket only (`R-GTFS-BUCKETS`) | *(documented, gtfs/README.md "Running", "The bucket (Cloudflare R2)")* |
| `GTFS_FEEDS_S3_*` | `deploy/gtfs.env` | unset | set: the operators' feeds go to a bucket with a public address; unset: they stay in the private bucket and nobody outside can read them; half set, or the same bucket as the private one: the service refuses to start (`gtfs/src/config.ts:234`) | both supported (`R-FEEDS-BUCKET`) | *(documented, gtfs/README.md "The feeds bucket")* |
| `GTFS_PUBLISH=off` | `deploy/gtfs.env` | `on` | the service builds no operator's feed; files that must go are still removed | supported | *(documented, gtfs/README.md "Running", `GTFS_PUBLISH`)* |
| `GTFS_TOOL_TIMEOUT_S`, `GTFS_TOOL_MEMORY_MB` | `deploy/gtfs.env` | 300, 1536 | how long and with how much memory a validator may read one feed (`P-FEED-GUARDED`) | supported | *(documented, gtfs/README.md "Running")* |
| `GTFS_JP_KIT=off`, `MOBILITYDATA_JAR=off` | environment of the gtfs service | on in the image | a feed is imported without that validator; an operator's changed feed is not published, since a skipped validator has checked nothing | dev-only | *(documented, gtfs/README.md "Running": "skip a validator you don't have installed")* |
| `GTFS_STORAGE=fs`, `GTFS_STORAGE_DIR` | environment of the gtfs service | `s3` | copies and files in a local folder | dev-only | *(documented, gtfs/README.md "Running": "Locally")* |
| `GTFS_DATA_JP_API` | environment of the gtfs service | gtfs-data.jp's API | another address is asked for listings and files, and trusted as that repository | dev-only | *(maintainer, 2026-12)* |
| `CHECK_GTFS_DAILY`, `CHECK_ENGINE` | `checks/wrangler.jsonc` | off | off: nobody is told about a missed import or an engine that is down (`D-MISSED-RUN-NOTICE`, `D-ENGINE-DOWN-NOTICE`) | both supported | *(documented, checks/README.md "Setup")* |

## 1.7 Assumptions about inputs

### Per-input-operand trust table

Coverage: 157 rows. They cover every Engine route in `engine/src/http/`
(positions, health, the member, public and staff routes, scans, area files), the Edge Functions (`invite-staff`, `bus-screen-sign-in`, `register-shared-phone`,
`staff-card`, `card-sign-in`, `add-driver`, `delete-checklist-photos`, `sign-up-account`, `create-operator`, `send-auth-email`), the Data API as one surface
(table writes are decided by RLS and column grants, not row by row here),
the RPCs that a rider or staff member can call, the gtfs service's inputs, the image workflow, the gtfs daily job, the outside checks, the Host tools workflow and the host's updater (grouped where they share
a guard), the access token hook and the database's own indirect inputs
(the access token, change notifications). The other functions in `public`
are trigger functions or are granted to `service_role` only.

| Entry point | Input operand | Attacker-controllable? | Control kind | Caller must enforce | Provenance |
| --- | --- | --- | --- | --- | --- |
| `GET`/`POST /v1/positions` | `id` / `deviceid` | yes: any sender | resource-name | none — `P-POSITION-SENDER-BOUND`; the operator of the deployment and the bus operator's staff keep device IDs secret (`R-DEVICE-ID-SECRET`) | *(documented, engine/README.md "Positions (OsmAnd)", "Who may send", "Security")* |
| `GET`/`POST /v1/positions` | `lat`, `lon`, `timestamp`, `speed`, `bearing`, `accuracy`, `valid` | yes: a holder of a valid device ID | data | none — ranges checked, invalid or too old fixes dropped with `200` | *(documented, engine/README.md "Positions (OsmAnd)", "Request", "How the SDK sends")* |
| `GET`/`POST /v1/positions` | body size; fields in the query string | yes | size | none — 8 KiB body limit (`413`) at `engine/src/http/positions.ts:81`; query-string senders put the ID in proxy logs (`R-DEVICE-ID-SECRET`) | *(documented, deploy/README.md "What reaches the logs")* |
| `GET`/`POST /v1/positions` | request rate | yes | rate | none — 5/s per device ID, 50/s per client IP (`429`) | *(documented, engine/README.md "Positions (OsmAnd)", "Security", rate limits)* |
| `GET`/`POST /v1/positions` | client IP header | yes, unless every request comes through Cloudflare | data | set `LIVE_CLIENT_IP_HEADER` only behind the proxy (`R-CLIENT-IP-HEADER`) | *(documented, engine/README.md "Running", `LIVE_CLIENT_IP_HEADER`)* |
| `GET /healthz` | none | — | — | none — public counters only (`D-HEALTHZ-PUBLIC`) | *(documented, engine/README.md "API" table)* |
| `GET /v1/live/…` (routes, trips, stops, streams) | `Authorization: Bearer <access token>` | yes: any anonymous or staff account, or a forged token | serialized-state | none — `P-JWT-VERIFIED` | *(documented, engine/README.md "Live API", "Members")* |
| `GET /v1/live/…` | `:routeId`, `:tripInstanceId`, `:stopId`; `?part=` on routes, their streams and the topic stream (`live`, `day`, server#311) | yes | resource-name | none — `P-LIVE-MIRRORS-RLS`: unknown, malformed and forbidden IDs all answer `404`; an unknown or repeated `part`, or `day` on a stream, `400` | *(documented, engine/README.md "Who sees what")* |
| `GET /v1/live/centrifugo/token` | `?routes=` (1 to 50 route ids or refs, server#312) | yes | resource-name, size | none — `P-LIVE-CHANNEL-REVOKE`: tokens only for routes the viewer may see now (`P-LIVE-MIRRORS-RLS`), others left out like unknown ones; a channel name depends only on the route and the viewer's route view key; an empty, repeated, malformed or longer list `400`; `404` when Centrifugo is off; `no-store` | *(documented, engine/README.md "Route channels on Centrifugo")* |
| `GET /v1/live/catalog-versions` | `?operators=` (up to 100 operator IDs) | yes | resource-name, size | none — `P-LIVE-MIRRORS-RLS`: an operator is listed only if `private.can_see_operator` would let the viewer read it; unknown, imported and forbidden operators are all left out alike; more than 100 IDs or a malformed list `400` | *(documented, engine/README.md "Catalog versions")* |
| `GET /v1/live/stream` | `?topics=` (up to 100 topics: `me`, `search`, `operator:<id>`, `staff:<id>`, `shift:<id>`, `route:<id or ref>`, `trip:<id>`; at most 20 of them route and trip topics) | yes | resource-name, size | none — `P-LIVE-MIRRORS-RLS` per topic: routes and trips as their single streams, operators as `catalog-versions`, `search` only the version of the listed area files' catalogue, which anyone can fetch (server#113), `me` only hashes of the viewer's own access, audience trips and follows (salted with the viewer's id) and the locations of the stops the viewer's follows show (`private.follows_stop`, server#311); `staff:` only change counters of the operator's trips, positions and open shifts, for its owners and editors (server#286); `shift:` only a salted hash of an open shift's state, for its crew who are staff, its bus's screen and the operator's owners and editors, nothing for an unknown or another's shift; a topic the viewer may not see or loses gets `gone` (`not_found`), the same for unknown and forbidden ids (and imported operators); none visible `404`; an unknown kind, a malformed id, an empty entry, more than 100 topics or more than 20 route and trip topics `400`; the list is fixed per connection | *(documented, engine/README.md "Topic stream")* |
| `GET /v1/live/…` | `If-None-Match` | yes | data | none — compared with the ETag only | *(documented, engine/README.md "Polling, caching and streams")* |
| `GET /v1/live/…/stream`, `GET /v1/live/stream` | number of open streams | yes | rate | none — 10 per user, 200 per client IP, 2000 in all (`429`), backstops set well above normal use; refusals, users opening a stream while they have 4 or more and a total above 80 % are logged once a minute at most and counted in `/healthz` (server#294); a topic stream counts once, whatever its topics (at most 100, at most 20 route and trip views); a stream's slot is taken before any view is built, so a client at its limit costs no builds; at the per-user limit the user's own streams are pinged once and up to 10 requests (`LIVE_STREAMS_PER_USER`) wait at most 1.5 s for one of them to turn out closed (server#292): one probe per user shared by its requests, no callbacks on the streams, more requests refused at once, and only that user's streams are written to | *(documented, engine/README.md "Polling, caching and streams")* |
| `GET /v1/live/…` (polling) | request rate | yes | rate | none claimed — `D-RATE-LIMITS` | *(documented, engine/README.md "Polling, caching and streams": "Every 10–30 s while visible is plenty")* |
| `GET /v1/live/shapes/routes/:route` | `:route` (id or ref), request rate | yes: any anonymous or staff account | resource-name, rate | none — `P-LIVE-MIRRORS-RLS`: only an imported route the viewer may see, also of a feed only for signed-in clients (server#217), else `404`; 1 request/s per user, burst 60 (`429`) | *(documented, engine/README.md "Endpoints", "Refs and shapes of imported routes")* |
| `GET /v1/public/routes/c/:code`, `/stops/c/:code` | `:code` | yes: anyone | resource-name | none — `P-PUBLIC-ONLY-BY-VISIBILITY`; 7 characters, matched in lower case | *(documented, engine/README.md "Short codes (public addresses)")* |
| `GET /v1/public/links/routes/:name/:slug`, `/links/stops/…` | name, slug, request rate | yes: anyone | resource-name, rate | none — `P-READABLE-LINKS-BY-CHOICE`, `P-PUBLIC-ONLY-BY-VISIBILITY`; answers only the short code; 200 links that lead nowhere at once per client IP (IPv6: per /64), then one every 10 s (`429`), only with `LIVE_CLIENT_IP_HEADER` (`D-READABLE-NAMES`) | *(documented, engine/README.md "Readable links")* |
| `GET /v1/public/shapes/routes/:route` | `:route` (id or ref) | yes: anyone | resource-name | none — `P-PUBLIC-ONLY-BY-VISIBILITY`; answers only for a public imported route of a feed marked open, from the timetable file; a route of a feed only for signed-in clients answers the same `404` as an unknown one (server#217) | *(documented, engine/README.md "Refs and shapes of imported routes", "Feeds only for signed-in clients")* |
| `GET /v1/public/areas`, `/v1/public/areas/:id/:version.json` | `:id`, `:version` | yes: anyone | resource-name | none — `P-AREA-FILES-PUBLIC-DATA`; the id and version must match a fixed pattern and a file the catalogue names, or one kept for 11 minutes after an earlier build or a restart, never a path | *(documented, engine/README.md "Area files"; docs/area-files.md)* |
| `GET /v1/public/gtfs-rt/:feedCode/:kind.pb`, `….json` | `:feedCode`, `:kind`, request rate | yes: anyone | resource-name, rate | none — `P-PUBLIC-ONLY-BY-VISIBILITY`, `P-POSITION-ONLY-ACTIVE-TRIP`; only with `GTFS_RT` on, for an operator whose timetable file is published; built from what a visitor without an account gets, for scheduled trips of that file only, and as alerts from published news that everyone may read about a public route (news about one trip, such as a late message from the crew, only if that trip is itself in the feed), at most every 5 s per feed and only when asked for; no crew and no vehicle row id, the vehicle's id in the feed changes every service day (it is a hash without a secret: someone who knows the vehicle's row id can work it out) | *(documented, engine/README.md "GTFS-Realtime")* |
| `GET /v1/public/…` | request rate | yes | rate | none in the Engine; responses are cacheable for 5 s at the edge (`D-RATE-LIMITS`) | *(documented, engine/README.md "Polling, caching and streams", public pages)* |
| `POST /v1/public/scans` | body `{"src"}` | yes: anyone; sheet IDs are printed in public | data, size, rate | none — always `204`; unknown sheets and bodies over 1 KiB ignored; per-sheet and per-IP limits (`D-SCAN-COUNTS`) | *(documented, engine/README.md "Printed sheets (scan counts)")* |
| `GET /api/v1/…` (on `PUBLIC_API_HOST`: `/v1/…`) | `Authorization: Bearer <key>` | yes: anyone, also a forged or an ended key | serialized-state | none — `P-API-KEY-CHECKED`: only the exact form of a key is looked up, by its SHA-256 hash; unknown, ended and expired answer the same `401` | *(documented, engine/README.md "Public API")* |
| `GET /api/v1/…` | path, `Host`, the host in the request line | yes: anyone | resource-name | none — `P-API-APART`: on the API's host name everything but the API is `404` | *(documented, engine/README.md "Public API", "Address")* |
| `GET /api/v1/trips` | `route`, `status` | yes: a holder of a key | resource-name | none — `P-API-READ-COVERED`: a route that the key does not cover, or that is no route at all, is `404`; another status or a parameter given twice `400`; unknown parameters are ignored | *(documented, engine/README.md "Public API"; `engine/public-api.openapi.json`)* |
| `GET /api/v1/trips/{id}` | trip id | yes: a holder of a key | resource-name | none — `P-API-READ-COVERED`: everything that `GET /v1/trips` does not list is `404` | *(documented, engine/README.md "Public API"; `engine/public-api.openapi.json`)* |
| `GET /api/v1/notices`, `GET /api/v1/notices/{id}` | notice id | yes: a holder of a key | resource-name | none — `P-API-READ-NOTICES`: everything that the key may not read is `404`; at most the newest 200 and about 1 MB of text in the list, besides late messages of the crew | *(documented, engine/README.md "Public API"; `engine/public-api.openapi.json`)* |
| `POST /api/v1/notices` | `Idempotency-Key`, target, category, title, body, end, `push`, `publish` | yes: a holder of a key | data, resource-name | none — `P-API-WRITE-CHECKED`, `P-API-NOTICE-LIMITS`, `P-API-NOTICE-ONCE`: `Idempotency-Key` 1 to 255 visible ASCII characters; unknown fields are refused; title and body at most 200 and 10,000 characters in up to 10 languages, no control characters; an end ahead and within a year, a must for a cancellation; what the texts say is not checked (`D-API-NOTICE-UNCHECKED`) | *(documented, engine/README.md "Public API"; `engine/public-api.openapi.json`)* |
| `PATCH /api/v1/notices/{id}`, `POST /api/v1/notices/{id}/withdraw` | notice id; title, body, end | yes: a holder of a key | resource-name, data | none — `P-API-NOTICE-OWN`: another's notice is `404`; checked like a new one; target, category and push cannot be changed, an ended notice does not come back | *(documented, engine/README.md "Public API"; `engine/public-api.openapi.json`)* |
| `GET /api/v1/…` | `If-None-Match` | yes: a holder of a key | data | none — compared with the ETag only, after the key is checked | *(documented, engine/README.md "Public API")* |
| `POST /api/mcp` (on `PUBLIC_API_HOST`: `/mcp`) | `Authorization: Bearer <key>`, `Origin`, method | yes: anyone, also a forged or an ended key | serialized-state | none — `P-MCP-SAME-AS-KEY`: the check of `P-API-KEY-CHECKED`, before any of the body is read; any `Origin` is `403`, another method `405` | *(documented, engine/README.md "AI assistants (MCP)")* |
| `POST /api/mcp` | JSON-RPC message, name of a tool, `routeId`, `tripId`, `noticeId`, `status`, `minMinutes`, `offset` | yes: a holder of a key, and whoever can influence what their assistant asks | data, resource-name | none — `P-MCP-SAME-AS-KEY`, `P-MCP-READ-ONLY`: at most 32 KB, one message for each request, read by the MCP SDK; each tool has a strict schema, unknown fields are refused; a route, trip or notice that the key may not read gets the same refusal as one that does not exist | *(documented, engine/README.md "AI assistants (MCP)"; `engine/test/unit/mcp.test.ts`)* |
| `GET /api/v1/…` | request rate, body size | yes: anyone | rate, size | none — 60 a minute per key, 20 a minute per client address without a key that works (only with `LIVE_CLIENT_IP_HEADER`), 50 a second for all keys together (`429`); a body is read only for a key with `notices:draft` or `notices:publish`, up to 256 KB and for at most 10 seconds (`413`, `400`); at most 2 requests about notices use the database at once, 1 per operator, and 15 per operator and 60 in all wait, else `503` | *(documented, engine/README.md "Public API", "Limits")* |
| `GET /v1/public/listed-areas`, `/v1/public/listed-areas/:id/:version.json` | `:id`, `:version` | yes: anyone | resource-name | none — `P-LISTED-AREAS-BY-CHOICE`; the id and version must match a fixed pattern and the current file the catalogue names; a replaced one answers `404` at once | *(documented, engine/README.md "Listed Office operators"; docs/area-files.md "Listed files")* |
| `GET /v1/member/areas`, `/areas/:id/:version.json` | `Authorization: Bearer <access token>`, request rate | yes: any anonymous or staff account, or a forged token | serialized-state, rate | none — `P-JWT-VERIFIED`: the token is checked before any answer; whole feeds that may not be handed out for reuse (server#217) are served only here, their shapes only at `/v1/live/shapes/routes/:route` (1 request/s per user, burst 60), while single public pages by short code still show them; anonymous rider accounts count as signed in, so the rule keeps them off public addresses, not from someone who takes an account; 0.5 requests/s per user, burst 60 | *(documented, engine/README.md "Area files", "Feeds only for signed-in clients")* |
| `GET /v1/staff/vehicles/:id/check`, `/operators/:id/status` | access token; `?shift=` (a shift id, check only) | yes | serialized-state, resource-name | none — `P-JWT-VERIFIED`; anonymous accounts answer `404`; `shift` adds only `shiftFollowed`, true or false: whether the shift is on this vehicle and open, or ended within a day, as the Engine knows it, asked after the same access check | *(documented, engine/README.md "System check", "Endpoints")* |
| `GET /v1/staff/…` | `:vehicleId`, `:operatorId` | yes: any staff member of any operator | resource-name | none — `P-TENANT-RLS` (read from the database per request); unknown and forbidden IDs both `404` | *(documented, engine/README.md "System check": "Unknown IDs and IDs the caller may not check both answer `404`")* |
| `POST /v1/vehicle-events` | access token; `deviceId`, `events[]` (`id`, `time`, `battery`, `warnings`); body size, request rate | yes: any staff member of any operator | serialized-state, data, size, rate | none — `P-JWT-VERIFIED`, `P-PHONE-HEALTH-OWN-SHIFT`; anonymous accounts answer `404`; each event has a fixed form, everything else in it is dropped, tag events are ignored; at most 64 KiB (`413`), 100 events and 1 request every 5 s per user, burst 20 (`429`) | *(documented, engine/README.md "Phone health")* |
| `POST /functions/v1/invite-staff` | access token | yes | serialized-state | none — `P-INVITE-STAFF-OWNER-ONLY` (`verify_jwt` and a second check) | *(documented, supabase/config.toml `[functions.invite-staff]` `verify_jwt`; README "Staff")* |
| `POST /functions/v1/invite-staff` | `operator_id`, `email`, `role`, `display_name` | yes: any signed-in user | data, resource-name | none — only owners of `operator_id` add staff; at most 10 per operator and 15 per project per hour | *(documented, README "Staff")* |
| Data API (`/rest/v1/<table>`) | any table, column, filter, `select` embedding | yes: anon key holders and every account | resource-name, data | none — `P-TENANT-RLS`, `P-ANON-READ-ONLY`; `max_rows` 1000 per response | *(documented, README "RLS"; `supabase/migrations/20261123111629_row_level_security.sql` header)* |
| Data API | row writes (insert, update, delete) | yes: staff and rider accounts | data | none — RLS `with check` and column grants; composite foreign keys keep a row inside its operator | *(documented, `supabase/migrations/20261123111627_schema.sql` header comment on composite keys)* |
| Data API | sizes of text, jsonb and arrays in writes (`invite_code.label`, live trip titles, `device.push_token`, pattern names, checklist answers) | yes: staff for operator data; any rider for `device` and follows | size | none — `P-INPUT-SIZE`: text, names in each language, jsonb lists and the push token are capped; a write over a cap is refused (`23514`; checklist answers `22023`) | *(documented, `supabase/migrations/20261223100000_input_limits.sql` header)* |
| Storage bucket `operator-branding` | uploads under `<operator_id>/` | yes: owners | data, size | none — owners of that operator only; PNG, JPEG or WebP, at most 2 MiB; public read by URL | *(documented, README "Branding")* |
| Storage bucket `checklist-photos` | uploads as `<photo id>.jpg` | yes: staff | data, resource-name, size | none — `P-CHECKLIST-PHOTOS`: only a photo that the caller's own check announced (or a check on the caller's bus screen), once, within 7 days; JPEG by its declared type, at most 1 MiB; private, nobody replaces or deletes a file; what the picture shows or still carries is not checked (`D-CHECKLIST-PHOTO-CONTENT`) | *(documented, README "Photos in checklists"; `supabase/migrations/20270313100000_checklist_photos.sql` header)* |
| `redeem_invite_code(code)` | `code` | yes: any anonymous account | data, rate | none — `P-INVITE-CODE-HASHED`; at most 10 failures per hour per account (`D-ANON-ACCOUNTS-FREE`); a Buspilot support account that is not on the operator's staff is refused with `42501` (`P-SUPPORT-GRANT-ONLY`) | *(documented, README "Riders", "Support access (managed mode)"; `supabase/migrations/20261123111632_invite_codes.sql` header)* |
| `create_invite_code`, `revoke_invite_code`, `reissue_invite_code` | `audience_id`, code `id`, `label`, `expires_at`, `max_uses` | yes: staff of any operator | resource-name, data | none — editors of the code's operator only | *(documented, README "Riders")* |
| `join_public_route(route_id)` | `route_id` | yes: any account | resource-name, rate | none — active public routes only; 50 per device, 30 per hour | *(documented, README "Joining without a code")* |
| `resolve_public_code(code)` | code | yes: anyone (anon) | resource-name | none — `P-PUBLIC-ONLY-BY-VISIBILITY`; no row unless public, the same answer for every caller | *(documented, README "Short codes", "Resolving")* |
| `set_readable_links(operator_id, enabled, name)` | operator, switch, name | yes: any signed-in user | resource-name, data, rate | none — `P-READABLE-LINKS-BY-CHOICE`; owners of that operator only (`42501`); a new name only with an active public route; one answer for a name that is taken, was taken or is kept back; 20 new names asked for in 24 hours, 3 taken in 30 days, 10 in all | *(documented, README "Readable links")* |
| `follow_stop(…)`, direct writes to `subscription`, `subscription_route` | stop, scope, routes, trip, audience, schedule, trigger | yes: any rider device | resource-name, data | none — a device follows only stops and routes it can see, and (scope `audience`) only audiences it is an active member of, at stops their live trips planned; at most 100 follows per device and 50 routes per follow, `trigger_value` at most 120 minutes or 50 stops (`P-INPUT-SIZE`); a Buspilot support account that is not on the operator's staff can make no new follow there while a grant is open (`42501`) | *(documented, README "Follows", "Access (RLS)", "Support access (managed mode)")* |
| `follow_stop_ref(…)`, `join_public_route_ref(…)`, `resolve_public_code_ref(code)` | feed key and refs, code | yes: any rider device; a code: anyone | resource-name, data | none — `P-TENANT-RLS`; a ref must be well formed and belong to an imported operator's feed, whose timetable is public, and the limits on follows and joined routes apply; whether the stop, route or trip exists is checked by the Engine against the timetable file | *(documented, `supabase/migrations/20270109100000_ref_follows.sql` header)* |
| `catalog_changes(operator, part, since)` | operator ID, part, version | yes: signed-in accounts (not anon) | resource-name, size | none — `P-LIVE-MIRRORS-RLS`: answers only for an Office operator `private.can_see_operator` lets the caller see, `null` for hidden, unknown and imported operators alike; lists the ids of rows changed since `since` (also of rows the caller cannot read: random uuids, never content; also posts whose publish or expiry time passed, server#256), at most 2,000 ids and 20,000 log rows read, else `reset`; an unknown part `22023`; the log itself (`catalog_change`) has no client privileges and is kept 7 days (server#253) | *(documented, README "Catalog delta reads"; engine/README.md "Delta reads"; `supabase/migrations/20270122100000_catalog_changes.sql` header)* |
| `my_routes()`, `delete_my_device()` | none (the caller) | yes | — | none — own rows only; `delete_my_device` deletes only an anonymous caller | *(documented, README "Rider app RPCs")* |
| `service_days(from, to, operator_id)` | date range, operator | yes: anyone | data, size | none — at most 400 days (`supabase/migrations/20270315100000_run_on_holidays.sql:151`); calendars by RLS | *(documented, README "National holidays": "`service_days(from, to, operator_id)` returns the dates each visible calendar runs")* |
| `tracking_shift_open(device_id)` | a phone ID | yes: anyone (anon) | resource-name | none — answers only true or false for an open shift with that phone (`D-SHIFT-OPEN-ORACLE`) | *(documented, `supabase/migrations/20261205100000_system_check.sql` header: "Reveals nothing else: no shift, vehicle or operator.")* |
| `end_trip_early(trip_instance, reason, only planned)` | trip instance, reason, whether only a trip not started | yes: staff of any operator | resource-name | none — crew (not left) of the open shift of the trip's vehicle, for its running trip or one of today's, or owners and editors of its operator; a trip any vehicle may run only by owners and editors through this function (staff may still set `status` directly under the older staff update policy); `ended_by`/`end_reason` only through it (trigger) | *(documented, engine/README.md "Ending a trip early"; `supabase/tests/54_end_trip_early_test.sql`, `supabase/tests/99_end_trip_open_stops_test.sql`)* |
| `issue_bus_screen_code(vehicle)`, `revoke_bus_screen(vehicle)` | vehicle id | yes: staff | resource-name | none — issuing: real owners and editors of the vehicle's operator, not support, for an active vehicle; revoking: owners and editors (support with open access too, through `private.can_edit` at `supabase/migrations/20270126100000_bus_screen.sql:475`) | *(documented, `supabase/migrations/20270126100000_bus_screen.sql` comment on `issue_bus_screen_code`: "Owners and editors (not support)."; `supabase/tests/60_bus_screen_test.sql`)* |
| `POST /functions/v1/bus-screen-sign-in` body `{ code }` | a one-time code | yes: anyone, no session | data | none — a code that is unknown, used or expired gets one answer (`400 invalid_code`); every `POST` answer takes at least 1 s; a code works once | *(documented, `supabase/functions/bus-screen-sign-in/handler.ts` header: "a wrong code is not told apart from a right one by time")* |
| `claim_bus_screen_code(code)`, `attach_bus_screen(user, vehicle, created_by)` | code, new user, vehicle | no: `service_role` only (the Edge Function) | data | trusted | *(documented, `supabase/migrations/20270126100000_bus_screen.sql` grants)* |
| `bus_screen_status()`, `bus_checklists()`, `bus_shift(shift)` | none, or a shift id | yes: a bus account | resource-name | none — the caller's own screen (`private.my_bus_screen`, else `42501`); its bus, today's crew (names only), its open shift, its operator's active checklists for its bus; `bus_shift` only a shift of its own bus (else null) | *(documented, README "Bus screens"; `supabase/tests/60_bus_screen_test.sql`, `61_bus_screen_trips_test.sql`)* |
| `bus_start_shift(user, planned, takeover, client id, started at)`, `bus_submit_checklist(user, …)`, `bus_trips_today(user)` | a person (user id), planned shift, answers | yes: a bus account | resource-name | none — the person must be on today's crew of the caller's bus (staff who may drive it: its drivers, and owners or editors planned on it today, or yesterday while that shift is not over); a start sent later (`started at`) also takes someone planned on this bus on the day it names, at most 7 days back; `bus_trips_today` also takes anyone still on the bus's open shift, and a checklist for a shift only that shift's driver (`bus_recent_shift_driver`: the driver, or an assistant when no driver is left): an open shift, or one started on a bus screen that ended within a day, then only a run queued on the screen, and a start check only if the shift was started without signal; then the usual function runs as that person, on that bus, with the screen's device ID; `bus_trips_today` keeps only this bus | *(documented, README "Bus screens"; `supabase/migrations/20270127100000_bus_screen_trips.sql` header)* |
| `bus_record_shift_check(shift, result)`, `bus_end_shift(shift)`, `bus_end_trip_early(trip_instance, reason)` | shift, trip instance, reason | yes: a bus account | resource-name | none — only an open shift of the caller's bus, for `bus_end_shift` also one started on a bus screen that ended within a day, run as its driver; `bus_end_trip_early` only a trip of this bus (its own vehicle, else its timetable trip's) that is running or of today or yesterday in the operator's time zone, the row locked while checked | *(documented, `supabase/migrations/20270127100000_bus_screen_trips.sql` header; `supabase/tests/61_bus_screen_trips_test.sql`)* |
| `issue_shared_phone_code(operator, name)`, `remove_shared_phone(id)` | operator id, phone name, phone or code id | yes: staff | resource-name, size | none — issuing: real owners and editors of the operator, not support; the name 1–60 characters without control characters; at most 50 open codes and 1000 phones (open codes included) per operator; removing a phone or an unused code: owners and editors (support with open access too, through `private.can_edit` at `supabase/migrations/20270225100000_shared_phones.sql:177`, logged for the owners) | *(documented, README "Shared phones"; `supabase/tests/81_shared_phones_test.sql`)* |
| `POST /functions/v1/register-shared-phone` body `{ code }` | a one-time code | yes: anyone, no session | data | none — a code that is unknown, used or expired, or whose maker is no longer an owner or editor, gets one answer (`400 invalid_code`); every `POST` answer takes at least 1 s; a code works once | *(documented, README "Shared phones"; `supabase/functions/register-shared-phone/handler.ts` header: "a wrong code is not told apart from a right one by time")* |
| `register_shared_phone(code)` | code | no: `service_role` only (the Edge Function) | data | trusted | *(documented, `supabase/migrations/20270225100000_shared_phones.sql` grants)* |
| `POST /functions/v1/staff-card` body `{ action, operator_id, user_id }` | action, operator id, the driver's user id | yes: any access token | resource-name | none — `P-STAFF-CARD-ISSUE`: `make_card` or `make_start_code`, the ids UUIDs, anything else `400 invalid_request`; without a valid token of a non-anonymous account `401`; the caller a real owner or editor of the operator, not support, else `403`; the person a driver there who has signed in themself (or was added without an email address) and has no support, app review or bus account (`make_card`) or has a card (`make_start_code`), else `409` without the reason; at most 10 cards and start codes a day per person and operator, then `429` | *(documented, README "Staff cards"; `supabase/functions/staff-card/handler.ts` header)* |
| `make_staff_card(operator, user, by)`, `make_staff_card_start_code(operator, user, by)` | operator id, user id, the caller's user id | no: `service_role` only (the Edge Function) | data | trusted | *(documented, `supabase/migrations/20270226100000_staff_cards.sql` grants)* |
| `mark_own_sign_in(operator)` | operator id | yes: a signed-in person | resource-name | none — writes only the caller's own mark, at an operator where they are staff, and only when the token's session still exists in Auth, belongs to them and was not opened with a card; a bus account gets none | *(documented, README "Staff cards"; `supabase/tests/84_staff_cards_test.sql`)* |
| `cancel_staff_card(operator, user)`, `list_staff_cards(operator)` | operator id, user id | yes: staff | resource-name | none — real owners and editors of the operator, not support, else `42501`; the list shows neither roles elsewhere nor whether one keeps a card from working | *(documented, README "Staff cards"; `supabase/tests/84_staff_cards_test.sql`)* |
| `staff_card_log(operator, user, before, limit)` | operator id, user id, page | yes: staff | resource-name, size | none — real owners and editors of the operator read all of its entries, a driver there only their own, everyone else (support too) `42501`; at most 200 entries at a time | *(documented, README "Staff cards"; `supabase/tests/84_staff_cards_test.sql`)* |
| `POST /functions/v1/card-sign-in` body `{ phone_secret, card_secret, pin, start_code, new_pin }` | phone secret, card secret, PIN, start code, new PIN | yes: anyone | resource-name | none — `P-CARD-SIGN-IN`: every field has a fixed form, anything else `400 invalid_request`; the phone first (`403 phone_not_registered`, nothing counted), then the card (`403 card_not_valid`), then the waiting time or lock, then the PIN or start code; that the account cannot use a card now is said only after the right one (`403 use_email`) | *(documented, README "Signing in with a staff card"; `supabase/functions/card-sign-in/handler.ts` header)* |
| `POST /functions/v1/add-driver` body `{ operator_id, display_name }` | operator id, the driver's name | yes: any access token | data, resource-name | none — `P-CARD-ONLY-DRIVER`: the operator id a UUID, the name 1–60 characters without control characters, anything else `400 invalid_request`; without a valid token of a non-anonymous account `401`; the caller an owner of the operator, checked before and again after the account is made, else `403`; at most 50 a day per operator, then `429` | *(documented, README "Drivers without an email address"; `supabase/functions/add-driver/handler.ts` header)* |
| `POST /functions/v1/delete-checklist-photos` | none | yes: anyone, no session | rate | none — no input is read; a call deletes at most 1,000 files, only those without a photo in the database, and answers only whether there is more | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| `may_add_card_only_driver(operator, by, name)`, `add_card_only_driver(operator, user, by, name)`, `lend_card_only_address(user, card, pin_version)`, `return_card_only_address(user, address)` | all | no: `service_role` only (the Edge Functions) | data | trusted | *(documented, `supabase/migrations/20270302100000_card_only_drivers.sql` grants)* |
| `register_crew_push(operator, token, language)`, `remove_crew_push()` | operator id, push token, language tag | yes: a signed-in person | data, resource-name | none — `P-CREW-PUSH-CONTAINED`: staff of the operator only, with a session that still exists, not a bus account, else `42501`; the token at most 1024 characters; the row belongs to the caller's own Auth session, and a token held by another session moves to it | *(documented, README "Notices from the office to the crew"; `supabase/migrations/20270304130000_crew_notices.sql` function register_crew_push)* |
| `crew_notice`, `crew_notice_read` (Data API) | notice text, recipient, withdrawal; notice id | yes: staff | data, resource-name, size | none — a notice only by real owners and editors, not support, at most 1,000 characters and 200 a day per operator, to staff of that operator; only `withdrawn_at` can be changed, and not undone; a read mark only for oneself and a notice one can read. Cancelling a planned timetable trip (owner, editor, support, crew) writes a notice with a set text and the route's name (up to 200 characters) to its crew, one per trip and person, outside the 200 a day | *(documented, README "Notices from the office to the crew"; `supabase/migrations/20270304130000_crew_notices.sql` policies; `supabase/migrations/20270320100000_cancelled_trip_notice.sql`)* |
| `my_planned_shifts(operator)`, `mark_plan_seen(operator, change ids)`, `set_crew_push_kinds(operator, reminder, plan changes)`, `crew_push_setting` (Data API, read only) | operator id, ids of changes, two switches | yes: a signed-in person | resource-name | none — `P-OWN-PLAN-ONLY`: always the caller's own shifts, changes and switches; staff of the operator only (`42501`), and other people's change ids do nothing | *(documented, README "Shift reminder and plan changes"; `supabase/migrations/20270307100000_shift_pushes.sql` functions my_planned_shifts, mark_plan_seen, set_crew_push_kinds)* |
| `send_late_message(id, trip_instance, minutes, reason)`, `withdraw_late_message(id)` | client-made id, trip id, minutes, reason | yes: staff | data, resource-name | none — `P-LATE-MESSAGE-TEMPLATE`: the crew of the open shift on the trip's bus, 1–180 minutes, a reason from a closed set, at most 20 per trip; taking back: the sender, the crew, owners and editors | *(documented, README "Telling riders about a delay"; `supabase/migrations/20270304140000_late_messages.sql` function send_late_message)* |
| `add_shift_note(id, shift, body, written_at)` | client-made id, shift id, text, time | yes: staff | data, resource-name, size | none — `P-SHIFT-NOTES-CREW-ONLY`: whoever is or was on the shift's crew, was not taken off by the driver, and is still staff, until 7 days after its end, 1–1,000 characters, at most 200 per shift; the time is moved into the shift's start to now | *(documented, README "Notes from the crew to the office"; `supabase/migrations/20270304150000_shift_notes.sql` function add_shift_note)* |
| `grant_support_access(operator, days)` | operator id, days | yes: staff | resource-name, data | none — `P-SUPPORT-GRANT-ONLY`: a real owner of the operator only, not an editor, a driver or support, else `42501`; 7 or 30 days, anything else `22023`; an open grant is ended first, so at most one is open and granting again starts a new period; it admits every account on the support list, not one person | *(documented, README "Support access (managed mode)"; `supabase/tests/48_support_access_test.sql`)* |
| `end_support_access(operator)` | operator id | yes: staff | resource-name | none — `P-SUPPORT-GRANT-ONLY`: a real owner of the operator only, else `42501`; ends the open grant at once and answers how many it ended (0 or 1) | *(documented, README "Support access (managed mode)"; `supabase/tests/48_support_access_test.sql`)* |
| `my_support_operators()`, `is_support_account()` | none (the caller) | yes: any account | — | none — only about the caller: the operators with an open grant and when it ends, empty for everyone who is not a support account; whether the caller is a support account | *(documented, README "Support access (managed mode)"; `supabase/tests/48_support_access_test.sql`)* |
| `support_access`, `support_change` (Data API) | filters | yes: any account | resource-name | none — grants: read by all staff of the operator, and by support while one is open; the log of support's changes: read by the operator's owners only; no app may write or delete either | *(documented, README "Support access (managed mode)": "nobody writes them directly", "Owners read it"; `supabase/tests/48_support_access_test.sql`)* |
| `create_api_key(operator, name, all_routes, routes, permissions, end)` | operator id, name, route ids, permissions, end | yes: staff | resource-name, data | none — `P-API-KEY-OWNERS-ONLY`: a real owner of the operator only, else `42501`; name 1–60 characters, known permissions, routes of the same operator (one answer for unknown and foreign ones), an end in the future, else `22023`; the plan must have `public_api`; at most 10 active keys and 30 new ones a day; an end at most 10 years away | *(documented, README "Keys of the public API"; `supabase/tests/93_api_keys_test.sql`)* |
| `update_api_key(key, updated_at, name, all_routes, routes, permissions, end)` | key id, the time last read, the whole form | yes: staff | resource-name, data | none — `P-API-KEY-OWNERS-ONLY`: a real owner of the operator only, else `42501`, with the same answer for an unknown key; checked like a new one; a form older than the last change is refused (`BP409`); keys can be given more at most 30 times a day per operator; an ended, expired or replaced key cannot be changed | *(documented, README "Keys of the public API"; `supabase/tests/93_api_keys_test.sql`)* |
| `replace_api_key(key, end_old_now, end)`, `end_api_key(key)` | key id, whether the old one ends now, the new one's end | yes: staff | resource-name, data | none — `P-API-KEY-OWNERS-ONLY`: a real owner of the operator only, else `42501`, with the same answer for an unknown key; the new key has the old one's name, permissions and routes, the old one ends at once or within 7 days | *(documented, README "Keys of the public API"; `supabase/tests/93_api_keys_test.sql`)* |
| `list_api_keys(operator)`, `api_key_log(operator, key, before, limit)`, `api_key_usage(operator, days)` | operator id, filters | yes: staff | resource-name, size | none — `P-API-KEY-OWNERS-ONLY`: a real owner of the operator only, else `42501`; never a key or its hash; at most 200 log entries and 366 days at a time | *(documented, README "Keys of the public API"; `supabase/tests/93_api_keys_test.sql`)* |
| `private.api_keys_in_use(operator)`, `private.add_api_key_requests(counts)`, `private.queue_ending_api_key_mails()`, `private.claim_api_key_mail()`, `private.finish_api_key_mail(id, state, retry)` | operator id, key ids with counts, email id and state | no: `service_role` and the Engine's role only | data | trusted | *(documented, `supabase/migrations/20270308110000_api_keys.sql` grants)* |
| `private.queue_timetable_end_mails()`, `private.claim_timetable_end_mail()`, `private.finish_timetable_end_mail(id, state, retry)` | email id and state | no: `service_role` and the Engine's role only | data | trusted | *(documented, `supabase/migrations/20270325100000_timetable_ends_mail.sql` grants)* |
| `private.api_vehicles()`, `private.api_gtfs_routes()` | none | no: `service_role` and the Engine's role only | data | trusted | *(documented, `supabase/migrations/20270310100000_api_trips.sql` header and grants)* |
| channel `buspilot_api` | `key:<operator id>`, `plan` or `vehicle:<operator id>` | no: written by triggers | data | trusted; only makes the Engine read again | *(documented, `supabase/migrations/20270308110000_api_keys.sql` and `20270310100000_api_trips.sql` headers)* |
| `operator_entitlements(operator)`, `operator_plan_usage(operator)` | operator id | yes: any account | resource-name | none — staff of the operator (drivers too, and support with open access), else `42501`, the same for an unknown operator; they read only: the plan, whether limits apply and which, today's vehicles that count and the days used this month; an override shows only as its effect, never its reason or who set it | *(documented, README "Plans and entitlements"; `supabase/migrations/20270101100000_plans_entitlements.sql` comments on operator_entitlement_override; `supabase/tests/45_plans_entitlements_test.sql`)* |
| `plan`, `operator_entitlement_override`, `operator.plan` (Data API) | filters, writes | yes: anyone for `plan` and `operator.plan`, any account for the override | resource-name | none — anyone reads the plans and their limits (public information); an operator's plan is read by whoever may see the operator, without an account where it has a public route; no app reads an override or writes any of the three, also not an owner: only the service role or SQL | *(documented, README "Plans and entitlements": "Only the service role or SQL writes plans and overrides"; `supabase/tests/45_plans_entitlements_test.sql`)* |
| Data API and RPC writes under plan limits: a vehicle added or made active again, a timetabled trip added, a trip's start set, cleared or moved | the row | yes: staff | data | none — only while the operator of the deployment enforces limits, and never for plan `demo`: a write above the limit is refused with `54000` and a hint `plan:<key>:<limit>` (also `plan:start_window:1` and `plan:started_trip:false`, which are rules for a trip's start and no entitlements); a shift is never refused and a running trip never stopped; for honest use, not against crafted requests (`D-PLAN-LIMITS-NOT-ACCESS-RULES`) | *(documented, README "Plans and entitlements"; `supabase/tests/47_plan_limit_checks_test.sql`)* |
| `set_declared_buses(operator, buses)` | operator id, number of buses | yes: staff | resource-name, data | none — a real owner of the operator only, not support, else `42501`; 0 to 10,000, else `23514` | *(documented, `supabase/migrations/20270102100000_bus_count_vehicle_pause.sql` comment on set_declared_buses; `supabase/tests/46_bus_count_vehicle_pause_test.sql`)* |
| `pause_vehicle(vehicle, from, until)` | vehicle id, first and last day | yes: staff | resource-name, data | none — a real owner of the vehicle's operator only, not support, else `42501`, the same for an unknown vehicle and another operator's; the first day today or later in the operator's time zone, the last not before it, else `23514`; no first day `22004`; no overlap with another pause of the vehicle (`23P01`); a paused vehicle can still drive | *(documented, `supabase/migrations/20270102100000_bus_count_vehicle_pause.sql` comment on pause_vehicle; `supabase/tests/46_bus_count_vehicle_pause_test.sql`)* |
| `end_vehicle_pause(pause, last day)` | pause id, last day | yes: staff | resource-name, data | none — a real owner of the operator only, not support, else `42501`, the same for an unknown pause; the last day yesterday or later, a pause that is over cannot change, and one that began before today is never deleted (`23514`); a last day before the first cancels a pause that starts today or later; no overlap with another pause of the vehicle (`23P01`); `54000` where the vehicle would count again above an enforced plan limit | *(documented, `supabase/migrations/20270102100000_bus_count_vehicle_pause.sql` comment on end_vehicle_pause; README "Plans and entitlements"; `supabase/tests/46_bus_count_vehicle_pause_test.sql`)* |
| `vehicle_month_usage(operator, month)`, `vehicle_pause`, `operator_bus_count` (Data API) | operator id, month, filters | yes: any account | resource-name | none — `P-TENANT-RLS`: usage and the bus count for owners and editors (support with open access too), usage else `42501`, and `22004` without a month; pauses for all staff of the operator; no app writes the two tables directly; usage is a preview from data staff can still change, not a bill | *(documented, `supabase/migrations/20270102100000_bus_count_vehicle_pause.sql` header and comments; `supabase/tests/46_bus_count_vehicle_pause_test.sql`)* |
| `card_sign_in(phone_secret, card_secret, pin, start_code, new_pin, keep_session)`, `record_card_session(session, card, phone, user, pin_version)`, `end_card_session(session)` | secrets, PIN, codes, ids | no: `service_role` only (the Edge Function) | data | trusted | *(documented, `supabase/migrations/20270227100000_card_sign_in.sql` grants)* |
| `POST /functions/v1/sign-up-account` body `{ email }` | an email address | yes: anyone, no session | data | none — `P-SIGNUP-NO-ACCOUNT-ORACLE`: trimmed and lower-cased, at most 254 characters, one `@` and a dot in the domain, reserved domains (`.invalid`, `.test`, `.example`, `.localhost`, `example.com`) refused with `400`; the answer does not show whether the address had an account; no email is sent | *(documented, README "Self-service sign-up"; `supabase/functions/sign-up-account/handler.ts` header)* |
| `POST /functions/v1/sign-up-account`, `POST /functions/v1/create-operator` | `captcha_token` | yes | serialized-state | none — `P-SIGNUP-GATED`: at most 2048 characters, checked with Turnstile's siteverify, which must answer success for the function's own action (`sign-up` or `create-operator`) and, with `TURNSTILE_HOSTNAMES`, one of those hosts; anything else `400 captcha_failed` | *(documented, `supabase/functions/_shared/turnstile.ts` header: "Each function also checks the widget's action")* |
| `POST /functions/v1/sign-up-account` | request rate | yes | rate | none — `P-SIGNUP-GATED`: at most `max_accounts_per_day` (100) for the whole installation and `max_accounts_per_client_per_day` (5) per client address when it is known, per rolling 24 hours, counted under a lock for every valid request; then `429 rate_limited` (`D-SIGNUP-CAPS-SHARED`) | *(documented, README "Self-service sign-up")* |
| `POST /functions/v1/sign-up-account`, `POST /functions/v1/create-operator` | the client address header that `SIGNUP_CLIENT_IP_HEADER` names | yes, unless the proxy sets it | data | name only a header the proxy in front of the functions sets or appends itself (`R-SIGNUP-CLIENT-IP-HEADER`); the last entry counts; anything that is not a plain address (with a port, say) is ignored, and an IPv6 address counts as its /64 | *(documented, `supabase/functions/_shared/turnstile.ts` comment on `clientIp`)* |
| `POST /functions/v1/create-operator` | access token | yes: any account | serialized-state | none — `P-SIGNUP-GATED`: `verify_jwt`, then Supabase Auth must return a confirmed, non-anonymous user, else `401 not_signed_in` | *(documented, supabase/config.toml `[functions.create-operator]` `verify_jwt`; `supabase/functions/create-operator/handler.ts` header)* |
| `POST /functions/v1/create-operator` | `name`, `languages`, `timezone`, `referral_code` | yes: any confirmed account | data, size | none — name at most 200 characters in the function and 1–100 without control characters in the database; `languages` `ja` and/or `en`, each once; a time zone Postgres knows (at most 64 characters); referral code 1–32 letters, digits or hyphens, stored as entered for the referral module; `400 invalid_request` names the field | *(documented, README "Self-service sign-up"; `supabase/functions/create-operator/handler.ts` comment on `parseRequest`)* |
| `signup_open()` | none | yes: anyone (anon) | — | none — answers only whether sign-up is on | *(documented, `supabase/migrations/20270203100000_self_service_signup.sql` comment on `signup_open`)* |
| `claim_signup_account(client)`, `signup_unconfirmed_account(email)`, `create_operator_for_signup(…)` | client address, email, user id, operator fields | no: `service_role` only (the two Edge Functions) | data | trusted | *(documented, `supabase/migrations/20270203100000_self_service_signup.sql` and `20270205100000_signup_hardening.sql` comments: "Service role only")* |
| `POST /functions/v1/send-auth-email` | headers `webhook-id`, `webhook-timestamp`, `webhook-signature` | yes: anyone, no session (`verify_jwt = false`) | serialized-state | none — `P-AUTH-EMAIL-SIGNED`: a `v1` HMAC-SHA256 over `id.timestamp.body` with `SEND_EMAIL_HOOK_SECRET`, checked with `crypto.subtle.verify` before the body is parsed; a timestamp of 1–12 digits within 5 minutes of the function's clock; anything else `401`, nothing sent; without the secret or SMTP `500`, nothing sent; a captured call can be replayed within the 5 minutes (`D-AUTH-EMAIL-REPLAY`) | *(documented, `supabase/functions/send-auth-email/handler.ts` header: "calls without a valid signature, or older or newer than 5 minutes, are refused"; supabase/config.toml `[functions.send-auth-email]` comment)* |
| `POST /functions/v1/send-auth-email` signed body | `user.email`, `user.user_metadata` (`invited_to_ja`, `invited_to_en`), `email_data.token`, `email_data.email_action_type` | no: only Supabase Auth holds the secret and signs them (a trusted collaborator); Auth fills them from a code request for any address and, for the invitation, from the operator name the owner chose in `invite-staff` | data | trusted once signed — only `magiclink` and `signup` (the sign-in code, which must carry a token) and `invite` are sent, any other kind `400` and nothing sent; the email goes only to `user.email`; the templates and subjects are the repository's own; values are HTML-escaped in the HTML part and inserted as they are in the plain-text part | *(documented, README "Staff sign-in email", "Auth emails with a plain-text part"; `supabase/functions/send-auth-email/render.ts` header: "Values are HTML-escaped in the HTML part")* |
| `start_shift`, `end_shift`, `change_shift_vehicle`, `vehicle_trips_today` | vehicle, phone ID, shift, takeover; for a start sent later a shift ID made on the phone and the start time | yes: staff of any operator | resource-name, data | none — staff of the vehicle's operator who may drive it; a phone ID is bound to the operator of its first shift and never moves; a shift ID another person used is refused (`23505`), the caller's own answers with the shift it made; the start time is kept between 7 days ago and now and otherwise believed (`D-OFFLINE-START-BELIEVED`); an assistant, also one who is an owner or editor, only leaves with `end_shift` and moves no end; an end time sent by the driver, or by an owner or editor who did not ride along, replaces an end the Engine set, earlier or later, but not if it is more than 16 hours after the start, and not past the next shift of the same phone or person | *(documented, engine/README.md "Shifts"; `supabase/migrations/20261130100000_shifts.sql` header: "positions of one operator's phone must never reach another's vehicle")* |
| `shifts_to_join(operator)`, `join_shift(shift, code)` | operator id, shift id, code from the driver's phone | yes: staff | resource-name | none — staff of the operator, not support or a bus screen, else `42501`; the list has the running shifts' ids, bus names and drivers' display names only; joining makes an assistant, never a driver, and never tracks (`D-SHIFT-JOIN-ANY-STAFF`); a code must be the shift's current one, else `22023`; who the driver took off the shift needs one | *(documented, README "Joining a shift as an assistant"; `supabase/tests/96_join_shift_by_bus_test.sql`)* |
| `shift_join_code(shift)`, `bus_shift_join_code(shift)`, `shift_assistants(shift)`, `remove_shift_assistant(shift, user)` | shift id, user id | yes: staff | resource-name | none — only the driver on that open shift (`bus_shift_join_code`: only the screen of its bus), else `42501`, the same for an unknown id; the code has 122 random bits and is replaced when someone is taken off; only assistants can be taken off | *(documented, README "Joining a shift as an assistant"; `supabase/migrations/20270312100000_join_shift_by_bus.sql`)* |
| `resolve_shift_overlap(id)` | a note's id | yes: staff | resource-name | none — owners and editors of the note's operator, else `42501`, the same for an unknown id; it changes no shift | *(documented, `supabase/migrations/20270224110000_start_shift_offline.sql`: "Owners and editors. Changes no shift.")* |
| `submit_checklist`, `confirm_checklist_record`, `create_alcohol_check_template`, `checklist_prefill`, `record_shift_check` | answers, readings, record id, a run ID made on the phone, shift | yes: staff | resource-name, data | none — staff of the operator; answers checked per item, a photo's answer being at most 3 UUIDs; nobody confirms their own failed blocking check by hand (except that a passing run of the short alcohol check clears the caller's own mistaken "no" of the last 24 hours, never a reading); a run ID the server already has records nothing again and is refused (`23505`) for another person, checklist or shift, but the caller's own start check without a shift is attached to a shift on that vehicle whose crew the caller is or was on, with its first answers and time, unless it is from more than 75 minutes before the shift | *(documented, `supabase/migrations/20261130100000_shifts.sql` header; `supabase/migrations/20270306130000_attach_start_check.sql` header)* |
| `save_checklist(…)` | a checklist with its questions and vehicles, the time last read | yes: staff | resource-name, data | none — `P-TENANT-RLS`: runs as the caller, owners and editors of the operator only; a question of another checklist is refused (`22023`), another version than the one read is `BP409`; all or nothing | *(documented, README "Checklists"; `supabase/tests/96_checklist_photos_test.sql`)* |
| `checklist_photos(record)` | a record id | yes: staff | resource-name | none — `P-CHECKLIST-PHOTOS`: `42501` for everybody but the operator's owners, editors and the person who did the check, the same for an unknown record | *(documented, README "Photos in checklists")* |
| `issue_vehicle_phone_id(vehicle, replace)` | vehicle id | yes: staff | resource-name | none — owners and editors of the vehicle's operator | *(documented, README "Bus phones")* |
| `vehicle_trackers(operator)` | operator id | yes: staff | resource-name | none — owners and editors of the operator | *(documented, README "Bus phones")* |
| `vehicle_booking` (Data API), `log_vehicle_booking(…)` | vehicle, time span, purpose, driver, contact, trip log | yes: staff | resource-name, data, size | none — reads: staff of the operator; writes: owners, editors and staff with `staff_role.can_book` (RLS; delete owners and editors only), vehicle and driver of the same operator, no two active bookings of a vehicle overlap (`23P01`); the trip log also by the booking's driver | *(documented, README "Vehicle bookings"; `supabase/migrations/20261231100000_vehicle_booking.sql` header)* |
| `save_live_trip(…)` | trip, vehicle, route, pattern, stops, audiences | yes: staff | resource-name, data, size | none — owners, editors, drivers of the vehicle; pattern, stops and audiences of the same operator | *(documented, README "Live trips")* |
| `start_route_recording(…)`, `route_recording_line(id)`, `accept_route_recording(id, version)`, `discard_route_recording(id)` | pattern, vehicle, day, recording id, version of the line looked at | yes: staff | resource-name | none — starting: caller's rights, as `save_live_trip`; line and decision: owners and editors of the operator; a line is used only in the version that was looked at; the drive has no route and no audience, so riders do not see it; the table is not writable through the Data API | *(documented, README "Recording a pattern's line")* |
| `timetable_draft` (insert, update), `preview_timetable_draft(id)`, `apply_timetable_draft(id, fingerprint)`, `take_back_timetable_draft(id)`, `discard_timetable_draft(id)` | a timetable as a JSON document, dates, answers, draft id, fingerprint of the preview | yes: staff | resource-name, data, size | none — drafts: owners, editors and support with an open grant (RLS); apply and take back: owners and editors only; the functions run with the database owner's rights and check the draft's operator first (`P0002` for an unknown or somebody else's draft); routes and stops named in the document count only if they are the operator's; form checked on write, at most 1 MB, 2000 trips, 20 open drafts and 100 new ones a day; applying changes weekly and planned shifts of the operator and, on the first day, moves riders' follows to the trips the draft names, with a notice (until the morning it waits in `private.follow_notice_later`, which holds device and stop and is closed to clients); the preview says nothing about followers (`P-STAFF-NO-FOLLOWS`) | *(documented, README "Timetable drafts")* |
| `save_weekly_shift(…)`, `delete_weekly_shift(id, updated_at)` | weekdays, times, person, vehicle, trips, dates, note | yes: staff | resource-name, data, size | none — owners and editors of the operator, else `42501` (deleting: the same `BP409` for an unknown id); person, vehicle and trips of the same operator (foreign keys); at most 1000 per operator and 200 trips each; the tables are read-only for the apps | *(documented, README "Weekly plan"; `supabase/migrations/20270305100000_weekly_shifts.sql` header)* |
| `save_pattern_stops(…)`, `trip_pattern.archived_at`, `valid_from`, `valid_until` | pattern, route, stop list, first and last day | yes: staff | resource-name, data, size | none — owners and editors (caller's rights, RLS) | *(documented, README "Editing a pattern's stops", "Archiving a pattern", "Patterns with dates")* |
| `publish_post_now(post)` | post ID | yes: any signed-in account | resource-name | none — `P-TENANT-RLS`: security invoker, so the update goes through the post's RLS (owners and editors of its operator); unknown and forbidden posts both `P0002`; sets only `published_at` (the database's `now()`) of a draft or scheduled post, an already published post is returned unchanged; an expiry already passed fails the table check (`23514`) | *(documented, README "Posts", "Publish now"; `supabase/migrations/20270124100000_publish_post_now.sql` header)* |
| `publish_post_now(post, updated_at)` | post ID, the time last read | yes: any signed-in account | resource-name, data | none — `P-TENANT-RLS`: as `publish_post_now(post)`, with the same `P0002` for unknown and forbidden posts, checked first; another version than the one read, or none given, is `BP409` and nothing is published (server#454, for office#209) | *(documented, README "Posts", "Publish now"; `supabase/tests/95_api_notices_test.sql`)* |
| `revoke_public_code(code)` | code | yes: staff | resource-name | none — editors of the code's operator; one "not found" for every failure | *(documented, README "Short codes", "Staff")* |
| `list_staff`, `set_staff_display_name`, `mark_operator_seen` | operator, user, name | yes: staff | resource-name, data | none — what each role sees is fixed; names 1–60 characters | *(documented, README "Staff names")* |
| `add_staff_by_email(…)` | all | no: `service_role` only (the Edge Function) | data | trusted | *(documented, README "Staff": "which only the service role may run")* |
| `custom_access_token_hook(event)` | the sign-in method and user | no: Supabase Auth only (`supabase_auth_admin`) | serialized-state | trusted | *(documented, README "Sign-in for app review")* |
| `pg_notify` channels `buspilot_live`, `buspilot_shift`, `buspilot_trip_ended` | `buspilot_live`: table name, or `trip_instance:<id>` (the live API reloads only that instance, server#241; a malformed ID all trips, an unknown table everything); `catalog_version` (the counters table, raised by trigger on catalog writes of Office operators, server#253: the live API reloads its versions part); `buspilot_trip_ended`: trip instance ID (the engine reloads) | no: written by triggers and `end_trip_early` | data | trusted | *(documented, README "The engine"; engine/README.md "Ending a trip early", "Who sees what")* |
| FCM answers | status, error codes | no: trusted collaborator | collaborator-implementation | trusted for shape | *(documented, engine/README.md "Sending" table)* |
| Valhalla's answers (server#124) | route line, times, toll and ferry marks | no: the operator's own service, a trusted collaborator | collaborator-implementation | trusted for truth; still at most 512 KiB and 3 seconds, and a route that makes no sense counts as none | *(documented, engine/README.md "Drive times by road")* |
| JWKS document | keys | no: trusted collaborator (Supabase Auth) | collaborator-implementation | trusted | *(documented, engine/README.md "Members": "verifies it with the project's signing keys")* |
| Engine `.env`, FCM key, tunnel credentials | all settings | no: the operator | data | trusted | *(documented, deploy/README.md "Settings")* |
| `timetables/manifest.json`, the timetable file and area files (read by the Engine) | keys, sizes, hashes, SQLite and JSON content | no: whoever can write the private bucket, trusted like the operator (`D-BUCKET-WRITER-DECIDES`) | serialized-state | trusted; checked against the manifest and opened read-only all the same (`P-TIMETABLE-FILE-CHECKED`) | *(maintainer, 2026-12)* |
| publishers' live data files (GTFS-Realtime, read by the Engine with `PUBLISHER_REALTIME`) | address, size, speed, protobuf content: trip and stop ids, delays, positions, notices with text and links | yes: the feed's publisher, and whoever can change its entry at the repository | size, rate, data, resource-name | none — `P-PUBLISHER-LIVE-GUARDED`; that a delay, a position or a notice is true is not checked (`D-FEED-CONTENT-AS-PUBLISHED`) | *(documented, engine/README.md "Live data of publishers")* |
| gtfs-data.jp API answers | organization and feed ids, file uids, names, licence, addresses | yes: feed publishers fill them in, the repository serves them | data, resource-name | none — `P-FEED-CONTAINED`; ids and uids must match an allowlist before they name a row or a bucket key; a listing that shrinks by half marks nothing as gone | *(documented, gtfs/README.md "What it does")* |
| ODPT catalogue page and file redirects | dates, storage address | yes: the platform and its publishers | data, resource-name | none — `P-FEED-CONTAINED`; a redirect only to the expected storage hosts, over https (`gtfs/src/odpt.ts:67`); gtfs-data.jp's likewise, or to the API itself (`gtfs/src/gtfsdatajp.ts:236`) | *(documented, gtfs/README.md "What it does", "Second source: ODPT")* |
| feed zip | size, entry count, names, sizes, compression ratio | yes: the feed's publisher | size, serialized-state | none — `P-FEED-GUARDED` | *(documented, gtfs/README.md "What it does", step 4)* |
| feed CSV files | ids, names, times, coordinates, `agency_id`, fares, boarding rules, stop headsigns | yes: the feed's publisher | data | none — `P-FEED-CONTAINED`; a faulty record is repaired or dropped, a file that is wrong as a whole is not imported; the feed gets no flat fare unless every ride costs the same whole number of yen, at most 1,000,000 (`gtfs/src/fares.ts:11`), and the fare files can be read; a boarding rule that is not a GTFS value counts as regular boarding (`gtfs/src/stop-times.ts:27`); that the content is true is not checked (`D-FEED-CONTENT-AS-PUBLISHED`) | *(documented, gtfs/README.md "Import"; `gtfs/src/fares.ts` header; `gtfs/src/stop-times.ts` comments)* |
| validators' reports | JSON on stdout or in a file | yes: through the feed they read | data, size | none — `P-FEED-GUARDED`; output that is not valid JSON is a tool failure, and findings alone never block an import | *(documented, gtfs/README.md "What it does", step 6)* |
| `gtfs/sources.json` | prefectures, exclusions, feed keys, ODPT feeds | no: changed only by merging | data | trusted | *(documented, gtfs/README.md "What it does", "Second source: ODPT")* |
| `deploy/gtfs.env`, or the secrets of the environment `gtfs-import` | all settings | no: the operator | data | trusted | *(documented, gtfs/README.md "Running")* |
| `gtfs_publication` (Data API) | switch, licence, corporate number, website, phone, contact email | yes: owners write it for their own operator; staff read it | data | none — `P-TENANT-RLS`; formats checked by the table, the feed code set by the database; that the number and address belong to the operator is not checked (`D-FEED-IDENTITY-NOT-CHECKED`) | *(documented, `supabase/migrations/20270216100000_gtfs_publication.sql` comment: "Staff read it; owners insert or update it")* |
| `gtfs_export_preview(operator)` | operator ID | yes: any signed-in account | resource-name | none — `P-TENANT-RLS`; nothing for anyone who is not staff of the operator | *(documented, `supabase/migrations/20270217100000_gtfs_export_preview.sql` header: "Staff only")* |
| an operator's timetable, as published | route, stop and headsign texts, ids, times, fares | yes: the operator's staff | data | none — `P-FEED-PUBLIC-ROUTES-ONLY`; control characters removed, CSV quoted; formulas are not defused (`R-ESCAPE-FEED-TEXT`) | *(documented, gtfs/README.md "Export (publishing GTFS-JP)")* |
| channel `buspilot_gtfs` | operator ID | no: written by triggers | data | trusted; it only says what to build again | *(documented, `supabase/migrations/20270218100000_gtfs_feed.sql` header)* |
| `.github/scripts/host-tools.mjs` | the cosign release's name, the engine's `/healthz` `process`, GHCR's answer about the `main` image | no: GitHub, the project's own engine and GHCR; a wrong answer gives a wrong or missing issue | data | trusted; versions and commits must match a fixed pattern | *(documented, `.github/scripts/host-tools.mjs` header)* |
| `deploy/install-cosign.sh` | the cosign binary it downloads | no: checked against the SHA-256 in `deploy/cosign.env` before it is installed | serialized-state | trusted | *(documented, deploy/README.md "Signed images")* |
| `.github/workflows/engine-image.yml` | the trigger: a push to `main` that changes `engine/`, or a manual run (publishes only from `main`) | no: whoever can push to `main` or run workflows, already trusted | data | trusted | *(documented, deploy/README.md "Automatic updates", "The image")* |
| `.github/workflows/engine-image.yml` | the Supabase check run on the head of `main` | no: the Supabase GitHub app, a trusted collaborator | collaborator-implementation | trusted | *(documented, deploy/README.md "Migrations first")* |
| `.github/workflows/gtfs-daily.yml` | the trigger: the daily schedule or a manual run; runs only on `main` with `GTFS_DAILY_RUN` on | no: whoever can push to `main` or run workflows, already trusted | data | trusted | *(documented, gtfs/README.md "Running on GitHub Actions")* |
| `checks/index.js` | GitHub's answer about the gtfs daily runs (run list, job conclusions) | no: GitHub, a trusted platform; a wrong answer gives a wrong or missing email only (`D-MISSED-RUN-NOTICE`) | data | trusted | *(documented, checks/README.md)* |
| `checks/index.js` | the engine's `/healthz` answer (status code, `status`, `database`, `cacheLoaded`, and `process`: start time, count of unclean ends, memory state, server#342) | no: the project's own engine through Cloudflare and the tunnel; a wrong answer gives a wrong or missing email only (`D-ENGINE-DOWN-NOTICE`); the email quotes at most 20 characters of `status`, never the counters; `process` fields that don't match their format are ignored | data | trusted | *(documented, checks/README.md "Engine")* |
| `deploy/engine-update.sh` | the image behind `ghcr.io/buspilot-org/buspilot-engine:main` (or a pinned tag) | no: pulled only with a signature by the image workflow on `main` (`P-IMAGE-SIGNED`); what that workflow builds is trusted (`D-IMAGE-NOT-VERIFIED`) | serialized-state | trusted | *(documented, deploy/README.md "Automatic updates")* |

### Size, shape and rate

- Positions: IDs under 16 characters treated as unknown; fixes older than
  48 hours dropped; 5 requests/s per device (burst 300), 50/s per IP (burst
  1000) *(documented, engine/README.md "Positions (OsmAnd)"; "Running")*.
  In the code, not in the docs: body ≤ 8 KiB (`engine/src/http/positions.ts:81`),
  device ID 1–128 characters (`engine/src/osmand.ts:40`), fixes more than 5
  minutes ahead dropped (`engine/src/config.ts:205`).
- Live API: streams 10 per user, 200 per IP, 2000 in all (a backstop: about ten addresses or IPv6 /64s can fill every slot, so the total and the logged refusals are what bound a flood); a client that does
  not read for 30 s is dropped; no Engine limit on polling *(documented,
  engine/README.md "Polling, caching and streams")*.
- Staff endpoints: 2 requests/s per user, burst 30 *(documented,
  engine/README.md "System check", "Endpoints")*.
- Phone health: body ≤ 64 KiB, 100 events per request, 1 request every 5 s per
  user, burst 20 *(documented, engine/README.md "Phone health")*.
- Scans: body ≤ 1 KiB; 60 at once and one every 2 s per sheet; 10 at once
  and one every 10 s per IP *(documented, engine/README.md "Printed
  sheets")*.
- Access tokens: at most 8 KiB, ES256/RS256/EdDSA only *(documented,
  engine/README.md "Members": "not the legacy HS256 secret")*.
- Database: invite failures 10 per hour per account; public routes joined 50
  per device and 30 per hour; staff invitations 10 per operator and 15 per
  project per hour; display names 1–60; branding files ≤ 2 MiB; Data API
  responses ≤ 1000 rows *(documented, README "Riders", "Joining without a
  code", "Staff", "Staff names", "Branding"; supabase/config.toml
  `max_rows`)*. In the code only: `service_days` ≤ 400 days
  (`supabase/migrations/20270315100000_run_on_holidays.sql:151`),
  print-sheet labels ≤ 200
  (`supabase/migrations/20261209100000_public_links.sql:639`).
- Database input sizes (server#98): names 200 characters (500 for names
  that GTFS imports write), at most 10 languages per name, post bodies
  10,000, notes and help 2000, `device.push_token` 1024, checklist text
  answers 1000; at most 100 follows per device, 50 routes per follow, 500
  stops per pattern, 200 planned stops and 50 audiences per live trip, 100
  items per checklist, 50 choices per item; `trigger_value` at most 120
  minutes or 50 stops (`P-INPUT-SIZE`) *(documented,
  `supabase/migrations/20261223100000_input_limits.sql` header)*.
- Bus screens: one open code and one screen per bus; a code is 12 letters
  and digits, valid 30 minutes; the sign-in function answers a `POST` in no
  less than 1 s *(documented, README "Bus screens"; `supabase/functions/bus-screen-sign-in/handler.ts`
  header)*.
- Shared phones: a code is 12 letters and digits, valid 30 minutes; at most
  50 open codes and 1000 phones per operator, open codes included; the
  function answers a `POST` in no less than 1 s *(documented, README "Shared
  phones"; `supabase/functions/register-shared-phone/handler.ts` header)*.
- Staff cards: one card per person and operator; at most 10 cards and start
  codes a day for one person at one operator, counted in the log; a start code
  is 6 digits, valid 7 days; the log answers at most 200 entries at a time
  *(documented, README "Staff cards"; `supabase/migrations/20270226100000_staff_cards.sql` comment "At most 10
  cards and start codes a day for one person")*.
- Keys of the public API: 10 active per operator, 30 new ones a day, 30 times a
  day given more; an end at most 10 years away; a name of 1–60 characters *(documented, README "Keys of the public API")*.
- Requests to the public API: 60 a minute and 60 at once per key; 20 a minute
  and 20 at once per client address (IPv6: per /64) without a key that works;
  50 a second and 200 at once for all keys together; a body up to 256 KB,
  read only for a key that may write
  *(documented, engine/README.md "Public API", "Limits")*.
- Notices through the public API, for all keys of an operator together: 30 new
  ones an hour and 100 in 24 hours, 10 with a push an hour, drafts included;
  as many changes again; withdrawing has no limit of its own; an end at most a
  year away; the list has at most 200 and about 1 MB of text, besides late
  messages of the crew
  *(documented, README "Keys of the public API", "Notices")*.
- Signing in with a staff card: a PIN has 4 digits, without the easy ones; 5
  wrong PINs in a row make the card wait 15 minutes, 10 in a row or 20 in 30
  days since the PIN was first set lock it until the office gives a start code; a start code takes 5
  wrong tries; a card session lasts 16 hours at most, its access tokens 15
  minutes *(documented, README "Signing in with a staff card")*.
- Drivers without an email address: a name of 1–60 characters; at most 50 a
  day per operator; one card sign-in per person at a time, and a broken-off
  one blocks the next for at most a minute *(documented, README "Drivers without an email address")*.
- Sign-up: `sign-up-account` answers every request in a whole number of
  2-second steps; email at most 254 characters, Turnstile token at most
  2048; 100 accounts per installation and 5 per client address (when known)
  per rolling 24 hours; `create-operator` 20 operators per installation per
  rolling 24 hours and one per person *(documented, README "Self-service
  sign-up"; `supabase/functions/sign-up-account/handler.ts` header)*.
- Auth emails (`send-auth-email`): one email per signed call, signature
  window 5 minutes, a 3.5-second deadline for
  the whole send; no limit of its own: how often Auth calls it is up to
  Auth's own rate limits (§1.9) *(documented, README "Staff sign-in
  email", "Auth emails with a plain-text part": "Auth waits about 5 seconds,
  so SMTP timeouts are short")*.
- Feeds (gtfs service): at most 50 MB zipped, 500 MB unzipped, 200 entries,
  a compression ratio of 200 for larger entries (`gtfs/src/zip.ts:24`);
  reading a new file in a worker with a 640 MB heap; validators 300 s and
  1536 MB each; names, codes and ids cut or dropped at the database's
  limits; one request to a repository at a time, 2 s apart *(documented,
  gtfs/README.md "What it does", "Second source: ODPT", "Import",
  "Running")*. Not limited: the number of feeds, the feed copies kept, the size of the
  repositories' listings and of MobilityData's report files, and
  what the Engine downloads from the bucket before it compares the size
  (`D-BUCKET-WRITER-DECIDES`).
- Rows the apps create per operator (routes, stops, audiences, checklists and
  other catalogue data in total; posts, invite codes, live trips, route
  recordings and planned shifts per day) are capped too, counted under a
  lock (`P-INPUT-SIZE`, server#135). Not bounded: rows the service role,
  the engine and GTFS imports write, the total of data that piles up over
  months, and columns only the service role writes (`D-INPUT-SIZE`).

### Contract-dimension matrix

One row per required dimension for every in-scope family, plus two
project-specific dimensions: `x-tenant-isolation` (one operator's data
reaching another operator's staff or members) and `x-location-privacy`
(where a bus is, and which stop a rider follows). A `disclaimed` row routes
to a §1.12 ID; a `claimed` row to a §1.11 ID.

| Component | Dimension | Status | Conditions / boundary | Routes to | Provenance |
| --- | --- | --- | --- | --- | --- |
| database | numeric domain | claimed | constraints on times (`< 48 h`), offsets, weekdays 1–127, `trigger_value > 0`, alcohol hours 1–48, retention 30–1830 days; anything else is refused | §1.11 `P-TENANT-RLS` (constraints are part of the write check) | *(documented, `supabase/migrations/20261123111627_schema.sql` check constraints; README "Follows")* |
| database | failure atomicity | claimed | every RPC is one transaction; `save_pattern_stops` rolls back as a whole; timetable effects on follows are checked at commit | §1.11 `P-TENANT-RLS` | *(documented, README "Editing a pattern's stops": "Any error rolls the whole save back")* |
| database | recursive/cyclic topology | N/A — relational rows with foreign keys; jsonb inputs are read flat by the RPCs | — | — | *(maintainer, 2026-12)* |
| database | callback execution | N/A — no client-supplied code; triggers and policies are the project's own | — | — | *(maintainer, 2026-12)* |
| database | serialization/reconstruction | claimed | jsonb inputs are shape-checked (`branding` keys whitelisted, i18n objects, `shift_check` result ≤ 2048 bytes against a schema) | §1.11 `P-TENANT-RLS` | *(documented, README "Branding"; `supabase/migrations/20261205100000_system_check.sql` header)* |
| database | reference lifecycle | claimed | a deleted route, stop or trip ends the follows on it with a `follow_notice`; short codes leave a tombstone and are never reused | §1.11 `P-PUBLIC-ONLY-BY-VISIBILITY` | *(documented, README "Follows", "When a follow can no longer apply"; "Short codes")* |
| database | concurrency/reentrancy | claimed | optimistic lock on pattern saves (`40001`); the running-trip check is best effort | §1.11 `P-TENANT-RLS` | *(documented, README "Editing a pattern's stops": "The check is best effort")* |
| database | resource complexity | claimed | text and jsonb sizes, follows per device, routes per follow and the lists RPCs save are capped, and so are the rows the apps create per operator (in total or per day); what the service role writes is not (`D-INPUT-SIZE`) | §1.11 `P-INPUT-SIZE` | *(documented, `supabase/migrations/20261223100000_input_limits.sql` header)* |
| database | x-tenant-isolation | claimed | RLS on every `public` table (`catalog_version` and `catalog_change` have no policy and no client privileges: only triggers write them; the Engine reads the counters, clients the change log only through `catalog_changes()`, server#253); composite foreign keys; RPCs check the operator | §1.11 `P-TENANT-RLS`, `P-ANON-READ-ONLY` | *(documented, README "RLS"; `supabase/migrations/20261123111629_row_level_security.sql` header)* |
| database | x-location-privacy | claimed | staff never read follows; stop locations only at map level or for two followed stops; coordinates only on and after a trip | §1.11 `P-STAFF-NO-FOLLOWS`, `P-POSITION-ONLY-ACTIVE-TRIP`, `P-NO-COORDS-OUTSIDE-WINDOW` | *(documented, README "Access (RLS)", "Route visibility")* |
| edge-invite-staff | numeric domain | claimed | email ≤ 254 (`supabase/functions/invite-staff/handler.ts:117`), not at `.invalid`, display name ≤ 60, role from a closed set | §1.11 `P-INVITE-STAFF-OWNER-ONLY` | *(documented, README "Staff": `{ operator_id, email, role, display_name? }`)* |
| edge-invite-staff | failure atomicity | claimed | the role is added only after the invitation succeeds; the answer is the same for new and existing accounts | §1.11 `P-INVITE-STAFF-OWNER-ONLY` | *(documented, README "Staff")* |
| edge-invite-staff | recursive/cyclic topology | N/A — flat JSON body | — | — | *(maintainer, 2026-12)* |
| edge-invite-staff | callback execution | N/A — no client-supplied code | — | — | *(maintainer, 2026-12)* |
| edge-invite-staff | serialization/reconstruction | claimed | the body is parsed as JSON and checked field by field | §1.11 `P-INVITE-STAFF-OWNER-ONLY` | *(documented, README "Staff": `{ operator_id, email, role, display_name? }`)* |
| edge-invite-staff | reference lifecycle | N/A — stateless per request | — | — | *(maintainer, 2026-12)* |
| edge-invite-staff | concurrency/reentrancy | claimed | quotas are counted in the database | §1.11 `P-INVITE-STAFF-OWNER-ONLY` | *(documented, README "Staff": "At most 10 people added per operator and 15 in the whole project per hour")* |
| edge-invite-staff | resource complexity | claimed | quotas of 10 per operator and 15 per project per hour (the project quota is shared by every operator, `D-SHARED-CAPACITY`); answer times rounded to 3 s | §1.11 `P-INVITE-STAFF-OWNER-ONLY` | *(documented, README "Staff")* |
| edge-bus-screen-sign-in | numeric domain | claimed | the code is a string of at most 40 characters that is 12 letters and digits once spaces and dashes are taken out (`supabase/functions/bus-screen-sign-in/handler.ts:91`); anything else is `400 invalid_request` | §1.11 `P-BUS-SCREEN-CODE` | *(documented, `supabase/functions/bus-screen-sign-in/handler.ts` header)* |
| edge-bus-screen-sign-in | failure atomicity | claimed | the code is taken before the account is made, so a later failure uses it up (`500 failed`: Office issues a new one); an account that could not be attached is deleted again; when only the session step fails, the new account is already attached, so the bus's previous screen is already signed out | §1.11 `P-BUS-SCREEN-CODE` | *(documented, `supabase/functions/bus-screen-sign-in/handler.ts` header: "the code is used up: Office issues a new one")* |
| edge-bus-screen-sign-in | recursive/cyclic topology | N/A — flat JSON body | — | — | *(documented, `supabase/functions/bus-screen-sign-in/handler.ts` header: "POST { code }")* |
| edge-bus-screen-sign-in | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/bus-screen-sign-in/handler.ts` header)* |
| edge-bus-screen-sign-in | serialization/reconstruction | claimed | the body is parsed as JSON and only `code` is read | §1.11 `P-BUS-SCREEN-CODE` | *(documented, `supabase/functions/bus-screen-sign-in/handler.ts` header)* |
| edge-bus-screen-sign-in | reference lifecycle | claimed | the bus's previous screen account is deleted when a new one is attached, with its sessions | §1.11 `P-BUS-SCREEN-CODE` | *(documented, README "Bus screens")* |
| edge-bus-screen-sign-in | concurrency/reentrancy | claimed | the code is deleted when claimed, so two requests with one code cannot both get it; the vehicle row is locked while the screen is attached | §1.11 `P-BUS-SCREEN-CODE` | *(documented, `supabase/migrations/20270126100000_bus_screen.sql` comment on `claim_bus_screen_code`: "Takes a code (once)")* |
| edge-bus-screen-sign-in | resource complexity | claimed | every `POST` answer takes at least 1 s; no per-IP limit; an account is made only for a valid code | §1.11 `P-BUS-SCREEN-CODE`, §1.12 `D-SHARED-CAPACITY` | *(documented, `supabase/functions/bus-screen-sign-in/handler.ts` header: "Answers take at least MIN_ANSWER_MS")* |
| edge-register-shared-phone | numeric domain | claimed | the code is a string of at most 40 characters that is 12 letters and digits once spaces and dashes are taken out (`supabase/functions/register-shared-phone/handler.ts:69`); anything else is `400 invalid_request` | §1.11 `P-SHARED-PHONE-REGISTERED` | *(documented, `supabase/functions/register-shared-phone/handler.ts` comment on `parseCode`)* |
| edge-register-shared-phone | failure atomicity | claimed | taking the code and storing the phone and its secret's hash are one transaction; when only the answer gets lost, the phone is registered and nobody knows its secret: staff remove it and issue a new code | §1.11 `P-SHARED-PHONE-REGISTERED` | *(documented, `supabase/functions/register-shared-phone/handler.ts` header: "If an answer gets lost, the code may be used up")* |
| edge-register-shared-phone | recursive/cyclic topology | N/A — flat JSON body | — | — | *(documented, `supabase/functions/register-shared-phone/handler.ts` header: "POST { code }")* |
| edge-register-shared-phone | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/register-shared-phone/handler.ts` header)* |
| edge-register-shared-phone | serialization/reconstruction | claimed | the body is parsed as JSON and only `code` is read | §1.11 `P-SHARED-PHONE-REGISTERED` | *(documented, `supabase/functions/register-shared-phone/handler.ts` header)* |
| edge-register-shared-phone | reference lifecycle | claimed | the secret's hash goes with the phone, and phones, hashes and open codes go with the operator | §1.11 `P-SHARED-PHONE-REGISTERED` | *(documented, `supabase/tests/81_shared_phones_test.sql`: "nothing is left when the operator is deleted")* |
| edge-register-shared-phone | concurrency/reentrancy | claimed | the code is deleted when it is used, so two requests with one code cannot both register a phone; codes are issued under a lock per operator, so the limits hold | §1.11 `P-SHARED-PHONE-REGISTERED` | *(documented, `supabase/migrations/20270225100000_shared_phones.sql` comment on `register_shared_phone`: "Takes a code (once)")* |
| edge-register-shared-phone | resource complexity | claimed | every `POST` answer takes at least 1 s; no per-IP limit; a phone is written only for a valid code | §1.11 `P-SHARED-PHONE-REGISTERED`; more calls than that are the denial of service that §1.12 leaves to others | *(documented, `supabase/functions/register-shared-phone/handler.ts` header: "Answers take at least MIN_ANSWER_MS")* |
| edge-staff-card | numeric domain | claimed | the action comes from a closed set and both ids are UUIDs; anything else is `400 invalid_request` | §1.11 `P-STAFF-CARD-ISSUE` | *(documented, `supabase/functions/staff-card/handler.ts` header)* |
| edge-staff-card | failure atomicity | claimed | stopping the old card, ending its sessions, storing the new one and the log entry are one transaction; when only the answer gets lost, the old card no longer works and nobody knows the new secret: make another card; the notice is sent after the answer, and when it fails the card stays valid and only the log shows it | §1.11 `P-STAFF-CARD-ISSUE` | *(documented, `supabase/functions/staff-card/handler.ts` header: "a failed send is logged without the address, the card stays valid")* |
| edge-staff-card | recursive/cyclic topology | N/A — flat JSON body | — | — | *(documented, `supabase/functions/staff-card/handler.ts` header)* |
| edge-staff-card | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/staff-card/handler.ts` header)* |
| edge-staff-card | serialization/reconstruction | claimed | the body is parsed as JSON and checked field by field | §1.11 `P-STAFF-CARD-ISSUE` | *(documented, `supabase/functions/staff-card/handler.ts` header)* |
| edge-staff-card | reference lifecycle | claimed | a card goes with the role, and so with the operator and a deleted account; there are no foreign keys, a trigger on `staff_role` does it; when an account is only marked as deleted, the card stays but may open no session | §1.11 `P-STAFF-CARD-ISSUE` | *(documented, `supabase/tests/84_staff_cards_test.sql`: "nothing is left of them")* |
| edge-staff-card | concurrency/reentrancy | claimed | made under a lock per person, with the caller's and the person's roles checked after it, so there is one card per person and operator and the daily limit holds; at the same moment as the deletion of the operator or the account, Postgres may cancel one of the two | §1.11 `P-STAFF-CARD-ISSUE` | *(documented, `supabase/migrations/20270226100000_staff_cards.sql` header: "nothing is left half done")* |
| edge-staff-card | resource complexity | claimed | at most 10 cards and start codes, and so 10 notices, a day per person and operator | §1.11 `P-STAFF-CARD-ISSUE` | *(documented, `supabase/functions/staff-card/handler.ts` header: "10 cards and start codes a day per person")* |
| edge-card-sign-in | numeric domain | claimed | secrets, PINs and start codes are strings of fixed length and alphabet; anything else is `400 invalid_request` | §1.11 `P-CARD-SIGN-IN` | *(documented, `supabase/functions/card-sign-in/handler.ts` function `parseRequest`)* |
| edge-card-sign-in | failure atomicity | claimed | checking and counting are one transaction, and wrong tries are returned, not raised, so nothing undoes the count; setting the PIN and using up the start code are one transaction; when a later step fails, the session is ended and no token is returned, but a PIN that was set stays; if the function dies in between, Auth keeps a session whose tokens nobody has, or the log says signed_in without anybody signed in; a PIN change whose access token Auth gives no clear answer about is refused as `503 busy` before anything is changed or counted, and without a token, or with one that Auth refuses, it ends all of the card's sessions (the token only names the session to keep, it allows nothing) | §1.11 `P-CARD-SIGN-IN` | *(documented, `supabase/migrations/20270227100000_card_sign_in.sql` header: "Wrong tries are returned, never raised"; `supabase/functions/card-sign-in/handler.ts` header: "the token only names the")* |
| edge-card-sign-in | recursive/cyclic topology | N/A — flat JSON body | — | — | *(documented, `supabase/functions/card-sign-in/handler.ts` header)* |
| edge-card-sign-in | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/card-sign-in/handler.ts` header)* |
| edge-card-sign-in | serialization/reconstruction | claimed | the body is parsed as JSON and checked field by field | §1.11 `P-CARD-SIGN-IN` | *(documented, `supabase/functions/card-sign-in/handler.ts` header)* |
| edge-card-sign-in | reference lifecycle | claimed | a session is recorded only while card, phone, PIN and role are those that were checked; removing one of them later ends it | §1.11 `P-CARD-SIGN-IN` | *(documented, `supabase/tests/85_card_sign_in_test.sql`: "card cancelled meanwhile")* |
| edge-card-sign-in | concurrency/reentrancy | claimed | tries for one card run one after another under the person's lock, so many at once get no extra guess; a card cancelled during a sign-in opens no session that lives on | §1.11 `P-CARD-SIGN-IN` | *(documented, `supabase/migrations/20270227100000_card_sign_in.sql` header: "all under the person's lock")* |
| edge-card-sign-in | resource complexity | claimed | at most two bcrypt runs for each try, none without a registered phone and a valid card; no limit per address of its own | §1.11 `P-CARD-SIGN-IN` | *(documented, `supabase/functions/card-sign-in/handler.ts` header)* |
| edge-add-driver | numeric domain | claimed | the operator id is a UUID, the name 1–60 characters without control characters; anything else is `400 invalid_request` | §1.11 `P-CARD-ONLY-DRIVER` | *(documented, `supabase/functions/add-driver/handler.ts` function `parseAddRequest`)* |
| edge-add-driver | failure atomicity | claimed | role, name and the removal of the address are one transaction; when it fails, the new account is deleted again; if the function dies in between, the account has no role and can get no token, and the hourly job deletes it after an hour | §1.11 `P-CARD-ONLY-DRIVER` | *(documented, `supabase/functions/add-driver/handler.ts` header: "nobody was added")* |
| edge-add-driver | recursive/cyclic topology | N/A — flat JSON body | — | — | *(documented, `supabase/functions/add-driver/handler.ts` header)* |
| edge-add-driver | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/add-driver/handler.ts` header)* |
| edge-add-driver | serialization/reconstruction | claimed | the body is parsed as JSON and checked field by field | §1.11 `P-CARD-ONLY-DRIVER` | *(documented, `supabase/functions/add-driver/handler.ts` function `parseAddRequest`)* |
| edge-add-driver | reference lifecycle | claimed | the role, the card and its sessions go when the person leaves; the account goes when no shift, checklist record or entry of the staff card log refers to it | §1.11 `P-CARD-ONLY-DRIVER` | *(documented, `supabase/tests/88_card_only_drivers_test.sql`)* |
| edge-add-driver | concurrency/reentrancy | claimed | the caller's role and the daily limit are checked again under the operator's lock when the driver is added | §1.11 `P-CARD-ONLY-DRIVER` | *(documented, `supabase/migrations/20270302100000_card_only_drivers.sql` function `add_card_only_driver`)* |
| edge-add-driver | resource complexity | claimed | at most 50 a day per operator, removed ones counted; nothing is sent | §1.11 `P-CARD-ONLY-DRIVER` | *(documented, `supabase/functions/add-driver/handler.ts` header: "50 a day per operator")* |
| edge-delete-checklist-photos | numeric domain | N/A — no input is read | — | — | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| edge-delete-checklist-photos | failure atomicity | claimed | files are deleted in batches; when one fails, the rest stays listed and goes with the next call | §1.11 `P-CHECKLIST-PHOTOS` | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| edge-delete-checklist-photos | recursive/cyclic topology | N/A — no input is read | — | — | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| edge-delete-checklist-photos | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| edge-delete-checklist-photos | serialization/reconstruction | N/A — no input is read | — | — | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| edge-delete-checklist-photos | reference lifecycle | claimed | a file is deleted only when no photo in the database refers to it; an ID that a photo or a file still has is not given to another check, and an upload needs its row, so a file never comes back | §1.11 `P-CHECKLIST-PHOTOS` | *(documented, `supabase/tests/96_checklist_photos_test.sql`)* |
| edge-delete-checklist-photos | concurrency/reentrancy | claimed | several calls at once delete the same files; deleting one that is gone is no error | §1.11 `P-CHECKLIST-PHOTOS` | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| edge-delete-checklist-photos | resource complexity | claimed | at most 10 batches of 100 files for each call; no limit on calls, and a call with nothing due is one query | §1.11 `P-CHECKLIST-PHOTOS`; more calls than that are the denial of service that §1.12 leaves to others | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| edge-sign-up-account | numeric domain | claimed | the email is trimmed and lower-cased, at most 254 characters, `x@y.z` in shape, not at a reserved domain (`supabase/functions/sign-up-account/handler.ts:80`); the Turnstile token at most 2048 characters (`supabase/functions/_shared/turnstile.ts:46`); anything else `400` | §1.11 `P-SIGNUP-GATED` | *(documented, `supabase/functions/sign-up-account/handler.ts` header: "Reserved domains (.invalid, .test, .example, .localhost, example.com/net/org) are refused")* |
| edge-sign-up-account | failure atomicity | claimed | the request is counted against the caps before the account is made, so a later failure still counts; an address that has an account gets the same `200`, and only an unconfirmed, unused account is confirmed; any other failure `500 failed` | §1.11 `P-SIGNUP-NO-ACCOUNT-ORACLE` | *(documented, `supabase/migrations/20270203100000_self_service_signup.sql` comment on `claim_signup_account`: "Called for every valid request, whether the address has an account or not")* |
| edge-sign-up-account | recursive/cyclic topology | N/A — flat JSON body | — | — | *(documented, `supabase/functions/sign-up-account/handler.ts` header: "POST { email, captcha_token }")* |
| edge-sign-up-account | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/sign-up-account/handler.ts` header)* |
| edge-sign-up-account | serialization/reconstruction | claimed | the body is parsed as JSON and only `email` and `captcha_token` are read; a body that is not a JSON object `400 invalid_request` | §1.11 `P-SIGNUP-GATED` | *(documented, `supabase/functions/sign-up-account/handler.ts` header, "Responses")* |
| edge-sign-up-account | reference lifecycle | claimed | the request log keeps the time and an HMAC of the client address, never the address or the email, and an hourly job deletes rows older than a day | §1.11 `P-RETENTION` | *(documented, README "Self-service sign-up": "an hourly job deletes it after a day")* |
| edge-sign-up-account | concurrency/reentrancy | claimed | the caps are counted in the database for every valid request; in the code, under a transaction-level lock (`supabase/migrations/20270205100000_signup_hardening.sql:131`), so parallel requests cannot pass a cap | §1.11 `P-SIGNUP-GATED` | *(documented, `supabase/migrations/20270205100000_signup_hardening.sql` comment on `claim_signup_account`: "else counts one request")* |
| edge-sign-up-account | resource complexity | claimed | one Turnstile check per request; 100 accounts per installation and 5 per client address (when known) per rolling 24 hours; every answer a whole number of 2-second steps; no email sent | §1.11 `P-SIGNUP-GATED`, §1.12 `D-SIGNUP-CAPS-SHARED` | *(documented, README "Self-service sign-up")* |
| edge-create-operator | numeric domain | claimed | name at most 200 characters in the function (`supabase/functions/create-operator/handler.ts:81`) and 1–100 without control characters in the database (`supabase/migrations/20270205100000_signup_hardening.sql:200`); `ja` and/or `en`, each once; a known time zone; referral code 1–32 letters, digits or hyphens | §1.11 `P-SIGNUP-GATED` | *(documented, `supabase/functions/create-operator/handler.ts` comment on `parseRequest`: "the database checks the rest")* |
| edge-create-operator | failure atomicity | claimed | the operator, the caller's owner role and the sign-up row are written by one function call, in one transaction; a refusal writes nothing | §1.11 `P-SIGNUP-GATED` | *(documented, README "Self-service sign-up": "calls `create_operator_for_signup()`")* |
| edge-create-operator | recursive/cyclic topology | N/A — flat JSON body | — | — | *(documented, `supabase/functions/create-operator/handler.ts` header)* |
| edge-create-operator | callback execution | N/A — no client-supplied code | — | — | *(documented, `supabase/functions/create-operator/handler.ts` header)* |
| edge-create-operator | serialization/reconstruction | claimed | the body is parsed as JSON and checked field by field; a database refusal names the field in its hint, any other hint is reported as `body` | §1.11 `P-SIGNUP-GATED` | *(documented, `supabase/functions/create-operator/handler.ts` comment on `parseRequest`: "names the field in its hint")* |
| edge-create-operator | reference lifecycle | claimed | the sign-up row stays when the operator is deleted or the person leaves it, so the account cannot sign up again; the slug is `op-` and random letters, never taken from the name and never one in use or in the slug history | §1.11 `P-SIGNUP-GATED` | *(documented, README "Self-service sign-up": "one operator per person, also after leaving or deleting it")* |
| edge-create-operator | concurrency/reentrancy | claimed | one lock for all sign-ups and the person's staff lock, so the daily cap and one operator per account hold under parallel requests | §1.11 `P-SIGNUP-GATED` | *(documented, `supabase/migrations/20270205100000_signup_hardening.sql:220` comment: "One lock for all sign-ups, so the counts and the one-per-person rule are exact")* |
| edge-create-operator | resource complexity | claimed | one Turnstile check per request; 20 operators per installation per rolling 24 hours; one per account; the new operator's rows then fall under the per-operator caps | §1.11 `P-SIGNUP-GATED`, `P-INPUT-SIZE`, §1.12 `D-SIGNUP-CAPS-SHARED` | *(documented, README "Self-service sign-up")* |
| edge-create-operator | x-tenant-isolation | claimed | the new operator gets the caller as its only owner; a caller who is staff of any operator is refused (`409`), so sign-up never adds anyone to an existing operator; afterwards the person is staff of their own operator only | §1.11 `P-SIGNUP-GATED`, `P-TENANT-RLS` | *(documented, README "Self-service sign-up": "be staff of no operator")* |
| edge-send-auth-email | numeric domain | claimed | `webhook-timestamp` 1–12 digits and within 5 minutes (`supabase/functions/send-auth-email/handler.ts:81`, `supabase/functions/send-auth-email/handler.ts:82`); the email kind from a closed set (`magiclink`, `signup`, `invite`), the sign-in code only with a non-empty token; anything else `401` or `400`, nothing sent | §1.11 `P-AUTH-EMAIL-SIGNED` | *(documented, `supabase/functions/send-auth-email/handler.ts` header: "calls without a valid signature, or older or newer than 5 minutes, are refused")* |
| edge-send-auth-email | failure atomicity | claimed | one email per call, sent only after every check passed; a failed send answers `500` with a message Auth shows to whoever asked for the code, and the function does not retry; with the hook on, a failure means no code (`D-AUTH-EMAIL-SMTP-DOWN`) | §1.11 `P-AUTH-EMAIL-SIGNED`, §1.12 `D-AUTH-EMAIL-SMTP-DOWN` | *(documented, README "Staff sign-in email", "Auth emails with a plain-text part": "a failed send answers with an error that the person asking for the code sees")* |
| edge-send-auth-email | recursive/cyclic topology | N/A — the signed JSON payload is read at fixed paths | — | — | *(documented, `supabase/functions/send-auth-email/handler.ts` header, `HookPayload`)* |
| edge-send-auth-email | callback execution | N/A — no caller-supplied code: the templates and subjects are the repository's own, bundled at build time; the renderer supports a fixed set of actions and throws on any other | — | — | *(documented, `supabase/functions/send-auth-email/render.ts` header: "anything else throws")* |
| edge-send-auth-email | serialization/reconstruction | claimed | the signature is checked over the raw body before it is parsed as JSON; only the named fields are read; values are HTML-escaped in the HTML part | §1.11 `P-AUTH-EMAIL-SIGNED` | *(documented, `supabase/functions/send-auth-email/render.ts` header: "Values are HTML-escaped in the HTML part")* |
| edge-send-auth-email | reference lifecycle | disclaimed | stateless per call: no `webhook-id` is kept, so a captured signed call sent again within its 5 minutes sends the same email again | §1.12 `D-AUTH-EMAIL-REPLAY` | *(documented, `supabase/functions/send-auth-email/handler.ts` header: "older or newer than 5 minutes, are refused")* |
| edge-send-auth-email | concurrency/reentrancy | N/A — stateless per call, nothing stored | — | — | *(documented, `supabase/functions/send-auth-email/handler.ts` header)* |
| edge-send-auth-email | resource complexity | claimed | one email per signed call, a 3.5-second deadline for the whole send; no limit of its own, so how many emails go out is up to Auth's own limits and to whoever holds the hook secret | §1.11 `P-AUTH-EMAIL-SIGNED` | *(documented, README "Staff sign-in email", "Auth emails with a plain-text part": "SMTP timeouts are short")* |
| engine-positions | numeric domain | claimed | coordinates in WGS 84 ranges; fix time ≤ 48 h old and not far in the future (5 min in `engine/src/config.ts:205`); anything else dropped with `200`; `speed` and `accuracy` have no upper bound | §1.11 `P-POSITION-SENDER-BOUND` | *(documented, engine/README.md "How a position is processed", step 2)* |
| engine-positions | failure atomicity | claimed | one transaction per position; memory updated only after the write; a failed write answers `503` and the phone resends | §1.11 `P-NO-COORDS-OUTSIDE-WINDOW` | *(documented, engine/README.md "How a position is processed", step 8)* |
| engine-positions | recursive/cyclic topology | N/A — flat form fields | — | — | *(documented, engine/README.md "Request")* |
| engine-positions | callback execution | N/A — no client-supplied code | — | — | *(maintainer, 2026-12)* |
| engine-positions | serialization/reconstruction | claimed | form or query fields parsed as numbers and strings only | §1.11 `P-POSITION-SENDER-BOUND` | *(documented, engine/README.md "Request")* |
| engine-positions | reference lifecycle | claimed | a vehicle's last fix is forgotten once it is off its trip; coordinates cleared when windows close | §1.11 `P-NO-COORDS-OUTSIDE-WINDOW` | *(documented, engine/README.md "Privacy windows")* |
| engine-positions | concurrency/reentrancy | claimed | positions of one vehicle in order, one at a time; writes idempotent and forward-only | §1.11 `P-NO-COORDS-OUTSIDE-WINDOW` | *(documented, engine/README.md "How a position is processed", steps 1 and 8)* |
| engine-positions | resource complexity | claimed | per-device and per-IP rate limits; body 8 KiB in the code (`engine/src/http/positions.ts:81`); positions that wait while two shifts share a bus: at most 20,000 per bus in memory, then the oldest go (`engine/src/core/engine.ts:809`) | §1.11 `P-POSITION-SENDER-BOUND` | *(documented, engine/README.md "Positions (OsmAnd)", "Security")* |
| engine-positions | x-location-privacy | claimed | coordinates stored only on and after a trip, 48 hours as points, then one line per trip | §1.11 `P-NO-COORDS-OUTSIDE-WINDOW` | *(documented, engine/README.md "Privacy windows", "Recent positions")* |
| engine-live | numeric domain | claimed | IDs must be UUIDs, codes 7 characters, slugs ≤ 63; else `404` | §1.11 `P-LIVE-MIRRORS-RLS` | *(documented, engine/README.md "Who sees what": "a malformed ID all answer `404`")* |
| engine-live | failure atomicity | claimed | member endpoints and the public API answer `503` when access data or the list of keys is older than `LIVE_MAX_AGE_SECONDS`; streams end with `unavailable` | §1.11 `P-LIVE-MIRRORS-RLS` | *(documented, engine/README.md "Running": "fail closed")* |
| engine-live | recursive/cyclic topology | N/A — no nested input | — | — | *(maintainer, 2026-12)* |
| engine-live | callback execution | N/A — no client-supplied code | — | — | *(maintainer, 2026-12)* |
| engine-live | serialization/reconstruction | claimed | access tokens verified before any claim is read; only asymmetric algorithms | §1.11 `P-JWT-VERIFIED` | *(documented, engine/README.md "Members")* |
| engine-live | reference lifecycle | disclaimed | an access token stays valid until it expires, also after sign-out; membership changes apply within seconds | §1.12 `D-TOKEN-UNTIL-EXPIRY` | *(documented, engine/README.md "Members": "an expired one answers `401`")* |
| engine-live | concurrency/reentrancy | claimed | access snapshots reload one part at a time; a stream whose viewer loses access ends with `not_found`; on a topic stream every topic is checked again on every reload and a lost one gets `gone` | §1.11 `P-LIVE-MIRRORS-RLS` | *(documented, engine/README.md "Who sees what")* |
| engine-live | resource complexity | disclaimed | stream limits hold; route, trip and stop polling and public GETs have no Engine limit (signed-in area files, shapes and the public API do) | §1.12 `D-RATE-LIMITS` | *(documented, engine/README.md "Polling, caching and streams")* |
| engine-live | x-tenant-isolation | claimed | access decided as RLS decides it, checked by a parity test; an API key reads only its own operator, and of it only the routes it covers | §1.11 `P-LIVE-MIRRORS-RLS`, `P-API-KEY-CHECKED`, `P-API-READ-COVERED` | *(documented, engine/README.md "Who sees what")* |
| engine-live | x-location-privacy | claimed | position only at map level, active, on route, fresh; never history; for an API key only with `positions:read` | §1.11 `P-POSITION-ONLY-ACTIVE-TRIP`, `P-API-POSITION-MAP-ONLY` | *(documented, engine/README.md "Who sees what")* |
| engine-alerts | numeric domain | claimed | `trigger_value` (minutes or stops before) is written by riders: 1–120 minutes or 1–50 stops | §1.11 `P-INPUT-SIZE` | *(documented, `supabase/migrations/20261223100000_input_limits.sql` header)* |
| engine-alerts | failure atomicity | claimed | at most once: a claim before the send; an alert lost on a crash is not resent | §1.11 `P-ALERT-AT-MOST-ONCE` | *(documented, engine/README.md "Exactly once")* |
| engine-alerts | recursive/cyclic topology | N/A — no nested input | — | — | *(maintainer, 2026-12)* |
| engine-alerts | callback execution | N/A — no client-supplied code | — | — | *(maintainer, 2026-12)* |
| engine-alerts | serialization/reconstruction | claimed | FCM answers read for status and error code only | §1.11 `P-ALERT-AT-MOST-ONCE` | *(documented, engine/README.md "Sending" table)* |
| engine-alerts | reference lifecycle | claimed | before each send the follow, its access and mute are checked again; an invalid push target is cleared | §1.11 `P-ALERT-AT-MOST-ONCE` | *(documented, engine/README.md "Sending")* |
| engine-alerts | concurrency/reentrancy | claimed | unique key in `alert_delivery` across processes | §1.11 `P-ALERT-AT-MOST-ONCE` | *(documented, engine/README.md "Exactly once")* |
| engine-alerts | resource complexity | claimed | at most 8 FCM requests at a time; retries 3 times, at most 60 s apart | §1.11 `P-ALERT-AT-MOST-ONCE` | *(documented, engine/README.md "Sending")* |
| engine-alerts | x-location-privacy | claimed | no positions in pushes; only devices that may still see the route get alerts | §1.11 `P-PUSH-NO-POSITIONS` | *(documented, engine/README.md "Push message format": "No positions")* |
| deploy-host | numeric domain | N/A — configuration, no request input | — | — | *(maintainer, 2026-12)* |
| deploy-host | failure atomicity | claimed | an update that does not become healthy within 180 s is rolled back to the previous image, which then stays until a newer image is published | §1.11 `P-ENGINE-AFTER-MIGRATIONS` | *(documented, deploy/README.md "On the host", step 5)* |
| deploy-host | recursive/cyclic topology | N/A — configuration files | — | — | *(maintainer, 2026-12)* |
| deploy-host | callback execution | N/A — no client code | — | — | *(maintainer, 2026-12)* |
| deploy-host | serialization/reconstruction | N/A — no client data | — | — | *(maintainer, 2026-12)* |
| deploy-host | reference lifecycle | disclaimed | secrets live in host files the operator keeps; rotation is manual | §1.12 `D-HOST-HOLDS-EVERYTHING` | *(documented, deploy/README.md "Settings"; engine/README.md "Firebase service account": "Rotate by creating a new key")* |
| deploy-host | concurrency/reentrancy | N/A — one Engine container | — | — | *(documented, deploy/README.md, first paragraph: "a single host")* |
| deploy-host | resource complexity | claimed | memory limits 384 MB and 128 MB; logs at most 50 MB per container | §1.11 `P-LOGS-NO-POSITIONS` | *(documented, deploy/README.md "What the containers get")* |
| release-path | numeric domain | N/A — no request input | — | — | *(maintainer, 2026-12)* |
| release-path | failure atomicity | disclaimed | a merge applies migrations at once; an Engine rollback (`engine-update.sh rollback` or `pin`) does not roll back migrations; no check runs before a merge | §1.12 `D-MERGE-IS-DEPLOY` | *(documented, deploy/README.md "Everyday commands": "A rollback of the engine does not roll back database migrations")* |
| release-path | recursive/cyclic topology | N/A | — | — | *(maintainer, 2026-12)* |
| release-path | callback execution | disclaimed | whatever is merged to `main` runs in the hosted database and Auth | §1.12 `D-MERGE-IS-DEPLOY` | *(documented, README "Hosted project (demo)", "Deploys")* |
| release-path | serialization/reconstruction | claimed | the host checks the signature of the image the `main` tag names and pulls the digest it checked; what the workflow on `main` built is trusted | §1.11 `P-IMAGE-SIGNED`, §1.12 `D-IMAGE-NOT-VERIFIED` | *(documented, deploy/README.md "Signed images")* |
| release-path | reference lifecycle | N/A | — | — | *(maintainer, 2026-12)* |
| release-path | concurrency/reentrancy | claimed | the image workflow runs one at a time on `main` and moves the `main` tag only after the Supabase check succeeded on the head of `main`, so the published Engine never runs before its migrations; the host's updater runs one at a time (a lock) | §1.11 `P-ENGINE-AFTER-MIGRATIONS` | *(documented, deploy/README.md "Migrations first"; "On the host": "A run takes a lock")* |
| release-path | resource complexity | N/A | — | — | *(maintainer, 2026-12)* |
| gtfs-service | numeric domain | claimed | times, dates, coordinates (inside Japan) and counts are parsed strictly; a bad value drops the record or the file | §1.11 `P-FEED-GUARDED` | *(documented, gtfs/README.md "Import")* |
| gtfs-service | failure atomicity | claimed | a feed is applied in one transaction; a failed build or a failed feed file keeps the current build; the manifest is written last | §1.11 `P-TIMETABLE-FILE-CHECKED` | *(documented, gtfs/README.md "Import", "Timetable files")* |
| gtfs-service | recursive/cyclic topology | N/A — flat CSV tables; a GTFS file more than one folder deep is refused | — | — | *(documented, gtfs/README.md "What it does", step 4)* |
| gtfs-service | callback execution | claimed | a feed holds no code; the two third-party programs that parse it run without network and credentials | §1.11 `P-VALIDATORS-CONTAINED` | *(documented, gtfs/README.md "The validators' container")* |
| gtfs-service | serialization/reconstruction | claimed | the zip and CSV parsers refuse what they do not know; SQL is parameterised; the Engine opens the SQLite file read-only and without extensions | §1.11 `P-FEED-GUARDED` | *(documented, `gtfs/src/zip.ts` header)* |
| gtfs-service | reference lifecycle | claimed | a feed key is set once and never changes; a stop, route or trip that leaves its feed ends the follows on it, held back when most of a feed's followed stops leave at once | §1.11 `P-FEED-CONTAINED` | *(documented, gtfs/README.md "Import"; `gtfs/src/follows.ts` header)* |
| gtfs-service | concurrency/reentrancy | claimed | one import at a time, by a lock in the database that ends with the run's connection; a second one changes nothing | §1.11 `P-IMPORT-ONE-AT-A-TIME` | *(documented, gtfs/README.md "One import at a time")* |
| gtfs-service | resource complexity | claimed | sizes, ratio, heap, tool time and memory are capped per feed | §1.11 `P-FEED-GUARDED` | *(documented, gtfs/README.md "What it does", "Second source: ODPT")* |
| gtfs-service | x-tenant-isolation | claimed | a feed changes only the read-only operator made for it, never one that works in Office | §1.11 `P-FEED-CONTAINED` | *(documented, gtfs/README.md "Import")* |
| gtfs-export | numeric domain | claimed | times and fares come from checked columns; corporate number, phone and licence by table checks | §1.11 `P-FEED-PUBLIC-ROUTES-ONLY` | *(documented, `supabase/migrations/20270216100000_gtfs_publication.sql` header)* |
| gtfs-export | failure atomicity | claimed | only a file that passes every check replaces the stored one; an upload or removal without an answer is settled after two minutes | §1.11 `P-FEED-WITHDRAWN` | *(documented, gtfs/README.md "Export (publishing GTFS-JP)")* |
| gtfs-export | recursive/cyclic topology | N/A — flat rows in, flat CSV files out | — | — | *(maintainer, 2026-12)* |
| gtfs-export | callback execution | N/A — staff supply texts and numbers, no code | — | — | *(maintainer, 2026-12)* |
| gtfs-export | serialization/reconstruction | claimed | control characters are removed and fields quoted where CSV needs it; both validators read the finished file | §1.11 `P-FEED-PUBLIC-ROUTES-ONLY` | *(documented, gtfs/README.md "Export (publishing GTFS-JP)")* |
| gtfs-export | reference lifecycle | claimed | the stored file goes when publishing ends, the operator is deleted or a route in it is no longer public | §1.11 `P-FEED-WITHDRAWN` | *(documented, gtfs/README.md "Export (publishing GTFS-JP)")* |
| gtfs-export | concurrency/reentrancy | claimed | each upload and removal claims the feed's row first, across processes and restarts | §1.11 `P-FEED-WITHDRAWN` | *(documented, `gtfs/src/export/publish.ts` header)* |
| gtfs-export | resource complexity | disclaimed | an operator's timetable is bounded only by the per-operator row limits; a large one delays the others' feeds | §1.12 `D-SHARED-CAPACITY` | *(maintainer, 2026-12)* |
| gtfs-export | x-tenant-isolation | claimed | one file per operator, from that operator's public routes only | §1.11 `P-FEED-PUBLIC-ROUTES-ONLY` | *(documented, gtfs/README.md "Export (publishing GTFS-JP)")* |
| gtfs-daily-job | numeric domain | N/A — no request input | — | — | *(maintainer, 2026-12)* |
| gtfs-daily-job | failure atomicity | disclaimed | a run that fails, is late or is skipped leaves that day's work for the next one | §1.12 `D-MISSED-RUN-NOTICE` | *(documented, gtfs/README.md "Running on GitHub Actions")* |
| gtfs-daily-job | recursive/cyclic topology | N/A — no nested input | — | — | *(maintainer, 2026-12)* |
| gtfs-daily-job | callback execution | N/A — it runs the code of `main` only | — | — | *(documented, gtfs/README.md "Running on GitHub Actions")* |
| gtfs-daily-job | serialization/reconstruction | N/A — the feeds are read by `gtfs-service` | — | — | *(maintainer, 2026-12)* |
| gtfs-daily-job | reference lifecycle | N/A — nothing is kept between runs but the bucket and the database | — | — | *(documented, gtfs/README.md "Running on GitHub Actions")* |
| gtfs-daily-job | concurrency/reentrancy | claimed | the workflow runs one at a time, and takes the same lock as a run on the host | §1.11 `P-IMPORT-ONE-AT-A-TIME` | *(documented, gtfs/README.md "Running on GitHub Actions": "the second one changes nothing and fails")* |
| gtfs-daily-job | resource complexity | N/A — ends after 240 minutes; per-feed limits belong to `gtfs-service` | — | — | *(documented, gtfs/README.md "Running on GitHub Actions")* |
| outside-checks | numeric domain | N/A — no request input; counts and times it does not understand are ignored | — | — | *(documented, checks/README.md "Engine")* |
| outside-checks | failure atomicity | disclaimed | an email that fails is tried again at the next engine check; the daily check only logs it and asks again the next day | §1.12 `D-ENGINE-DOWN-NOTICE` | *(documented, checks/README.md "Engine")* |
| outside-checks | recursive/cyclic topology | N/A — flat JSON answers | — | — | *(maintainer, 2026-12)* |
| outside-checks | callback execution | N/A — no code from outside | — | — | *(maintainer, 2026-12)* |
| outside-checks | serialization/reconstruction | N/A — answers are read for a few fields and never stored whole | — | — | *(maintainer, 2026-12)* |
| outside-checks | reference lifecycle | N/A — one small state record | — | — | *(documented, checks/README.md "Engine")* |
| outside-checks | concurrency/reentrancy | N/A — one state object that Cloudflare runs one call at a time | — | — | *(maintainer, 2026-12)* |
| outside-checks | resource complexity | N/A — two fixed schedules, 10-second timeouts | — | — | *(documented, checks/README.md)* |

## 1.8 Assumptions and guarantees about outputs

| Output channel | Component | Taint | Downstream must not assume | Provenance |
| --- | --- | --- | --- | --- |
| live route, trip and stop views (`v: 1` JSON) | engine-live | constrained: what the viewer may see under RLS; the bus position only at map level, active, on route and fresh; names and slugs as staff wrote them | that names or titles are safe for HTML (they are staff text); that a missing position means the bus is not running | *(documented, engine/README.md "Response (format `v: 1`)", "Who sees what")* |
| `404` bodies of public routes | engine-live | constrained: `{"error": "not found"}`, plus the operator's id, slug and name only when the operator has an active public route | that a `404` without an operator means the code never existed | *(documented, engine/README.md "Not shown any more")* |
| `/healthz` | engine-live | counters about Buspilot vehicles, alerts, the live API, open streams, and the public, signed-in and listed area files (loaded, catalogue hash, number of areas, downloads, failures, last switch; no feed names), and whether the public API's keys are loaded, fresh and followed (no number of keys); nothing about unknown devices | that it is private (`D-HEALTHZ-PUBLIC`) | *(documented, engine/README.md "API" table)* |
| answers of the public API (`GET /api/v1/operator`, `/routes`, `/trips`, `/notices`) | engine-live | constrained: to the holder of a key that works: the name and time zone of the key's operator, and the key's permissions, route ids and end; not its name, its maker or anything about other keys; with `trips:read` the covered routes and their trips of the day with stops and times (`P-API-READ-COVERED`), with `positions:read` also coordinates (`P-API-POSITION-MAP-ONLY`), with `vehicles:read` the vehicle's name and API ID (`P-API-NO-PEOPLE`); with `notices:read` notices (`P-API-READ-NOTICES`); after a write the key's own notice, also without `notices:read` | that a name is safe for HTML (`R-ESCAPE-STAFF-TEXT`); that fields the OpenAPI file does not name never appear later | *(documented, engine/README.md "Public API"; `engine/public-api.openapi.json`)* |
| errors of the public API | engine-live | constrained: a fixed sentence and `code` for each case, never the key or an internal message | that a `404` means the thing does not exist | *(documented, engine/README.md "Public API", "Errors")* |
| answers to AI assistants (`POST /api/mcp`) | engine-live | constrained: JSON as text, to the holder of a key that works: what the answers of the public API say to this key, shortened, with where the times come from (`timesFrom`) and when the bus was last heard of; errors are fixed sentences, or name the arguments that did not fit, never an internal message | that a name or text is safe for HTML (`R-ESCAPE-STAFF-TEXT`) or free of sentences meant to steer an assistant (`D-MCP-ASSISTANT`); that the fields stay the same: they are written for an assistant to read, not for a program | *(documented, engine/README.md "AI assistants (MCP)"; `engine/test/unit/mcp.test.ts`)* |
| staff check and status | engine-live | constrained: phase, trip match, counts of members and followers, no identities | — | *(documented, engine/README.md "System check")* |
| push messages (FCM HTTP v1) | engine-alerts | constrained: IDs, kind, times, ETA and a localised text with route and stop names; no positions | that Google and Apple do not see the text (`D-PUSH-VIA-PLATFORMS`); that every alert arrives (`P-ALERT-AT-MOST-ONCE`) | *(documented, engine/README.md "Push message format")* |
| emails about support access (server#198) | engine-alerts | constrained: to addresses of the operator's current owners only; the operator's name, who acted (their name, else their address), times, fixed text; names on one line, plain text; no codes and no sign-in links | that every email arrives: at most once, a lost one is not sent again when the outcome is unknown | *(documented, engine/README.md "Emails about support access")* |
| emails about API keys (server#451) | engine-alerts | constrained: to addresses of the operator's current owners only; the operator's name, who acted (their name, else their address), the key's name and first 12 characters, permissions, times, fixed text; names on one line, plain text; never the key | that every email arrives: at most once, a lost one is not sent again when the outcome is unknown; without `SMTP_*` nobody is told | *(documented, engine/README.md "Emails about API keys")* |
| emails about timetables that end soon (server#521) | engine-alerts | constrained: to addresses of the operator's current owners only; the operator's name, names of its routes, their last days, fixed text; names on one line, plain text | that every email arrives: at most once, a lost one is not sent again when the outcome is unknown; without `SMTP_*` nobody is told by email | *(documented, engine/README.md "Emails about timetables that end soon")* |
| results of `create_api_key` and `replace_api_key` | database | the new key in plain text, once, to the owner who made it | that it can be shown again: only its hash is kept (`P-API-KEY-HASH-ONLY`) | *(documented, README "Keys of the public API")* |
| `list_api_keys`, `api_key_log`, `api_key_usage` | database | to the operator's owners only: names, first characters, permissions, routes, dates, requests per day, and who did what; no key, no hash, no contents, no client addresses | that a name is safe for HTML (it is owner text); that it says who used a key (`D-API-KEY-NO-PERSON`) | *(documented, README "Keys of the public API"; `supabase/tests/93_api_keys_test.sql`)* |
| `api_notice` rows | database | to owners and editors (support with open access too): which posts a key of the public API made, the key's name at that time, when, and when a person last saved, scheduled or released it; not to riders or drivers | that the name is still that of a key, or says who used it (`D-API-KEY-NO-PERSON`); that it is safe for HTML (it is owner text) | *(documented, README "Keys of the public API", "Notices"; `supabase/tests/95_api_notices_test.sql`)* |
| follow-notice pushes | engine-alerts | constrained: notice id, reason, stop, trip and route ids and a localised text, for a follow that moved to a new timetable's trip (server#487) with both times at the stop; for paused routes (server#260) the operator's id and a text with the stop's and the operator's name, never why the routes pause | as above | *(documented, engine/README.md "Follow notices", "Paused routes")* |
| crew pushes | engine-alerts | constrained: the kind of news, operator id, for a notice its id, and a fixed text in ja or en; never the notice's text, nor a time, bus or name of a planned shift | that the person has read the notice or seen the change; that every push arrives, or arrives in time | *(documented, engine/README.md "Crew pushes")* |
| Data API rows and RPC results | database | constrained by RLS; text columns are exactly as their writer (staff, or the rider for own rows) wrote them | that staff text is escaped for any grammar | *(documented, README "Database")* |
| `create_invite_code`, `reissue_invite_code` result | database | the plain code, once; only its hash is stored | that it can be shown again | *(documented, README "Riders": "only the hash is stored")* |
| `issue_vehicle_phone_id` result | database | the vehicle's device ID, which is its credential on `/v1/positions` | that it is not a secret (`R-DEVICE-ID-SECRET`) | *(documented, README "Bus phones")* |
| `vehicle_trackers` result | database | which vehicles have a bus phone (never its ID), and other trackers' IDs, which are credentials on `/v1/positions` too when 16 characters or longer | that a tracker's ID is not a secret (`R-DEVICE-ID-SECRET`) | *(documented, README "Bus phones")* |
| `support_change` rows | database | to the operator's owners only: time, the support account's id, table, action, row id and, for an update, the names of the changed columns; never the contents, except what is the row's key (a slug, a public code, a tracker's ID) | that it names a person (it has only the account's id, empty once the account is deleted); that it shows what support read or typed (`D-SUPPORT-LOG-SCOPE`) | *(documented, README "Support access (managed mode)", "Log")* |
| `list_staff` result | database | emails to owners only; editors see names; drivers only themselves; for a driver without an email address `card_only`, the name the owner gave and no address, also while a sign-in runs | — | *(documented, README "Staff names"; README "Drivers without an email address")* |
| `invite-staff` answers | edge-invite-staff | `added` or `already_staff` for both new and existing addresses, rounded to 3-second steps; one remaining hint when the Auth email limit is used up | that it never reveals whether an address has an account | *(documented, README "Staff": "One hint remains")* |
| invitation and sign-in emails | edge-invite-staff, Supabase Auth, edge-send-auth-email | the operator name the owner chose (≤ 60 characters, one line), the role, and the code; no links but the site URL or `OFFICE_URL`; the notice to an existing account is plain text, sent only to the address the owner entered, within the same hourly quotas; with the Send Email hook on (server#13), the invitation and the sign-in code go out through `send-auth-email` with an HTML part (the same templates, values HTML-escaped) and a plain-text part (`supabase/templates/*.txt`), only to the account's own address; with it off, Auth sends them HTML only | that the plain-text part is escaped (values are inserted as they are); that every email kind Auth knows is sent (only these two are) | *(documented, README "Staff sign-in email", "Auth emails with a plain-text part")* |
| `register-shared-phone` answer | edge-register-shared-phone | the phone's secret (256 random bits), once, with `Cache-Control: no-store`; only its hash is stored; the phone's id and name and the operator's id | that it can be shown again; that the phone is in the hands of staff (`R-SHARED-PHONE-CODE`) | *(documented, README "Shared phones": "the server keeps the hash")* |
| `shared_phone` rows | database | to owners and editors (support with open access too): name, when registered, the user id of who made the code, the last sign-in with a staff card (empty before the first); never the secret or its hash | that the list proves who holds a phone (`D-SHARED-PHONE-NOT-PROOF`); that `created_by` names a current member of staff, or is set at all; that an empty last use means the phone is unused | *(documented, README "Shared phones")* |
| `staff-card` answer | edge-staff-card | the card's number, its secret (130 random bits, `make_card` only) and the start code, once, with `Cache-Control: no-store`; only hashes are stored | that they can be shown again; that only the driver has seen them (`D-STAFF-CARD-MAKER-KNOWS`) | *(documented, README "Staff cards": "all shown only then")* |
| staff card notice (email) | edge-staff-card | plain text, only to the driver's own address, after the answer: the operator's name, the name of who made the card or start code (each one line, at most 60 characters; without a name, someone at the office); never the secret or the code | that it was sent (without `SMTP_*`, and for accounts with a reserved `.invalid` address, nobody is told, and a failed send is only logged) or read; that the names are true: staff type them | *(documented, `supabase/functions/staff-card/notice.ts` header; README "Staff cards")* |
| `list_staff_cards` and `staff_card_log` results | database | to owners and editors, not support: each driver's card state, last use and wrong PINs; the log with time, card number, phone name and who did it, a driver only their own; never a PIN, code, secret or hash | that an active card opens a session now (a role elsewhere stops it, and the list does not say so); that an empty name in the log means nobody (the person had set none), or that an entry has an account id (it is emptied when that account is deleted, the name stays) | *(documented, README "Staff cards": "Office is not told")* |
| `card-sign-in` answer | edge-card-sign-in | after a sign-in, the driver's session (access token of 15 minutes, refresh token) and the access token's end, with `Cache-Control: no-store`; otherwise a fixed word for what happened | that the person holding the phone is the driver, only that they had phone, card and PIN; that the session outlives 16 hours, or a cancelled card; that `expires_in` in Auth's own answers is the end of a card token (it says 3600) | *(documented, README "Signing in with a staff card")* |
| `add-driver` answer | edge-add-driver | `added` and the new account's user id; never the made-up address | that the person has signed in, or that anybody told them | *(documented, README "Drivers without an email address")* |
| `delete-checklist-photos` answer | edge-delete-checklist-photos | only whether there is more to delete; no count and no names | that every file past its time is gone: only after the next daily call that succeeds | *(documented, `supabase/functions/delete-checklist-photos/handler.ts` header)* |
| `sign-up-account` answers | edge-sign-up-account | `{ "status": "ok" }` for a new and an existing address alike, in whole 2-second steps; `400`, `403`, `429` and `503` depend only on the body, the setting, the caps and the token | that it reveals whether an address has an account; that an account it made belongs to whoever asked (`D-SIGNUP-ACCOUNT-NOT-PROOF`) | *(documented, README "Self-service sign-up": "whether or not the address had an account, in whole 2-second steps")* |
| `create-operator` answers | edge-create-operator | `{ operator_id, slug }` of the new operator, or an error about the caller's own state (`409 already_has_operator`, which bus screen and app review accounts normally get, `403 not_allowed` for an app review account without its role, `401 not_signed_in`) or the input | — | *(documented, README "Self-service sign-up")* |
| sign-up records (`private.operator_signup`) | edge-create-operator, database | email domain, an HMAC of the normalised address, the referral code as entered, `review_reason`; service role only | that a referral code is valid (the referral module checks it); that a flagged sign-up is abuse (`D-SIGNUP-REPEATS-FLAGGED`) | *(documented, README "Self-service sign-up")* |
| writes to the database by the Engine | engine-* | trip state, stop events, `vehicle_state` (coordinates only on and after a trip), `recent_position`, and the end of a shift the Engine ended itself, moved later by late positions | — | *(documented, engine/README.md "How a position is processed", step 8)* |
| platform logs (Supabase, Cloudflare, GitHub) | deploy-host | request metadata kept by each platform for its own retention | that the code's logging rules (§1.5) bind the platforms | *(maintainer, 2026-12)* |
| Engine and cloudflared logs | deploy-host | Engine: IDs and outcomes, no coordinates or tokens; cloudflared: the URL of failed requests | that cloudflared's logs hold no device ID for senders that use the query string | *(documented, deploy/README.md "What reaches the logs", "Logs and status")* |
| public area files and their catalogue | engine-live | constrained: imported timetables that are public and marked open, with attribution; names as the feed's publisher wrote them | that the timetable is correct or current (`D-FEED-CONTENT-AS-PUBLISHED`); that names are safe for HTML (`R-ESCAPE-FEED-TEXT`) | *(documented, docs/area-files.md "In short")* |
| publishers' live data and notices in route and stop views of imported routes | engine-live | constrained: only for routes the viewer may see; notices as plain text without tags, control characters and marks that change the direction of writing, cut to a length, with links only to https addresses with a host name of the internet | that they are true, polite or current (`D-FEED-CONTENT-AS-PUBLISHED`); that a linked page is harmless; that the text is safe for HTML (`R-ESCAPE-FEED-TEXT`) | *(documented, engine/README.md "Live data of publishers")* |
| listed area files and their catalogue (`/v1/public/listed-areas…`) | engine-live | constrained: public routes of Office operators that chose to be listed; names as staff entered them | that the timetable is correct or current; that names are safe for HTML | *(documented, engine/README.md "Listed Office operators"; docs/area-files.md "Listed files")* |
| signed-in area files and their catalogue (`/v1/member/areas…`) | engine-live | constrained: public routes of imported feeds not marked open, with attribution; names as the feed's publisher wrote them | that they may be passed on or cached for others (server#217); that the timetable is correct or current (`D-FEED-CONTENT-AS-PUBLISHED`); that names are safe for HTML (`R-ESCAPE-FEED-TEXT`) | *(documented, docs/area-files.md "Signed-in files")* |
| timetable files, area files and the manifest in the private bucket | gtfs-service | constrained: built from guarded feeds; names as in the feed | that the hashes in the manifest prove who wrote it (`D-BUCKET-WRITER-DECIDES`) | *(documented, gtfs/README.md "Timetable files")* |
| rows of imported operators, versions and findings | gtfs-service | constrained: ids by allowlist, names cut to the database's limits; samples from the feed in the findings | that an imported operator's name is that of a verified company | *(documented, gtfs/README.md "Import")* |
| an operator's published `gtfs.zip` | gtfs-export | constrained: active public routes only; the operator's name, website, phone, contact email and corporate number as the owner entered them, or the operator's ID where there is no corporate number, and row IDs where a stop or route has no GTFS ID | that the operator's identity was checked (`D-FEED-IDENTITY-NOT-CHECKED`); that text is safe for HTML or a spreadsheet; that a downloaded copy is still valid (`D-FEED-COPIES-REMAIN`) | *(documented, gtfs/README.md "Export (publishing GTFS-JP)")* |
| `gtfs_feed` result for Office | gtfs-export | constrained: state, dates, problems and findings; the storage key and hashes are not readable by staff | — | *(documented, `supabase/migrations/20270218100000_gtfs_feed.sql` header)* |
| gtfs service log | gtfs-service | feed ids, counts, states, errors; password and keys replaced | that it is private when the job runs on GitHub (`D-JOB-LOG-MASKING`) | *(documented, gtfs/README.md "Running on GitHub Actions")* |
| emails of the outside checks | outside-checks | constrained: fixed text, times, the engine's address, at most 20 characters of its `status`; for the daily job the address of its runs and the error of a failed request to GitHub | that every outage sends one (`D-ENGINE-DOWN-NOTICE`, `D-MISSED-RUN-NOTICE`) | *(documented, checks/README.md "Engine")* |
| issues opened by Host tools | release-path | constrained: fixed text, versions, the commit the engine runs and when it started; public | that no open issue means the host is up to date (`D-HOST-TOOLS-PUBLIC`) | *(documented, deploy/README.md "Signed images")* |

## 1.9 Assumptions about dependencies

Runtime dependencies of the Engine (`engine/package.json` `dependencies`):
`hono`, `@hono/node-server`, `postgres` (postgres.js) *(documented,
engine/README.md, first section: "Hono for HTTP, postgres.js for a direct
database connection")*, `nodemailer` for the emails about support access,
`aws4fetch` to sign its reads of the bucket, and `@modelcontextprotocol/server`
with `zod` for the messages of AI assistants *(documented, engine/README.md
"AI assistants (MCP)")*. The gtfs service has two,
`postgres` and `aws4fetch` (`gtfs/package.json`); its zip and CSV readers
are its own code. The Engine verifies access tokens and signs its
FCM token requests with Node's own crypto, without a JWT or Google library
*(documented, engine/README.md "Firebase service account": "no Google SDK is
needed")*. The Edge Functions use `@supabase/supabase-js` pinned in each function's
`deno.lock` (`supabase/functions/invite-staff/deno.lock`,
`bus-screen-sign-in/deno.lock`, `register-shared-phone/deno.lock`,
`staff-card/deno.lock`,
`card-sign-in/deno.lock`,
`add-driver/deno.lock`, `delete-checklist-photos/deno.lock`,
`sign-up-account/deno.lock`,
`create-operator/deno.lock`); the Turnstile check uses the runtime's
`fetch`, without a library. `invite-staff`, `staff-card` and `send-auth-email` send
email with `nodemailer`, pinned in their `deno.json` and `deno.lock`
(`send-auth-email` has no Supabase client), and `send-auth-email` checks
the hook signature with the runtime's `crypto.subtle` *(documented,
`supabase/functions/_shared/smtp.ts` header: "nodemailer comes from the
calling function's deno.json")*.

| Dependency | Relied on for | Violation routes to | Provenance |
| --- | --- | --- | --- |
| Supabase Auth | issuing access tokens to the right user, anonymous flags, email codes, the custom access token hook, the per-IP rate limits | `OUT-OF-MODEL: dependency-contract`; this project's Auth settings are in model (§1.6) | *(documented, README "Database", "Identities")* |
| PostgREST and Postgres RLS | enforcing the policies and grants exactly as written | `OUT-OF-MODEL: dependency-contract`; a wrong policy is in model | *(documented, README "RLS")* |
| Supabase GitHub integration | applying exactly what is on `main` | `OUT-OF-MODEL: dependency-contract` | *(documented, README "Deploys")* |
| Supavisor (session pooler) | delivering `LISTEN` and the session time zone | `OUT-OF-MODEL: dependency-contract` | *(documented, deploy/README.md "Settings", `DATABASE_URL`)* |
| Cloudflare edge and tunnel | setting `CF-Connecting-IP`, TLS, routing only `engine.buspilot.org` to the Engine | `OUT-OF-MODEL: dependency-contract` | *(documented, deploy/README.md "Tunnel and DNS")* |
| Coolify (optional, `deploy/coolify/`) | starting only the setup pasted into it; it has full control of the host, so it can start any image and read every setting there. The updater checks the signature before it gives an image the name Coolify starts | `OUT-OF-MODEL: dependency-contract` | *(documented, deploy/coolify/README.md)* |
| Valhalla (optional, server#124) and the OpenStreetMap extract its tiles are built from | plausible drive times; keeping no request | `OUT-OF-MODEL: dependency-contract`; a wrong time gives an early or late alert | *(documented, deploy/README.md "valhalla service")* |
| FCM and APNs | delivering pushes to the device the target names | `OUT-OF-MODEL: dependency-contract` | *(documented, engine/README.md "Sending")* |
| SMTP server named by `SMTP_*` (server#13, office#156, server#198) | accepting mail only over TLS with the configured login and delivering it to the address given | `OUT-OF-MODEL: dependency-contract`; the choice of server is configuration (§1.6), and an outage is `D-AUTH-EMAIL-SMTP-DOWN` | *(documented, `supabase/functions/_shared/smtp.ts` header)* |
| Supabase Auth's Send Email hook (server#13) | signing a call only for an email it means to send, to the account's own address, with the payload Standard Webhooks and Supabase document | `OUT-OF-MODEL: dependency-contract`; the function's signature check and what it sends are in model (`P-AUTH-EMAIL-SIGNED`) | *(documented, `supabase/functions/send-auth-email/handler.ts` header)* |
| Cloudflare Turnstile (siteverify) | answering `success` only for a token it issued for the site key, with the true action and hostname of the widget that issued it | `OUT-OF-MODEL: dependency-contract`; this project's checks of action and hostname are in model | *(documented, `supabase/functions/_shared/turnstile.ts` header)* |
| `hono` (routing, `bodyLimit`, CORS) | its documented routing and body limits | `OUT-OF-MODEL: dependency-contract` | *(documented, engine/README.md, first section)* |
| `@modelcontextprotocol/server`, `zod` (server#489) | reading JSON-RPC messages, calling only a tool that was registered for this request, and only with input that fits its schema; giving nothing of one request to another | `OUT-OF-MODEL: dependency-contract`; which tools are registered and what they answer is in model (`P-MCP-SAME-AS-KEY`) | *(documented, engine/README.md "AI assistants (MCP)")* |
| `postgres` (postgres.js) | parameterised tagged-template queries | `OUT-OF-MODEL: dependency-contract` | *(documented, engine/README.md, first section)* |
| GitHub Actions, GHCR | running the pinned workflow with the permissions it declares; serving the image that was pushed | `OUT-OF-MODEL: dependency-contract` | *(documented, deploy/README.md "Automatic updates", "The image")* |
| GitHub REST API, Cloudflare Workers cron, Durable Objects and Email Service (server#335, server#24) | answering run lists truthfully; running the Worker on its schedules; keeping the engine check's state; delivering its email to the configured address | `OUT-OF-MODEL: dependency-contract`; a missed alert is `D-MISSED-RUN-NOTICE` or `D-ENGINE-DOWN-NOTICE` | *(documented, checks/README.md)* |
| Node.js crypto | signature checks (ES256, RS256, EdDSA) and RS256 signing | `OUT-OF-MODEL: dependency-contract` | *(documented, engine/README.md "Members")* |
| Centrifugo (optional, server#312) | accepting only connection and subscription tokens signed with `CENTRIFUGO_TOKEN_SECRET` and not expired, for the channel the token names; delivering a channel's publications only to its subscribers; carrying out the server API's `unsubscribe` at once | `OUT-OF-MODEL: dependency-contract`; the Engine's tokens, channel names and revocation are in model (`P-LIVE-CHANNEL-REVOKE`) | *(documented, engine/README.md "Route channels on Centrifugo")* |
| gtfs-data.jp and ODPT | serving the file its publisher uploaded, under the licence they list | `OUT-OF-MODEL: dependency-contract`; what this service does with any bytes they serve is in model (`P-FEED-GUARDED`, `P-FEED-CONTAINED`) | *(documented, gtfs/README.md "The sources' terms")* |
| gtfs-jp-kit, MobilityData's gtfs-validator (with a Java and a Python runtime) | reporting what is wrong with a feed, without harming the process that runs them | `OUT-OF-MODEL: dependency-contract`; the limits they run under are in model (`P-FEED-GUARDED`, `P-VALIDATORS-CONTAINED`) | *(documented, `gtfs/src/validate.ts` header: "Both are third-party programs reading untrusted input")* |
| Cloudflare R2 (S3 API) | keeping the private bucket private, scoping a token to one bucket, storing and deleting what it acknowledged | `OUT-OF-MODEL: dependency-contract`; the buckets' settings are the operator's (`R-GTFS-BUCKETS`, `R-FEEDS-BUCKET`) | *(documented, gtfs/README.md "The bucket (Cloudflare R2)")* |
| Sigstore (cosign, Fulcio, Rekor) | issuing a certificate only to the workflow it names; checking it | `OUT-OF-MODEL: dependency-contract`; who must have signed is in model (`P-IMAGE-SIGNED`) | *(documented, deploy/README.md "Signed images")* |
| `aws4fetch` | signing requests to the bucket | `OUT-OF-MODEL: dependency-contract` | *(documented, `gtfs/package.json` `dependencies`)* |

Routing rule: a dependency that fails its own documented contract, while
this project uses it as documented, is `OUT-OF-MODEL: dependency-contract`
and goes upstream. This project misusing a dependency (a policy that grants
too much, a query that interpolates text) is in model. Base images are
pinned by tag (`node:26…-alpine`, `cloudflare/cloudflared:2026.12.0`, `centrifugo/centrifugo:v6.10.6`), not
by digest *(documented, deploy/README.md "Updating", "Base images")*. In the
gtfs image gtfs-jp-kit comes from a pinned commit, which git checks against
its hash (`gtfs/fetch-commit.sh`), and MobilityData's jar from
a pinned release checked by SHA-256; with Docker Compose and in the daily job
the image is built where it runs. For Coolify, `.github/workflows/gtfs-image.yml`
publishes it, signed like the Engine's image, and the setup names one build by
its digest *(documented, gtfs/README.md "Image", "Running on GitHub Actions";
deploy/coolify/README.md "Later")*. The
workflow's actions are pinned to commits and kept current by Dependabot
(`.github/dependabot.yml`, weekly, 7 days' cooldown) *(documented,
`.github/dependabot.yml` comment: "Keeps the SHA-pinned actions … current")*.

## 1.10 Adversary model

The deployment context is the one hosted Buspilot service: one Supabase
project shared by every operator, one Engine on one host behind Cloudflare
*(documented, README "Hosted project (demo)"; deploy/README.md, first
paragraph)*. A self-hosted deployment has the same actors.

| Actor | In scope? | Capabilities held | Capabilities excluded | Goals | Provenance |
| --- | --- | --- | --- | --- | --- |
| **Anonymous rider account** (anyone who signs in anonymously, as many accounts as Supabase's per-IP limit allows) | yes | the anon key; call every RPC and table granted to `authenticated`; redeem codes; join public routes; follow stops; poll and stream the live API; download the area files and shapes of feeds only for signed-in clients (`D-RESTRICTED-FEED-ANY-ACCOUNT`) | no staff role (a trigger refuses it); no service-role key; cannot read other devices' rows | read private routes, school stops or bus positions; guess invite codes; learn who follows a stop; exhaust limits | *(documented, README "Identities"; `supabase/migrations/20261123111627_schema.sql` header: "Anonymous (rider) sessions must never hold a staff role.")* |
| **Member of an audience** (a rider with a valid invite) | yes | everything above, plus what the audience's routes allow (arrival times or map), and which of the live trips they see are for their own audiences (`trip_instance_audience`, buspilot-org/server#127) | other audiences, other operators' private routes, other devices' follows | see more than their level (the map at `invited_eta`, positions outside an active trip, history) | *(documented, README "Route visibility")* |
| **Staff of another operator** (the co-tenant) | yes | a valid staff account with any role at their own operator; every RPC and table a staff member may use; the Engine's staff endpoints | no role at the target operator | read or change another operator's routes, staff, shifts, tracks or codes; bind a phone to another operator's vehicle | *(maintainer, 2026-12)* |
| **Staff within their own operator** (owner, editor, driver) | yes, as a limited actor | what their role allows at their operator | reading who follows which stop; reading rider devices or push tokens; drivers beyond their vehicles | learn where riders live from follows; read positions outside trips | *(documented, README "Access (RLS)": "Staff cannot read follows or notices")* |
| **Buspilot support account** (a person of the team listed in `private.support_agent`) | yes, as a limited actor | without a grant: what any email account holds; while an operator's owner has let support in, at that operator: read what an editor reads (private routes, shifts, tracks, alcohol checks, trackers' IDs) and edit what an editor edits, also make an invite code or a bus phone ID and see it, remove screens, phones and codes, end trips and book vehicles | opening, extending or widening a grant; an owner's rights (staff, bus count, pauses, plan, branding, publishing the timetable); driving or being crew, starting a shift; being a rider of the operator: a membership of an audience, or a new follow while a grant is open; the staff list with names and emails (a name in a record editors read, such as an alcohol check, is shown), staff cards, keys of the public API, notices to the crew and the crew's notes, checklist photos, reading late messages, making a bus screen or shared phone code; the log of its own changes; the service role; the Engine's staff endpoints, which do not know support access | read or change an operator without its owner's consent; keep access after the grant ends; hide a change from the owner | *(documented, README "Support access (managed mode)"; engine/README.md "Catalog versions": "the engine does not load support access")* |
| **Holder of a device ID** (a stolen phone, a leaked QR code or log) | yes | send positions for that vehicle while its shift is open (crew phone) or while it may send (fixed ID); for a day after the shift ended, late positions, which can still move its trips' stops but show no position (`P-POSITION-SENDER-BOUND`) | IDs of other vehicles; positions for a vehicle outside its shift or without the ID | fake a bus's position, trigger false alerts, hide the real bus | *(documented, engine/README.md "Security": "A shift phone's random ID (128 bits) is in effect its credential")* |
| **Unauthenticated internet client** | yes | send any request to the Engine through Cloudflare, to the Data API with the public anon key, to `invite-staff`, `staff-card`, `card-sign-in`, `add-driver`, `delete-checklist-photos`, `send-auth-email`, `bus-screen-sign-in` and `register-shared-phone`; while sign-up is on, to `sign-up-account` with any email address (and solve Turnstile challenges, by hand or through a solving service) | a valid account; a device ID; a token Turnstile issued for another site or action; reading the mailbox of an address it names; the Send Email hook secret; an unused bus screen or shared phone code | find private routes, operators or shifts; overload the Engine; inflate scan counts; learn whether an address has an account; create accounts in bulk or use up the sign-up caps; send email from the project's sender through `send-auth-email` | *(documented, engine/README.md "Live API", "Endpoints"; README "Self-service sign-up"; README "Staff sign-in email", "Auth emails with a plain-text part")* |
| **Public visitor with a printed code** | yes | read a public route or stop; report scans | private routes | learn more than the public route shows | *(documented, engine/README.md "Short codes (public addresses)")* |
| **Email account holder without a role** (sign-ups are on) | yes | the same as an anonymous rider, with an email account; while self-service sign-up is on, create one operator of their own with `create-operator` and become its owner, and so a co-tenant (the row above) | password sign-in (refused by the hook unless a review account); a role at an existing operator through sign-up; a second operator for the same account | as an anonymous rider; several free operators; a slug or name that looks like a real company's | *(documented, README "Hosted project (demo)": "sign-ups allowed"; README "Self-service sign-up")* |
| **Person who reads the review account's mailbox** | yes, as a limited actor | receive its email codes | signing in with them (the hook refuses the review account's codes) | sign in as the review driver | *(documented, README "Sign-in for app review")* |
| **Holder of a bus screen or its session** (anyone in the bus, a stolen tablet, a copied refresh token) | yes | the bus account: read its operator's routes and its bus's trips with the map, today's crew names of the bus; start shifts, answer checklists (the alcohol check too), record the phone check, end the open shift and end the bus's trips of today, each in the name of a person on today's crew or of the open shift's driver, and a start sent later in the name of someone planned on this bus on that day, up to 7 days back; send positions with the screen's device ID while the screen is connected and its shift is open (`P-BUS-SCREEN-REVOKE-STOPS-TRACKING`); the Engine's system check of its own bus (`/v1/staff/…`, through its `driver_vehicle` row) | send positions once the screen is revoked or replaced (`P-BUS-SCREEN-REVOKE-STOPS-TRACKING`); any staff right of its own (it is never staff: `has_role`, `is_staff`, `can_edit`, `can_drive`, `can_book` are false); other buses, other operators; people not on today's crew of its bus (except for a start, check or end sent later); trips of other days | act or record in another person's name; end a shift or trip early; read the bus's trips | *(documented, README "Bus screens"; `supabase/migrations/20270126100000_bus_screen.sql` header)* |
| **Person who sees a bus screen code** (over the shoulder, a photo) within its 30 minutes | yes | redeem it once, before the real screen does: the code's bus gets a new screen account, and the bus's previous screen is signed out | codes of other buses; a used or expired code; guessing a code (60 random bits) | take over the bus screen | *(documented, README "Bus screens": "A new code redeemed replaces the bus's previous screen")* |
| **Person who sees a shared phone code** (over the shoulder, a photo) within its 30 minutes, or who steals the phone or copies its secret | yes | use the code once, before the real phone does: their own phone is then in the operator's list under the name staff gave it, until an owner or editor removes it; with the phone or a copied secret, pass for that phone | a session or any data: the secret opens nothing by itself; a used or expired code; guessing a code (60 random bits) | have a phone that counts as the operator's | *(documented, README "Shared phones": "A phone's secret opens nothing by itself")* |
| **Former owner or editor** with a phone they registered while they had the role | yes | keep that phone in the operator's list, and its secret, until someone removes it (`D-SHARED-PHONE-NOT-PROOF`) | make codes; use a code of theirs that is still open (the role is checked again); a session or any data through the phone | keep a phone that counts as the operator's | *(documented, README "Shared phones": "phones stay registered until someone removes them")* |
| **Person who finds a staff card, or sees its start code** (a lost card, a photo) | yes | hold the card's secret, its number or the start code | a session or any data without the PIN or start code and a registered phone; guessing a secret (130 random bits); a card that was replaced or cancelled | sign in as the driver | *(documented, README "Signing in with a staff card": "Nothing is counted for a phone that is not registered")* |
| **Person with a registered phone and a driver's card** (a colleague at the shelf, a thief of both), without the PIN | yes, as a limited actor | guess the PIN within the limits (`D-STAFF-CARD-PIN-GUESS`); make the card wait or lock it, visible in the log with the phone's name | more guesses through parallel requests, a PIN change or another phone; learning before the right PIN that the driver has a role elsewhere; a session after the card is cancelled, the phone removed or the role gone, beyond the 15 minutes of an access token already issued | sign in as the driver on a shared phone; keep a driver from using their card | *(documented, README "Signing in with a staff card")* |
| **Owner or editor who makes a staff card**, also after they left | yes, as a limited actor | see the secret and the start code of every card they make for their drivers, and keep a copy after they left: the secret stays valid as long as the card, the start code until it is used or 7 days old (`D-STAFF-CARD-MAKER-KNOWS`); while they have the role, make a new card or start code, which stops the driver's old one | a card for someone who never signed in themself (except a driver whom an owner added without an email address), or for owners, editors, support, app review and bus accounts; making one without an entry in the log; making or cancelling one after they lost the role; learning that a driver has a role elsewhere from the answers, the list or the log | act in a driver's name | *(documented, README "Staff cards": "could use it in the driver's name")* |
| **Operator of the deployment, holder of the host, the Supabase project, the Cloudflare zone, the Firebase key, merge rights on `main`** | no — has already won | everything | — | — | *(documented, deploy/README.md "Settings"; README "Deploys")* |
| **Holder of the Send Email hook secret** (`SEND_EMAIL_HOOK_SECRET` leaked from the dashboard, the Edge Function secrets or wherever the team keeps it), and the service role or project admin, who can read or set it | no — holds an operator secret; a leak voids `P-AUTH-EMAIL-SIGNED` | sign calls to `send-auth-email` that make it send the sign-in or invitation email to any address, with a code string and metadata values of its choice (spam or phishing-looking mail from the project's sender; use of the SMTP quota) | choosing the template, subject, sender or any other email kind; reading mail or codes | — | *(documented, README "Staff sign-in email", "Auth emails with a plain-text part"; `supabase/functions/send-auth-email/handler.ts` header)* |
| **Contributor without merge rights** (a pull request) | no — the workflows that run on a pull request only check and build, with read access and no secrets, and nothing deploys before a merge | open a pull request | merging; running workflows on `main`; any secret (the environment `gtfs-import` serves `main` only) | — | *(maintainer, 2026-12)*; the environment rule *(documented, gtfs/README.md "Running on GitHub Actions")* |
| **Reader of the public workflow logs** | yes | read every log of the gtfs daily job: feed ids, counts, states, errors | the secrets (GitHub masks them), the database host and user, the bucket and its endpoint (masked by the job) | learn a bare IP address an error names (`D-JOB-LOG-MASKING`) | *(documented, gtfs/README.md "Running on GitHub Actions": "The logs are public")* |
| **Holder of write access to the GHCR package `buspilot-engine`** (the workflow's token on `main`, organization owners) | no — trusted like the operator | replace the image the host runs within about 5 minutes | — | — | *(maintainer, 2026-12)* |
| **Feed publisher, or whoever can change a feed at a repository** | yes | write any bytes and metadata for its own feed at gtfs-data.jp, or at ODPT for a listed feed; name any corporate number in `agency_id` | the other feeds' files; `sources.json`; any account, key or address of this project | crash or exhaust the import; write another operator's data; reach the service's credentials through a parser; show riders false times or text | *(documented, `gtfs/src/zip.ts` header: "Reads a GTFS zip from untrusted input")* |
| **Feed consumer** (anyone with a feed's public address) | yes | download the stored file, as often as they like, and keep it | the private bucket; files of operators that do not publish; writing to the feeds bucket | read a route that is not public; find who owns a feed code | *(documented, gtfs/README.md "The feeds bucket")* |
| **Owner who publishes a feed** | yes, as a limited actor | choose name, website, phone, contact email, licence and corporate number for their own feed | another operator's feed; the feed code; routes that are not public | publish under another company's name or number | *(documented, `supabase/migrations/20270216100000_gtfs_publication.sql` header)* |
| **Holder of write access to the private bucket** (its read-write token, the Cloudflare account) | no — trusted like the operator | replace the manifest, the timetable file and the area files the Engine serves for imported operators, and the feed copies the service imports from | — | — | *(maintainer, 2026-12)* |
| **Supabase, Cloudflare, Google, Apple; co-tenants on those platforms; network observers between Cloudflare and the host** | no — trusted platforms | — | — | — | *(maintainer, 2026-12)* |

## 1.11 Security properties the project provides

Each property states its conditions, violation symptom, tier, provenance and
what voids it. The tier says whether a violation is a vulnerability
(security-critical) or a bug (correctness-only). Symptoms outside the
plugin's closed set use an `x-` value.

- **`P-TENANT-RLS`** — one operator's data never reaches staff or members of another operator through the Data API or an RPC: every table in `public` has row-level security on, every tenant row carries `operator_id`, child rows point at their parent through composite foreign keys `(operator_id, id)`, and RPCs check the caller's role at the operator they act on. Symptom: `info-leak`, `integrity-bypass`. Tier: security-critical. *(documented, README "RLS": "every migration enables it explicitly"; `supabase/migrations/20261123111629_row_level_security.sql` header; `supabase/migrations/20261123111627_schema.sql` header on composite keys)*. Voided by: the roles that bypass RLS, which are the Engine's `DATABASE_URL` role and `service_role` (`D-ENGINE-FULL-DB`); nothing a client can switch. Search: `grep -n "enable row level security\|disable row level security\|force row level security" supabase/migrations/*.sql` — RLS is enabled for every `public` table by the loop at `supabase/migrations/20261123111629_row_level_security.sql:335` and per table in later migrations, never disabled; `supabase/tests/12_hosted_parity_test.sql` fails on any `public` table without RLS.
- **`P-ANON-READ-ONLY`** — a request with only the anon key (not signed in) writes nothing: `anon` holds no insert, update or delete grant on any `public` table, also for tables added later; of the functions the Data API exposes it can execute only `service_days`, `resolve_public_code`, `tracking_shift_open` and `signup_open` (server#259; it answers only whether sign-up is on) (it also executes the `private` helpers that policies call, which the Data API does not expose). Symptom: `integrity-bypass`. Tier: security-critical. *(documented, `supabase/migrations/20261123111629_row_level_security.sql` comment: "anon never writes")*. Voided by: a new function in `public` whose migration does not revoke `execute` from `public` and `anon` (default privileges are narrowed for tables, not for functions, and no test covers every `public` function); nothing a client can switch. Search: `grep -n "to anon" supabase/migrations/*.sql` — the grants to `anon` are `select` and `execute` on the functions named and the `private` helpers; the table revoke is at `supabase/migrations/20261123111629_row_level_security.sql:274`.
- **`P-STAFF-NO-FOLLOWS`** — staff of any role cannot read which device follows which stop or trip: `subscription`, `subscription_route` and `follow_notice` have only own-device policies, `device` (with the push target) only "own device", and the Engine's staff endpoints return counts, not identities. Conditions: as far as `alert_delivery` is concerned, see `D-ALERT-DELIVERY-TO-EDITORS`. Symptom: `info-leak`. Tier: security-critical. *(documented, README "Access (RLS)": "Staff cannot read follows or notices (device + stop would hint at where a family lives)"; engine/README.md "System check")*. Voided by: nothing a client can switch. Search: `grep -n "create policy" supabase/migrations/20261211100000_stop_follows.sql` — every policy on `subscription`, `subscription_route` and `follow_notice` (lines 309, 317, 322, 326, 331) is limited to the caller's own device; `supabase/tests/25_stop_follows_test.sql` checks that staff read nothing.
- **`P-SUPPORT-GRANT-ONLY`** — a Buspilot support account has an editor's rights at an operator only while a grant of that operator is open: only a real owner opens one, for 7 or 30 days, and it ends when an owner ends it or the time runs out; they are gone with the next request. A grant admits every account on the support list. While it is open the account has an editor's rights, except what is kept for real owners and editors (keys of the public API and their log, staff cards and their log, making bus screen and shared phone codes, crew notices and notes, checklist photos, reading late messages, the staff list), and never an owner's; it cannot open, extend or widen a grant and never drives or is crew. It also gets no lasting access as a rider: a support account that is not on the operator's staff can hold no membership of an audience at any time, and can make no new follow at the operator while a grant is open. Its memberships end when it joins the support list or leaves the staff. What everybody can see, such as public routes, stays open to it. The owner can follow it: all staff see the grants, open and past; every owner is sent an email when support access starts, is renewed or ends, when mail is set up (at most once, so one can be lost); and owners, not support, read the log of support's changes, which no app can change (what it shows: `D-SUPPORT-LOG-SCOPE`; what stays after a grant: `D-SUPPORT-CREATIONS-STAY`). Symptom: `info-leak`, `integrity-bypass`. Tier: security-critical. *(documented, README "Support access (managed mode)": "When the grant ends or runs out, the access is gone at once"; `supabase/tests/48_support_access_test.sql`, `supabase/tests/92_support_not_a_rider_test.sql`)*. Voided by: the team's own SQL (a grant or a role written directly; the emails go out for a grant started or ended this way, not for one whose end is only moved, nor for a role), and a change to `private.has_role` that is not repeated in `private.route_access` and `private.trip_instance_access`, which copy the rule for speed; nothing a client can switch. Search: `grep -n "support_access_open\|support_agent" supabase/migrations/*.sql` — the rule is in `private.has_role` at `supabase/migrations/20270108100000_support_access.sql:107`, the owner check of a grant at `supabase/migrations/20270215100000_support_access_mails.sql:138`.
- **`P-API-KEY-OWNERS-ONLY`** — only a real owner of an operator makes, changes, replaces, ends or lists its keys of the public API and reads their log: not an editor, a driver, a bus screen, a rider or Buspilot support, also not while a support grant is open. A key covers only routes of its own operator and has only the permissions an owner chose. What an owner does with a key is in the log for one year, and every owner is sent an email when a key is made or replaced, when it gets any further permission or more routes, and once 14 days before it ends *(maintainer, 2026-12)*; an end that an owner sets closer than that, like everything that takes something away, shows only in the log; the end of a new key is set by the owner who replaces the old one, not copied *(maintainer, 2026-12)*. Symptom: `integrity-bypass`, `info-leak`. Tier: security-critical. *(documented, README "Keys of the public API"; `supabase/tests/93_api_keys_test.sql`)*. Voided by: nothing a client can switch; the roles that bypass RLS (`D-ENGINE-FULL-DB`); for the emails, `SMTP_*` unset or a lost email. A stolen owner session counts as the owner and can make a key that outlives it. A longer end or a new name shows only in the log. Search: `grep -n "private.own_api_key(p_key_id)\|staff_has_role(" supabase/migrations/20270308110000_api_keys.sql` — each of the seven functions the apps can call checks for the role `owner`: four with `staff_has_role`, three through `private.own_api_key`.
- **`P-API-KEY-HASH-ONLY`** — the database keeps of a key of the public API only a SHA-256 hash, its first 12 characters (`bpk_` and 8 characters, not secret) and what it may do; the key has 192 random bits from `pgcrypto`, is returned once to the owner who made it, and is in no table, log or email. No app can read the hash. Symptom: `info-leak`. Tier: security-critical. *(documented, README "Keys of the public API": "The database keeps only a SHA-256 hash of the whole key"; `supabase/tests/93_api_keys_test.sql`, `engine/test/db/api-key-mail.test.ts`)*. Voided by: nothing a client can switch; a database or proxy that logs the results of statements.
- **`P-API-KEY-CHECKED`** — every endpoint of the public API needs a key that works now, sent in `Authorization: Bearer`, and answers only about the key's own operator, never with the rights of staff. A key past its end is refused by the clock on the next request; one that was ended or replaced, or whose plan lost the API, as soon as the Engine has read the change, normally well under a second later. Unknown, ended and expired keys get the same `401`; without the plan `403`. When the Engine's list of keys is older than `LIVE_MAX_AGE_SECONDS`, every key gets `503`. Tries without a key that works are limited per client address, and that limit never refuses a key that works. The Engine never logs a key or takes one from the address. Symptom: `x-authentication-bypass`, `info-leak`. Tier: security-critical. *(documented, engine/README.md "Public API"; `engine/test/unit/public-api.test.ts`, `engine/test/db/public-api.test.ts`)*. Voided by: a lost notification on a connection that stays up, or a `DATABASE_URL` on a transaction pooler: then a change counts with the next read, within a minute; a database the Engine cannot reach: up to `LIVE_MAX_AGE_SECONDS`; a plan exception that runs out by date counts with the next read; without `LIVE_CLIENT_IP_HEADER` no limit per address. Search: `grep -n "keys.find(\|checked(\|endpoint(" engine/src/http/public-api.ts` — the one look-up is inside `checked()`; `endpoint()`, through which every address for reading is registered, the three that write and the one for AI assistants call it first.
- **`P-API-APART`** — the public API is off until `PUBLIC_API` is switched on. On the host name in `PUBLIC_API_HOST` the Engine answers only the public API and `404` for everything else, also while it is off, by the `Host` header and by the host in the request line, whichever names it. The API sends no CORS headers, so a web page of another origin cannot read its answers. Symptom: `info-leak`, `x-authentication-bypass`. Tier: security-critical. *(documented, engine/README.md "Public API", "Address"; `engine/test/unit/public-api.test.ts`, `engine/test/unit/public-api-app.test.ts`)*. Voided by: `PUBLIC_API_HOST` unset, or another name than the one the tunnel sends to the Engine (`R-API-HOST-FIRST`). Search: `grep -n "mountPublicApi(app" engine/src/http/app.ts` — called before any other route is registered.
- **`P-PUBLIC-ONLY-BY-VISIBILITY`** — a route, its stops, trips and positions are shown to non-members (anon, public pages, `resolve_public_code`, `/v1/public/…`) only while the route is active and its visibility, or the operator's default when it has none, is `public`; the default is `invited_eta`. A short code or readable link of a route that is not public resolves to no route or stop, for every caller (the Engine's `404` may still name the operator when it has another active public route). Symptom: `info-leak`. Tier: security-critical. *(documented, README "Resolving": "No row when the route is not public, inactive or deleted"; "Route visibility")*. Voided by: route `visibility` and `active` and the operator's default reach the Engine's public endpoints through the live API's schedule part: notified on change, otherwise up to `LIVE_SLOW_RELOAD_SECONDS` (15 minutes) late, e.g. a notification lost on a connection that stays up or a `DATABASE_URL` on a transaction pooler, where LISTEN gets nothing (server#239). staff who set `public` on a route or as the operator default (an intended choice, `D-SCHOOL-PUBLIC-BY-CHOICE`). Search: `grep -n "default_visibility) = 'public'" supabase/migrations/*.sql` — the one rule is `private.route_is_public` at `supabase/migrations/20261209100000_public_links.sql:347`; the Engine applies the same rule (§1.11 `P-LIVE-MIRRORS-RLS`).
- **`P-API-READ-COVERED`** — with `trips:read` a key reads only routes in use of its own operator that it covers (all, or the chosen ones; none left of those: none), and only their trips of the day, and those of the day before that run past midnight. Trips for a group only are left out; a live trip on a route is shown only as long as riders of the route see it. Nothing is decided with the rights of staff, and imported timetables are never shown. An unknown route or trip, one of another operator and one that the key does not cover get the same `404`. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Public API"; `engine/test/unit/public-api-trips.test.ts`, `engine/test/db/public-api.test.ts`)*. Voided by: a change of a route or trip that the Engine has not read yet: notified, so normally about two seconds, otherwise up to `LIVE_SLOW_RELOAD_SECONDS` (15 minutes) late, e.g. a notification lost on a connection that stays up or a `DATABASE_URL` on a transaction pooler, and that much later than `LIVE_MAX_AGE_SECONDS` while the database cannot be reached, as in `P-LIVE-MIRRORS-RLS` (server#239); a list of trips can be 1 second old. Search: `grep -n "covered(\|shown(" engine/src/api/trips.ts` — every route and every trip passes both.
- **`P-API-POSITION-MAP-ONLY`** — the public API gives the position of a bus and the coordinates of stops only to a key with `positions:read`, and only on a route that is `public`, or `invited_map` with at least one audience that may see the map; never on a route that shows its riders only arrival times. A position also only under the conditions that hold for riders (`P-POSITION-ONLY-ACTIVE-TRIP`): during a running trip, on the route, less than 2 minutes old, and only the latest one. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Public API"; `engine/test/unit/public-api-trips.test.ts`)*. Voided by: the same as `P-API-READ-COVERED`. Search: `grep -n "withPosition" engine/src/api/trips.ts`; the condition for riders and keys is one, in `tripViewAt`.
- **`P-API-NO-PEOPLE`** — the public API says nothing about crew, riders, members or follows; of a push only for how many phones it was meant, only for the key's own notices, and below 5 only that it were fewer than 5. A vehicle is named only with `vehicles:read` and inside a trip; there is no list of vehicles. Its ID is made for the API, an HMAC of the database ID with 256 random bits that only the database has: from it nobody can work out the database ID, nor from that the changing vehicle ID of the public GTFS-Realtime feed. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Public API"; `engine/test/unit/public-api-trips.test.ts`, `supabase/tests/94_api_trips_test.sql`)*. Voided by: an operator who writes a person's name into the name of a vehicle, a route or a stop (`R-API-KEY-CARE`), or into a notice; the roles that read `private.api_secret` (`D-ENGINE-FULL-DB`). Search: `grep -n "names.vehicles" engine/src/api/trips.ts` — the only place a vehicle comes from.
- **`P-API-WRITE-CHECKED`** — the public API writes nothing but notices, and each write is decided in the database, in the transaction that writes: the key works now (not ended, not expired, not replaced longer ago than its last days), its operator's plan has the API, it has `notices:draft` or `notices:publish` (to publish at once: `notices:publish`), and it covers the target now: a route in use of its own operator, or all members only with a key for all routes; never an audience. So a key that ended is refused at once, not when the Engine hears of it. No app role can call these functions. Each write is logged in the same transaction with key, time and notice, without texts or client addresses; no app and no key can change the log. Symptom: `x-authentication-bypass`, `integrity-bypass`. Tier: security-critical. *(documented, README "Keys of the public API", "Notices"; `supabase/tests/95_api_notices_test.sql`, `engine/test/db/public-api-notices.test.ts`)*. Voided by: nothing a client can switch; the roles that bypass RLS (`D-ENGINE-FULL-DB`). Search: `grep -n "private.api_notice_writer(p_key_id)" supabase/migrations/20270311100000_api_notices.sql` — the first statement of each of the three functions that write.
- **`P-API-NOTICE-OWN`** — a key changes and withdraws only notices that it made, or that a key made which it replaced or which replaced it, and only on routes it covers now; one from Office, from the crew or of another key is `404`. Once a person has saved, scheduled or released a notice in an app, a key with only `notices:draft` can neither change nor withdraw it, nor one that is published. A key cannot change target, category or push, or bring an ended notice back. Symptom: `integrity-bypass`. Tier: security-critical. *(documented, README "Keys of the public API", "Notices"; `supabase/tests/95_api_notices_test.sql`)*. Voided by: the permission `notices:publish`: with it a key can change its own notice again after a person edited it (an intended choice, `supabase/migrations/20270311100000_api_notices.sql:289`); staff who release a draft without saying which version they read, with `publish_post_now(post)` (`API-NOTICE-OWN`, office#209); SQL without a user. Search: `grep -n "private.api_own_notice(v_key" supabase/migrations/20270311100000_api_notices.sql` — both functions that change a notice go through it.
- **`P-API-NOTICE-LIMITS`** — all keys of an operator together make at most 30 notices an hour and 100 in 24 hours, at most 10 an hour with a push, drafts included, and change notices as often again; also after a restart and for parallel requests, because the database counts its own log and one operator's writes run one after another. Deleting a draft gives nothing back. Withdrawing is never refused by these limits. Symptom: `x-resource-exhaustion`. Tier: security-critical. *(documented, README "Keys of the public API", "Notices"; `supabase/tests/95_api_notices_test.sql`, `engine/test/db/public-api-notices.test.ts`)*. Voided by: nothing a client can switch. Search: `grep -n "private.api_notice_wait(v_key" supabase/migrations/20270311100000_api_notices.sql`.
- **`P-API-NOTICE-ONCE`** — a request with the same `Idempotency-Key` and content makes one notice and one push within 24 hours, also when it arrives several times at once or comes from the key that replaced the first one; the later ones get the first answer. The same `Idempotency-Key` with other content is refused. A change sends no second push; one that has not started when the notice is withdrawn is not sent. The database keeps hashes of the `Idempotency-Key` and the request, and the first answer. Symptom: `integrity-bypass`. Tier: correctness-only. *(documented, engine/README.md "Public API"; `supabase/tests/95_api_notices_test.sql`, `engine/test/db/public-api-notices.test.ts`)*. Voided by: more than 24 hours between the two (`supabase/migrations/20270311100000_api_notices.sql:349`); a sender that uses a new `Idempotency-Key` for a retry. Search: `grep -n "api_notice_request" supabase/migrations/20270311100000_api_notices.sql`.
- **`P-API-READ-NOTICES`** — with `notices:read` a key reads what riders see now on the routes it covers, to all members only when it covers all routes, and its own notices in every state (ended ones for 30 days). Never a draft or a scheduled notice of a person or of another key, never a notice to an audience, a late message from the crew only when its trip is shown to the key, and never who wrote a notice. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Public API"; `supabase/tests/95_api_notices_test.sql`, `engine/test/unit/public-api-notices.test.ts`)*. Voided by: the list can be 10 seconds old; for late messages the same as `P-API-READ-COVERED`. Search: `grep -n "readable(key" engine/src/api/reads.ts` — both ways to read notices pass it, after `private.api_notices` in the database.
- **`P-MCP-SAME-AS-KEY`** — an AI assistant at `POST /api/mcp` learns nothing that the same key would not get from the public API: the tools read only through `ApiReads`, which the endpoints of the API use too, so `P-API-READ-COVERED`, `P-API-POSITION-MAP-ONLY`, `P-API-NO-PEOPLE` and `P-API-READ-NOTICES` hold for them; the key is checked first, as `P-API-KEY-CHECKED` says, with the same limits and counts, and every call of a tool is one request. The address exists only with `PUBLIC_API` and `PUBLIC_API_MCP` on. Lists of trips and answers made from them are shared for a second, only between keys of one operator with the same routes and the same permissions for positions and vehicles; notices only for one key. After reading the body the key is looked up again. A request with an `Origin` header is refused. Symptom: `info-leak`, `x-authentication-bypass`. Tier: security-critical. *(documented, engine/README.md "AI assistants (MCP)"; `engine/test/unit/mcp.test.ts`)*. Voided by: the same as `P-API-KEY-CHECKED` and `P-API-READ-COVERED`. Search: `grep -n "reads\." engine/src/api/assistant.ts` — the only way from a tool to data.
- **`P-MCP-READ-ONLY`** — no tool for AI assistants writes, sends or publishes anything, whatever a text they read asks for; and a key with `notices:publish` is refused there, so an assistant is not set up with a key that could send notices to riders by itself. Symptom: `integrity-bypass`. Tier: security-critical. *(documented, engine/README.md "AI assistants (MCP)"; `engine/test/unit/mcp.test.ts`)*. Voided by: nothing a client can switch; an owner who gives the assistant another key, or lets it use this one outside the tools: with it a program can use the public API itself (`P-API-WRITE-CHECKED`). Search: `grep -n "refuseKeyFor(\|notices:publish" engine/src/http/mcp.ts engine/src/http/public-api.ts`.
- **`P-POSITION-ONLY-ACTIVE-TRIP`** — riders and visitors get a bus position only at map level (public route, `invited_map` with `can_see_map`, or a live trip's audience with map), only while the trip is active and the bus is on route, and only the latest position, never history. The Engine's live API also requires the fix to be less than 2 minutes old; the database policy on `vehicle_state` does not check age. While two shifts whose phones track share a bus, nobody gets a live position of it and its coordinates in `vehicle_state` are cleared, because the Engine cannot know which phone is on the bus (engine/README.md "Two shifts on one bus"); positions that arrive after their shift ended are never shown as live (they can become part of the trip's line). Before departure riders learn at most that the bus is at the first stop, without coordinates. Since buspilot-org/server#90 riders and visitors cannot read the trip columns that tell which vehicle runs a trip or how far along the route it is, so an arrival-time-only rider learns neither (a map-level rider still sees the vehicle in `vehicle_state` while the trip is active): `anon` and `authenticated` hold no select privilege on `trip_instance.progress_m`, `trip_instance.vehicle_id` and `trip.vehicle_id`, and staff read those columns only through the views `staff_trip_instance` and `staff_trip`, which return the rows of staff access (level 3) and none to riders *(documented, `supabase/migrations/20261215100000_hide_trip_vehicle_progress.sql` header: "Riders never read a trip's vehicle or progress"; `supabase/migrations/20261214100000_staff_trip_views.sql` header)*. Riders still read `off_route_since`, `progress_at` and `last_confirmed_stop_sequence` (the off-route status, a time without a place, stop states) on purpose *(maintainer, 2026-12)*. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Who sees what"; README "Route visibility"; `supabase/migrations/20261123111629_row_level_security.sql` comment: "The position is shown only at map level")*. Voided by: an Engine that stops while a trip is active, which leaves the last `vehicle_state` row readable through the Data API at map level until the Engine runs again and its tick clears it; a later migration that grants select on the hidden columns, or adds a staff view without the level-3 condition. Search: `grep -n "showVehicle" engine/src/live/views.ts` — the condition at `engine/src/live/views.ts:508`; the database policy "vehicle state" at `supabase/migrations/20261126100300_trip_access.sql:412`; the column revoke at `supabase/migrations/20261215100000_hide_trip_vehicle_progress.sql:23`; `supabase/tests/28_staff_trip_views_test.sql` checks the column lists, and `engine/test/db/live-parity.test.ts` checks per viewer that the database refuses the columns.
- **`P-NO-COORDS-OUTSIDE-WINDOW`** — the Engine stores a vehicle's coordinates only inside a privacy window: while it runs a trip and after it until the window closes (a scheduled trip: up to 30 minutes after it ended and never after its scheduled end + 30 minutes; a live trip: its own window, at most to the end of its service day or `visible_until`). The database refuses coordinates in `vehicle_state` in any other phase, whatever writes the row. Raw positions are kept 48 hours (`recent_position`, at most 49 h); after that only one simplified line per trip remains (`trip_track`, kept for the operator's trip track retention, 30–1830 days, default 180). One exception, for the trip's history: positions that a phone sends after its shift ended may have been fixed after the trip's window closed: up to the end of the shift, or later if the Engine ended the shift by itself. They are stored in `recent_position` and become part of the trip's line only while they show the bus still on that trip (on its route or planned stops, having moved on within the last 30 minutes, not past the final stop), within a day of the shift's end and at most 48 hours old (the 30 minutes and the 48 hours are default settings); never in `vehicle_state` (engine/README.md "Late positions after an automatic end"). Other positions outside every window are used in memory for trip start detection and are neither stored nor logged; while two shifts share a bus, positions wait in memory until one shift is left. Symptom: `x-location-retained`. Tier: security-critical. *(documented, engine/README.md "Privacy windows": "A vehicle's position is stored and shown only inside a trip window"; "Recent positions and the trip track archive")*. Voided by: larger `TRIP_WINDOW_*_MINUTES` values, which widen the window (§1.6); an Engine that is stopped, which leaves the last coordinates in `vehicle_state` until its next tick. Search: `grep -n "location_in_window_check" supabase/migrations/*.sql` — the check at `supabase/migrations/20261129200000_privacy_windows.sql:52`.
- **`P-LIVE-MIRRORS-RLS`** — the Engine's live API grants each viewer exactly what row-level security grants the same user (routes, trips, stops, stop locations, positions, and which operators' catalog versions it may read: those `public.operator` returns, `private.can_see_operator`, server#253; two deliberate differences: a support agent with open support access gets no versions although RLS shows the operator, the safe direction; and the counters move on every change of the operator's catalog, also on rows the viewer cannot see, so a viewer of the operator learns that and when, never what, an invite-only route or another audience's post changed; the delta read `catalog_changes()` (server#253) answers for the same operators and also lists the ids of such rows (random uuids: the viewer learns which of them changed and whether one was deleted, never content; filtering them out would leave apps holding rows they may no longer see; accepted by the maintainer, 2026-12); since server#256 the counters and these ids also move when a post's publish or expiry time passes (job `buspilot-catalog-timed-posts`), so a viewer of the operator also learns, to about a minute, when a post it cannot read went live or expired (its id, never content; the same acceptance, extended); on the topic stream (server#253) every topic is checked as its own endpoint checks it, again on every reload, and the `me` topic carries only hashes of the viewer's own access, audience trips and follows, salted with the viewer's id so they do not correlate across viewers, and the locations of the stops whose `stop_location` row the viewer's own follows show (`private.follows_stop`, server#311); route views (server#311) leave out what only the viewer's follows grant (those stop locations and the audience-follow branch of `private.stop_access`), so viewers with the same audiences get the same route view: less than RLS grants, the safe direction; the `staff:` topic (server#286) carries only counters of changes to the operator's trips, its vehicles' positions and its open shifts, and only to the operator's owners and editors, who may read all of these rows; the `shift:` topic carries only a hash of one open shift's state, salted per process and per viewer, to its current crew who are staff, its bus's screen and the operator's owners and editors; for an unknown, not yet loaded or another's shift it sends nothing, and `gone` only after it was sent and the shift ended or the viewer lost it; a support agent with open support access, whom RLS lets read shifts, gets neither topic, the safe direction), although the Engine reads with a role that bypasses RLS; a route, trip or stop the viewer may not see answers `404`, the same as an unknown or malformed ID; when the access data is older than `LIVE_MAX_AGE_SECONDS` (300 s), member endpoints answer `503` rather than serve stale access. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Who sees what": "decided exactly as the database's row-level security decides it"; "Running", `LIVE_MAX_AGE_SECONDS`)*. Voided by: nothing a client can switch; a larger `LIVE_MAX_AGE_SECONDS` lets revoked access live longer during a database outage. Schedule and trips (route and trip visibility) may be `LIVE_SLOW_RELOAD_SECONDS` older than that: their changes are notified, and a LISTEN (re)connect reloads them, so only a notification lost on a connection that stays up waits for the slower safety net (server#239). Search: the parity test `engine/test/db/live-parity.test.ts` compares every viewer's levels with RLS.
- **`P-JWT-VERIFIED`** — `/v1/live/…`, `/v1/member/…`, `/v1/staff/…` and `/v1/vehicle-events` accept only access tokens signed with the project's current asymmetric keys (ES256, RS256, EdDSA; never HS256 or `none`), with the expected issuer, audience `authenticated`, `role = authenticated`, a UUID subject and an expiry (with 30 seconds of leeway); `/v1/staff/…` and `/v1/vehicle-events` also refuse anonymous accounts. Symptom: `x-authentication-bypass`. Tier: security-critical. *(documented, engine/README.md "Members": "not the legacy HS256 secret", "needs `role = authenticated`"; "System check": "anonymous rider accounts get `404`")*. Voided by: an `http://` `SUPABASE_URL`, which lets a network attacker between the Engine and Supabase serve keys (§1.13 `R-ENGINE-SETTINGS`). Search: `grep -n "ALGORITHMS\|role !== 'authenticated'" engine/src/live/auth.ts` — the algorithm table at `engine/src/live/auth.ts:27` and the role check at `engine/src/live/auth.ts:203`.
- **`P-PHONE-HEALTH-OWN-SHIFT`** — `POST /v1/vehicle-events` stores a phone's health only for the caller's own driving: the caller is the tracking driver of a shift whose device ID (its present one, or its last) is the one sent, is still on the operator's staff, and the event lies within the shift (from 2 minutes before its start; open, or ended within a day); the row goes to the bus the shift was on at that time, never to one the caller names. Assistants, other staff, bus screens and tag events store nothing, and the answer is the same `200` whether something was stored or not. The values themselves are the phone's word: a driver can send false ones about the own phone. Symptom: `integrity-bypass`. Tier: security-critical. *(documented, engine/README.md "Phone health"; `engine/test/db/phone-health.test.ts`, `engine/test/unit/vehicle-events.test.ts`)*. Voided by: nothing a client can switch. Search: `grep -n "keepPhoneHealth" engine/src/store/pg.ts` — the query joins the caller's `shift_crew` row (`role = 'driver'`, `tracking`), `staff_role` and `private.shift_stretches`.
- **`P-LIVE-CHANNEL-REVOKE`** — with Centrifugo on (server#312), the Engine signs a subscription token only for a route the viewer may see now, for the channel of that route and the viewer's route view key (which depends only on the viewer's audiences, or on the viewer for staff, bus screens and drivers) under a salt that is new with every Engine process, valid for `CENTRIFUGO_TOKEN_TTL_SECONDS`; it publishes a channel's view built for a holder who still has access, and whenever the channel's route changes, after every reload of access data and at least every 30 seconds it checks every holder again with the same access index as `P-LIVE-MIRRORS-RLS` and unsubscribes, through the server API, anyone whose route is no longer visible or whose key now leads to another channel; publications go out only after those unsubscribes went through, never on a channel whose unsubscribe failed; a revoked holder is unsubscribed again before every later publication on the channel and at every 30-second check until its token expires; channels of an earlier Engine process get only a data-free `resubscribe` publication; while access data is not fresh it issues no token and publishes nothing. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Route channels on Centrifugo")*. Voided by: Centrifugo's server API or token key reachable by others (§1.13 `R-CENTRIFUGO-PRIVATE`); a client that subscribes again on purpose with its unexpired token, up to the token's expiry (§1.12 `D-CHANNEL-TOKEN-TTL`). Search: `grep -n "#holds\|this.#unsubscribe(unsubscribes)\|this.#hub.fresh" engine/src/live/centrifugo.ts` — the holder check at `engine/src/live/centrifugo.ts:241`, unsubscribes before publications at `engine/src/live/centrifugo.ts:297`, the freshness check at `engine/src/live/centrifugo.ts:250`.
- **`P-POSITION-SENDER-BOUND`** — a position changes trip state only for the vehicle its device ID belongs to: the tracking phone of an open shift (bound to the operator of its first shift, never another), or a vehicle's own ID with sign-in off. For a day after a shift ended, its phone's ID still counts. Positions fixed during the shift still run the vehicle's trips: they can start, advance or complete a trip riders see, and the bus shows as without signal until its next live position; they give no position or arrival time and send no alert themselves, but later live positions are judged on the stops they set. Positions fixed after the Engine ended the shift, which count only while they show the bus still on its trip, change only the trip's line and the end of the shift. None count for a time at which another shift with a tracking phone had the bus. IDs under 16 characters and unknown IDs get the same `200`, and nothing about them is written to the database or logged, so IDs cannot be probed; the ID is held in memory only as a rate-limit key, for minutes. Symptom: `integrity-bypass`. Tier: security-critical. *(documented, engine/README.md "Positions (OsmAnd)", "Who may send"; "Shifts": "can never be used by another operator")*. Voided by: a device ID that leaks (it is the credential, `D-POSITION-ID-IS-CREDENTIAL`), and a fixed ID set to a guessable value of 16 or more characters by the service role. Search: `grep -n "MIN_DEVICE_ID_LENGTH" engine/src/http/positions.ts` — the check at `engine/src/http/positions.ts:99`; the operator binding of a phone at `supabase/migrations/20270224110000_start_shift_offline.sql:577`, and for a start sent later at `supabase/migrations/20270224110000_start_shift_offline.sql:256`.
- **`P-INVITE-CODE-HASHED`** — an invite code is 10 random characters (about 50 bits), shown once and stored only as a hash; a failed redemption does not tell an invalid, expired, revoked or used-up code apart; an account gets at most 10 failures per hour; a revoked member cannot rejoin with the same code. Symptom: `info-leak`, `x-unauthorized-membership`. Tier: security-critical. *(documented, README "Riders": "only the hash is stored"; `supabase/migrations/20261123111632_invite_codes.sql` header: "not told apart, so the result does not reveal")*. Voided by: nothing a client can switch; see `D-ANON-ACCOUNTS-FREE` for the limit per account. Search: `grep -n "rate_limited" supabase/migrations/20261123111632_invite_codes.sql`.
- **`P-ANON-NOT-STAFF`** — an anonymous account can never hold a staff role; a trigger refuses it on every insert and update of `staff_role`. Symptom: `integrity-bypass`. Tier: security-critical. *(documented, `supabase/migrations/20261123111627_schema.sql` comment on `staff_role_reject_anonymous`: "Anonymous (rider) sessions must never hold a staff role.")*. Voided by: nothing a client can switch. Search: `grep -n "is_anonymous" supabase/migrations/20261123111627_schema.sql` — the check at `supabase/migrations/20261123111627_schema.sql:133`.
- **`P-PASSWORD-SIGNIN-REVIEW-ONLY`** — with the custom access token hook configured, no account gets an access token from a password sign-in unless it is listed in `private.review_account` (a driver of one operator), and a review account gets no token from an email code. Symptom: `x-authentication-bypass`. Tier: security-critical. *(documented, README "Sign-in for app review": "Nobody else can sign in with a password")*. Voided by: a deployment without the hook (§1.6), where Supabase Auth allows password sign-in for any account that has set a password. Search: `grep -n "review_account_roles_ok" supabase/migrations/20261208100000_app_review_sign_in.sql` — the refusal at `supabase/migrations/20261208100000_app_review_sign_in.sql:147`.
- **`P-INVITE-STAFF-OWNER-ONLY`** — only an owner of the named operator adds staff (in `invite-staff`, through `add_staff_by_email`, which only the service role may run); at most 10 per operator and 15 per project per hour; the answer is the same for new and existing addresses, rounded to 3-second steps, except when the Auth email limit is used up; addresses at `.invalid` are refused. Symptom: `integrity-bypass`. Tier: security-critical. *(documented, README "Staff")*. Voided by: nothing a client can switch. Search: `grep -n "sr.role = 'owner'" supabase/migrations/20270302100000_card_only_drivers.sql` — the check at `supabase/migrations/20270302100000_card_only_drivers.sql:456`.
- **`P-BUS-SCREEN-OWN-BUS`** — a bus account acts only for its own bus and only for the people of that bus: it holds the staff role "driver" only at its own operator and drives only its own bus (triggers refuse anything else), it is never staff otherwise (`private.staff_has_role` is false for it, and with it `has_role`, `is_staff`, `can_edit`, `can_drive`, `can_book` and `staff_trip_access`), it reads trips of its own bus and trips with no bus at map level and writes none, and each `bus_*` function acts as a person only after checking that the person is on today's crew of the bus or on (or the driver of) its open shift, or the driver of a shift started on a screen of the bus that ended within a day (for a queued check or end), or, for a start sent later, was planned on the bus on that day (at most 7 days back); the impersonation (`private.bus_act_as`) sets the request's subject for the transaction only, inside those functions; ending a trip is limited to the bus's running trip or its trips of today or yesterday. Symptom: `integrity-bypass`, `info-leak`. Tier: security-critical. *(documented, `supabase/migrations/20270126100000_bus_screen.sql` header: "It is never staff otherwise"; `supabase/migrations/20270127100000_bus_screen_trips.sql` header)*. Voided by: a later migration that replaces `private.staff_has_role`, `private.can_book` or `private.trip_instance_access` without the bus account check, or calls `private.bus_act_as` outside the `bus_*` functions; nothing a client can switch. Search: `grep -n "bus_account b where b.user_id = sr.user_id" supabase/migrations/*.sql` — the check in `private.staff_has_role` at `supabase/migrations/20270126100000_bus_screen.sql:160`; the triggers at `supabase/migrations/20270126100000_bus_screen.sql:296` and `supabase/migrations/20270126100000_bus_screen.sql:321`; the impersonation at `supabase/migrations/20270126100000_bus_screen.sql:604`; the trip check at `supabase/migrations/20270127100000_bus_screen_trips.sql:80`; `supabase/tests/60_bus_screen_test.sql` and `61_bus_screen_trips_test.sql`.
- **`P-BUS-SCREEN-CODE`** — a bus screen code has 60 random bits, is stored only as a hash, works once and for 30 minutes, and is issued only by real owners and editors (not support) for an active vehicle; a new code replaces the bus's open one; the sign-in function gives the same answer to an unknown, used or expired code and takes at least 1 s for every `POST` answer; revoking a screen (which also deletes the bus's open code), redeeming a new code for its bus, or deleting its bus or its staff role deletes the bus account with its sessions and refresh tokens. The issuer's role is checked when the code is made, not again when it is redeemed. Symptom: `x-authentication-bypass`. Tier: security-critical. *(documented, README "Bus screens"; `supabase/functions/bus-screen-sign-in/handler.ts` header: "Codes have 60 random bits and live 30 minutes")*. Voided by: nothing a client can switch; a code that leaks within its 30 minutes (`R-BUS-SCREEN-CODE`). Search: `grep -n "gen_random_bytes(12)" supabase/migrations/20270126100000_bus_screen.sql` — the code at `supabase/migrations/20270126100000_bus_screen.sql:426`, the claim at `supabase/migrations/20270126100000_bus_screen.sql:499`; the minimum answer time at `supabase/functions/bus-screen-sign-in/handler.ts:69`.
- **`P-BUS-SCREEN-REVOKE-STOPS-TRACKING`** — a bus screen's device ID (`bps-` + 32 hex) tracks only while the screen is connected: when the screen goes (revoked with `revoke_bus_screen`, replaced by a new code redeemed for its bus, or its staff role deleted), the bus's open shift that tracks with the ID stops tracking with it (`shift.tracking_device_id` set to null) in the same transaction (a deleted bus ends its open shift first, as before); the shift update notifies the Engine's shift reload, after which `/v1/positions` treats the ID as an unknown device; a trigger refuses the ID on any open shift once its screen is gone, so no start, takeover or vehicle change puts it back, and it locks the screen row, so a shift started during a revoke is either cleared by it or refused; shifts of screens gone before the change lost the ID when it was applied. The shift, its crew and its trips stay (`D-BUS-SCREEN-REVOKE-KEEPS-SHIFT`). Symptom: `integrity-bypass`. Tier: security-critical. *(documented, `supabase/migrations/20270130100000_bus_screen_revoke_tracking.sql` header: "Now, whenever a bus screen goes")*. Voided by: an Engine whose `LISTEN buspilot_shift` is down, which drops the ID at its next shift reload (on reconnect, after 30 s on a failed reload, at the latest the 300 s safety reload), and positions already queued in the Engine before the reload or waiting there while two shifts share the bus; a later migration that replaces `private.bus_screen_delete_account` without the shift update, or drops `shift_bus_screen_device_check`; nothing a client can switch. Search: `grep -n "tracking_device_id = null" supabase/migrations/20270130100000_bus_screen_revoke_tracking.sql` — the update at `supabase/migrations/20270130100000_bus_screen_revoke_tracking.sql:54`, the trigger at `supabase/migrations/20270130100000_bus_screen_revoke_tracking.sql:121`; `supabase/tests/64_bus_screen_revoke_test.sql`, `engine/test/db/bus-screen-revoke.test.ts`, `engine/test/replay/bus-screen-revoke.test.ts`.
- **`P-SHARED-PHONE-REGISTERED`** — a phone is in an operator's list of shared phones only when an owner or editor of that operator (not support) made a code for it: the code has 60 random bits, is stored only as a hash, works once and for 30 minutes, and only while its maker is still an owner or editor of the operator; a code that is unknown, used, expired or no longer covered by its maker's role gets the same answer, after at least 1 s; the phone's secret has 256 random bits, is returned once and stored only as a hash that no staff account can read; removing the phone deletes that hash at once. A registered phone gets no session and no data. It stays registered when the person who made its code leaves. Symptom: `x-authentication-bypass`. Tier: security-critical. *(documented, README "Shared phones"; `supabase/migrations/20270225100000_shared_phones.sql` header: "A registered phone alone opens nothing")*. Voided by: nothing a client can switch; a code that leaks within its 30 minutes, or a copied secret (`R-SHARED-PHONE-CODE`). Search: `grep -n "gen_random_bytes" supabase/migrations/20270225100000_shared_phones.sql` — the code at `supabase/migrations/20270225100000_shared_phones.sql:104`, the secret at `supabase/migrations/20270225100000_shared_phones.sql:218`; the maker's role check at `supabase/migrations/20270225100000_shared_phones.sql:226`; the minimum answer time at `supabase/functions/register-shared-phone/handler.ts:80`.
- **`P-STAFF-CARD-ISSUE`** — a staff card is made only by a real owner or editor of the operator, not support, checked under the locks; a card only for a driver there with a live account who opened the operator in a session of their own or was added by its owner without an email address (`P-CARD-ONLY-DRIVER`), never for a support, app review or bus account; the secret has 130 random bits, the start code 6 digits and 7 days, both returned once and stored only as hashes; one card per person and operator, a new one stops the old one; a new start code needs only an existing card, which opens no session while the account is not allowed one; every card and start code is logged with who made it, for one year; at most 10 a day per person and operator. Symptom: `x-authentication-bypass`, `info-leak`. Tier: security-critical. *(documented, README "Staff cards"; `supabase/migrations/20270226100000_staff_cards.sql` header "Who can have a card")*. Voided by: nothing a client can switch; whoever made the card has seen its secret and start code (`D-STAFF-CARD-MAKER-KNOWS`). Search: `grep -n "gen_random_bytes" supabase/migrations/20270226100000_staff_cards.sql` — the start code at `supabase/migrations/20270226100000_staff_cards.sql:274`, the secret at `supabase/migrations/20270226100000_staff_cards.sql:603`; the caller's role check at `supabase/migrations/20270226100000_staff_cards.sql:610`, the driver's own sign-in at `supabase/migrations/20270226100000_staff_cards.sql:616`; `supabase/tests/84_staff_cards_test.sql`.
- **`P-CARD-SIGN-IN`** — a session through a staff card is opened only with the secret of a phone registered for the operator, the secret of an active card of the same operator, and the card's PIN or, once, its start code with a new PIN; wrong tries are counted under a lock (5 PINs in a row: 15 minutes; 10 in a row or 20 in 30 days since the PIN was first set: locked; 5 for a start code), and nothing is counted without a registered phone; card, phone, PIN and role are checked again under the locks before a token is returned; the PIN is stored only as bcrypt over its HMAC with the card's secret, which the database does not hold; a card session lasts 16 hours at most and its access tokens 15 minutes, and the access token hook refuses a new one when the session has ended, the card or phone is gone, or driver here is no longer the person's only staff role; every other session passes this check as before (for drivers without an email address see `P-CARD-ONLY-DRIVER`). Symptom: `x-authentication-bypass`. Tier: security-critical. *(documented, README "Signing in with a staff card"; `supabase/migrations/20270227100000_card_sign_in.sql` comment "one refusal more")*. Voided by: a deployment without the access token hook (`R-HOOK-ON`; the function then ends the session and returns no token); whoever has phone, card and PIN is the driver to the server (`D-STAFF-CARD-PIN-GUESS`). Search: `grep -n "v_wrong" supabase/migrations/20270227100000_card_sign_in.sql` — the lock after too many at `supabase/migrations/20270227100000_card_sign_in.sql:163`, the second check at `supabase/migrations/20270227100000_card_sign_in.sql:245`, the hook's refusal at `supabase/migrations/20270302100000_card_only_drivers.sql:400`; the check that the token is short at `supabase/functions/card-sign-in/handler.ts:288`; `supabase/tests/85_card_sign_in_test.sql`.
- **`P-CARD-SESSION-CONTAINED`** — a card session (a row in `private.card_session`) and its Auth session end together, in one transaction, with a new card or start code, a cancelled card, a removed phone, a role elsewhere, a support, app review or bus account, leaving or becoming owner or editor, and at the latest with the first hourly job after its end time; the row stays while Auth has the session; while the person has one, and for 10 minutes after, no passkey is added or deleted, no password or phone number set, no second factor added and no confirmed one changed or removed for them (renaming a passkey or factor is not blocked); an access token that was already issued stays valid until it expires, at most 15 minutes; only `edge-card-sign-in` opens a card session (`P-CARD-SIGN-IN`). Signing in another way and deleting the account keep working. Symptom: `x-authentication-bypass`. Tier: security-critical. *(documented, README "Staff cards"; `supabase/migrations/20270226100000_staff_cards.sql` comment "A card session cannot give itself another way in")*. Voided by: a `private.card_session` row deleted by hand while Auth still has its session, which then counts as a normal one; switching on manual linking of sign-ins or Auth's OAuth server (both off in `supabase/config.toml`), which the guards do not cover; a version of Supabase Auth that stores a credential in another table (`D-CARD-SESSION-RECOVERY-CODES`); an hourly job that does not run (`R-PLATFORM-SETTINGS`), for the end time only. Search: `grep -n "create trigger" supabase/migrations/20270226100000_staff_cards.sql` — the Auth session deleted at `supabase/migrations/20270226100000_staff_cards.sql:219`, the 10 minutes at `supabase/migrations/20270226100000_staff_cards.sql:450`, the passkey guard at `supabase/migrations/20270226100000_staff_cards.sql:472`; `supabase/tests/84_staff_cards_test.sql`.
- **`P-CARD-ONLY-DRIVER`** — a driver without an email address is added only by an owner of the operator (not an editor, not support), by name; the account has no password, no phone number and, except while it is made and while a card sign-in runs, no address; the made-up address of those moments is random, at a domain that receives nothing, in no answer or token of this server, and no function sends mail to it; the access token hook gives such an account a token only for a card session or within a minute of a card sign-in that passed phone, card and PIN or start code; the database refuses a password, a phone number or another address on it, and any role but driver at the operator that added it; the role, the card and its sessions end at once when the person leaves, and the account is deleted by an hourly job once no shift, checklist record or entry of the staff card log refers to it, at the earliest a day after it was made. Symptom: `x-authentication-bypass`, `info-leak`. Tier: security-critical. *(documented, README "Drivers without an email address"; `supabase/migrations/20270302100000_card_only_drivers.sql` header "What keeps every other way in closed")*. Voided by: a deployment without the access token hook (`R-HOOK-ON`); an owner who adds a driver and makes the card can sign in as that driver (`D-STAFF-CARD-MAKER-KNOWS`); Supabase Auth's own answers to another phone of the same driver during a sign-in (`D-CARD-ONLY-ADDRESS-SEEN`). Search: `grep -n "card_only" supabase/migrations/20270302100000_card_only_drivers.sql` — the owner check at `supabase/migrations/20270302100000_card_only_drivers.sql:141`, the address taken away at `supabase/migrations/20270302100000_card_only_drivers.sql:204`, the guard on the account at `supabase/migrations/20270302100000_card_only_drivers.sql:113`, the guard on roles at `supabase/migrations/20270302100000_card_only_drivers.sql:89`, the hook's refusal at `supabase/migrations/20270302100000_card_only_drivers.sql:415`, the deletion at `supabase/migrations/20270302100000_card_only_drivers.sql:684`; the address lent at `supabase/functions/card-sign-in/handler.ts:270`; `supabase/tests/88_card_only_drivers_test.sql`.
- **`P-SIGNUP-GATED`** — self-service sign-up adds accounts and operators only through its gates: it is off until `private.signup_setting.enabled` is set by SQL (both functions answer `403 sign_up_closed`); every request to `sign-up-account` and `create-operator` needs a Turnstile token that siteverify accepts for that function's own widget action (`sign-up` or `create-operator`) and, with `TURNSTILE_HOSTNAMES` set, for one of those hosts, and without a Turnstile secret both functions refuse with `503` unless `SIGNUP_CAPTCHA=off`; new accounts are capped per installation (100) and per client address (5, when `SIGNUP_CLIENT_IP_HEADER` names the proxy's header), new operators per installation (20), each per rolling 24 hours and counted under a lock; `create-operator` acts only for a confirmed, non-anonymous account that is staff of no operator and has no earlier sign-up (one operator per account, also after it left or deleted the operator), makes the caller the new operator's only owner with the plan in `signup_setting.plan` and a random `op-` slug, and flags for review, without refusing, a sign-up whose normalised address (`same_person`) or company domain (`same_email_domain`) signed up before; the SQL functions behind both steps run only as the service role; and the custom access token hook is not relaxed for sign-up: `sign-up-account` creates the account already confirmed through the Auth admin API and sends nothing, so the person's first session still comes from an email code, and password sign-in stays refused (`P-PASSWORD-SIGNIN-REVIEW-ONLY`). Symptom: `integrity-bypass`, `x-resource-exhaustion`. Tier: security-critical. *(documented, README "Self-service sign-up"; `supabase/migrations/20270203100000_self_service_signup.sql` header: "The access token hook is not relaxed (server#195)"; `supabase/migrations/20270205100000_signup_hardening.sql` header)*; off by default with plan `demo`, repeats flagged rather than refused, and the client address taken only from a configured trusted header *(maintainer, 2026-12)*. Voided by: `SIGNUP_CAPTCHA=off` without a secret (no CAPTCHA) and an unset `TURNSTILE_HOSTNAMES` (no hostname check), §1.6; an unset `SIGNUP_CLIENT_IP_HEADER` (no per-client cap) or one that names a header the client controls (`R-SIGNUP-CLIENT-IP-HEADER`); a new `hash_key`, which starts the per-client counts and the same-person check afresh; a later migration that grants the sign-up functions to `anon` or `authenticated` or relaxes the hook. Search: `grep -n "grant execute\|raise exception" supabase/migrations/20270205100000_signup_hardening.sql` — the off switch at `supabase/migrations/20270203100000_self_service_signup.sql:42`; the caps at `supabase/migrations/20270205100000_signup_hardening.sql:133` and `supabase/migrations/20270205100000_signup_hardening.sql:136`; one operator per account at `supabase/migrations/20270205100000_signup_hardening.sql:223`; the same-person flag at `supabase/migrations/20270205100000_signup_hardening.sql:236`; the owner role at `supabase/migrations/20270205100000_signup_hardening.sql:254`; the grant at `supabase/migrations/20270205100000_signup_hardening.sql:264`; the action check at `supabase/functions/_shared/turnstile.ts:56`; the account check of `create-operator` at `supabase/functions/create-operator/index.ts:22`; `supabase/tests/65_self_service_signup_test.sql`, `supabase/tests/67_signup_hardening_test.sql`.
- **`P-SIGNUP-NO-ACCOUNT-ORACLE`** — `sign-up-account` does not tell whether an address already has an account: it answers `{ "status": "ok" }` either way (an existing account is left alone; only an unconfirmed account without a password, a role or anything else is confirmed), every request that passes the checks is counted against the caps whether or not the address had an account, every answer takes a whole number of 2-second steps (`MIN_ANSWER_MS`), it sends no email, and neither sign-up function logs an email address. Symptom: `info-leak`. Tier: security-critical. *(documented, `supabase/functions/sign-up-account/handler.ts` header: "same whether or not the address had an account"; README "Self-service sign-up")*. Voided by: what Supabase Auth's own endpoints (the email-code request) reveal about an address, which this property does not cover (§1.9); a dependency call that alone takes longer than a 2-second step for one case. Search: `grep -n "MIN_ANSWER_MS" supabase/functions/sign-up-account/handler.ts` — the step at `supabase/functions/sign-up-account/handler.ts:94`, the existing-account branch at `supabase/functions/sign-up-account/handler.ts:124`; `supabase/functions/sign-up-account/handler_test.ts`.
- **`P-AUTH-EMAIL-SIGNED`** — with Supabase Auth's Send Email hook on, `send-auth-email` sends email only for a call signed with `SEND_EMAIL_HOOK_SECRET` (Standard Webhooks: a `v1` HMAC-SHA256 over `id.timestamp.body`, checked with `crypto.subtle.verify`, which compares in constant time, before the body is parsed) whose timestamp is within 5 minutes; any other call gets `401`, and without the secret or the `SMTP_*` settings every call gets `500`, and nothing is sent; a signed call sends exactly one email, only to the payload's `user.email`, and only the sign-in code (`magiclink`, `signup`) or the invitation (`invite`) from the repository's own templates and subjects, every other kind refused with `400`; payload values (the code, the address, Office's address from `OFFICE_URL`, the operator name from `invited_to_ja`/`invited_to_en`) are HTML-escaped in the HTML part, and a template action the renderer does not know throws instead of being sent; mail leaves only over TLS to the `SMTP_*` server; the function logs only the email kind and SMTP error codes, never an address, a code, a name or the server's reply. Symptom: `x-authentication-bypass`, `info-leak`. Tier: security-critical. *(documented, `supabase/functions/send-auth-email/index.ts` comment "No addresses, codes or names in logs"; `supabase/functions/send-auth-email/render.ts` header; `supabase/functions/send-auth-email/handler.ts` header: "calls without a valid signature, or older or newer than 5 minutes, are refused"; README "Staff sign-in email", "Auth emails with a plain-text part")*. Voided by: a leaked `SEND_EMAIL_HOOK_SECRET` (or the service role or project admin, who can read or set it): its holder can make the function send the sign-in or invitation email to any address, with a code string and metadata values of its choice, though not another template, subject or sender; `SMTP_*` secrets that name a server that is not the operator's, which then receives every code; a replay of a captured signed call within its 5 minutes (`D-AUTH-EMAIL-REPLAY`). Search: `grep -n "verifySignature\|MAX_AGE_SECONDS\|KINDS" supabase/functions/send-auth-email/handler.ts` — the age check at `supabase/functions/send-auth-email/handler.ts:79`, the signature check at `supabase/functions/send-auth-email/handler.ts:89`, the closed set of kinds at `supabase/functions/send-auth-email/handler.ts:96`, the one recipient at `supabase/functions/send-auth-email/handler.ts:145`, the codes-only log at `supabase/functions/send-auth-email/handler.ts:165`; the escaping at `supabase/functions/send-auth-email/render.ts:24`; `supabase/functions/send-auth-email/handler_test.ts`, `supabase/functions/send-auth-email/render_test.ts`, `supabase/functions/send-auth-email/templates_test.ts`.
- **`P-PUSH-NO-POSITIONS`** — push messages carry IDs, kind, times, an ETA and a text with route and stop names the rider already follows, never a position; an alert goes only to a device that may still see the route or trip, checked again before each send. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Push message format": "No positions: only IDs, times and names the rider already follows."; "Sending")*. Voided by: nothing.
- **`P-CREW-PUSH-CONTAINED`** — a push to the crew says only what kind of news there is (a notice from the office came, a shift is coming up, planned shifts changed), never a notice's text, a time, a name, a bus or a route; it goes only to push targets of sign-ins that still exist (a staff card's session: not ended or over) of people who are staff of the operator and whom the news is for (may read the notice; the shift is or was theirs), never to someone on an open shift; a push target belongs to one Auth session, so whoever signs in next on a shared phone does not get the pushes of the one before, and the next registration of the same target takes it over. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Crew pushes": "never what it says"; README "Notices from the office to the crew")*. Voided by: nothing. A phone that signed out without a connection can still get one that says a notice came, until it has given its target up at FCM; the daily purge deletes the target 90 days after the sign-in was last used (server#460).
- **`P-OWN-PLAN-ONLY`** — through `my_planned_shifts` a crew member reads only their own planned shifts and what changed in them; when a shift was given to somebody else they see that it is gone, not who has it now. They can mark only their own changes as seen, and only they see which pushes they switched off, not the office. Symptom: `info-leak`. Tier: security-critical. *(documented, README "Shift reminder and plan changes"; `supabase/tests/93_shift_pushes_test.sql`)*. Voided by: nothing. Owners and editors read and write every planned shift of their operator, as before.
- **`P-LATE-MESSAGE-TEMPLATE`** — what the crew sends to riders is built by the database from a number of minutes and a reason from a closed set, in ja and en, never from text of the client; only the crew of the open shift on the trip's bus can send it, only while the operator allows it; whoever can see the trip can read it, only riders who wait for the trip are pushed it, and the post does not say who sent it (`late_message`, for the office, the sender and the crew of the trip, does). Symptom: `integrity-bypass`, `info-leak`. Tier: security-critical. *(documented, README "Telling riders about a delay": "there is no free text")*. Voided by: nothing found. Search: `grep -n "send_late_message" supabase/migrations/*.sql` — its parameters are two ids, the minutes and the reason; no text.
- **`P-SHIFT-NOTES-CREW-ONLY`** — notes from the crew to the office (`shift_note`), which may name children, are read only by real owners and editors of the operator and, while they are staff, by their author, the driver of that shift and the assistants who joined it with the code on the driver's phone: not by support, other drivers, an assistant who joined by picking the bus or was taken off the shift (they read only what they wrote), riders or the public; they are in no push, no log and no live message, and go with the shift after the operator's retention. Symptom: `info-leak`, `x-data-retained`. Tier: security-critical. *(documented, README "Notes from the crew to the office", "Joining a shift as an assistant"; `supabase/migrations/20270304150000_shift_notes.sql` header)*. Voided by: a driver who shows the code to someone (that is what it is for).
- **`P-CHECKLIST-PHOTOS`** — photos in checklist answers, which may show children, faces and number plates, are in a private bucket and are read only by real owners and editors of the operator and by the person who did the check, while they are staff: not by support, the rest of the crew, other drivers, bus screens, riders or the public. A file is added only for a photo that a check announced, by the person who did that check or the bus screen it was answered on, once and within 7 days after the check arrived; a check that names an ID which a photo or a file still has does not get it. The database deletes the photo's row 90 days after the check (in the alcohol check with its record, after one year), and with its record (which can go earlier, by the operator's retention) or operator; from then on nobody can read the file, and the next daily call of `delete-checklist-photos` deletes it. Symptom: `info-leak`, `x-data-retained`. Tier: security-critical. *(documented, README "Photos in checklists"; `supabase/migrations/20270313100000_checklist_photos.sql` header)*. Voided by: `SUPABASE_URL` not set in the Engine, or the Edge Function not deployed: then nobody can read the old files, but they stay in Storage. A signed link that was made works until it expires, for whoever has it (`D-CHECKLIST-PHOTO-CONTENT`).
- **`P-LOGS-NO-POSITIONS`** — the Engine's logs never hold coordinates or request paths, and its alert logs never hold push targets or access tokens; device IDs appear only at `LOG_LEVEL=debug` and only for known devices. Symptom: `info-leak`. Tier: security-critical. *(documented, deploy/README.md "Logs and status": "The engine never logs coordinates or request paths"; engine/README.md "Arrival alerts": "never push targets, access tokens or positions")*. Voided by: `LOG_LEVEL=debug` for device IDs (§1.6); error messages of the database driver and other dependencies are logged as they come (`engine/src/log.ts` `errorMessage`), and the project does not promise what they contain. Search: `grep -rn "log\.\(debug\|info\|warn\|error\)(" engine/src` and check the fields of each call.
- **`P-RETENTION`** — the database deletes these on a schedule: raw positions after 48 hours (hourly), the catalog change log (`catalog_change`, ids of changed catalog rows, no personal data) after 7 days (hourly), alert deliveries, follow notices, vehicle and boarding events after 30 days, rider devices and their anonymous accounts after 90 days without activity, crew push targets of sign-ins that ended or were not used for 90 days, changes of a person's planned shifts they have not seen by the daily purge after the shift is over, pushes about planned shifts 7 days after they are of no more use, one-time follows two days after their date, live-trip follows after the trip, the shift log with the crew's notes, late messages to riders with their posts, and notices from the office, after the operator's retention (30–1830 days, default 365), trip tracks after the operator's trip track retention (30–1830 days, default 180), stop events of completed and cancelled trips 30 days after the trip ended, pg_cron's run log after 14 days, alcohol-check records after one year, checklist photos after 90 days (`P-CHECKLIST-PHOTOS`); `sign-up-account`'s request log (`private.signup_account_log`: the time and an HMAC of the client address, no email) after a day (hourly job `buspilot-purge-signup-account-log`); the outbox of emails about support access (`private.support_mail`: the owner's account ID and the state, no address) after 7 days (daily job `buspilot-purge-support-mails`); of keys of the public API, the outbox of emails (`private.api_key_mail`, no address) after 7 days, the log with the name of who did something, as it was then and also after their account is deleted, the requests per day and ended keys after one year, and the hashes and first answers of requests that made a notice after 24 hours (daily job `buspilot-purge-api-keys`); the outbox of emails about timetables that end soon (`private.timetable_end_mail`, no address) after 7 days, and which owner was told of which last day (`private.timetable_end_told`) two days after that day (daily job `buspilot-purge-timetable-end-mails`); timetable drafts (the timetable, and the account ID of who made, applied or closed it): open ones 30 days after their last change, discarded and taken back ones after 30 days, applied ones a year after their first day (daily job `buspilot-purge-timetable-drafts`); expired shared phone codes (a phone's name and who made the code) within an hour (hourly job `buspilot-purge-shared-phone-codes`); of the log of staff cards and shared phones (`private.staff_card_event`), wrong tries, waits and locks after 30 days and the rest after one year, and ended card sessions (`private.card_session`) from 24 hours after their end (hourly job `buspilot-purge-staff-cards`); accounts of drivers without an email address once they have no role and no shift, checklist record or entry of the staff card log refers to them, at the earliest a day after they were made (hourly job `buspilot-purge-card-only-accounts`); that log of staff cards keeps the name of who did something, as it was then, also after their account is deleted. Coordinates in `vehicle_state` are cleared by the Engine's tick, not by the database. Not deleted by time: `trip_instance`, stop events of trips that are not finished, `route_recording` (which drive recorded which pattern; the track itself is the trip's) until its pattern or trip is deleted, scan counts, sign-up records (`private.operator_signup`: email domain, an HMAC of the normalised address, the referral code) until the person's account is deleted, shared phones (name, who made the code) until they are removed or the operator is deleted, staff cards (number, hashes, last use) until they are replaced or cancelled or the role ends. Symptom: `x-data-retained`. Tier: security-critical. *(documented, README "Follows", "Live trips", "Notices from the office to the crew"; deploy/README.md "Positions in the database"; `supabase/migrations/20261123111634_retention.sql` header table; README "Self-service sign-up": "an hourly job deletes it after a day")*. Voided by: a pg_cron job that is not running on the hosted project (§1.13 `R-PLATFORM-SETTINGS`).
- **`P-INPUT-SIZE`** — writes through the Data API and the RPCs (and the service role's) meet size limits in the database: text columns and each language of a name have a maximum length, a name has at most 10 languages, jsonb lists (checklist choices) a maximum length; a device has at most 100 follows, a follow 50 routes, a pattern 500 stops, a live trip 200 planned stops and 50 audiences, a checklist 100 items; rows the apps create per operator are capped in total (catalogue data) or per local day (posts, invite codes, live trips, route recordings, planned shifts, timetable drafts) in `private.operator_row_limit` (server#135); `trigger_value` is 1–120 minutes or 1–50 stops. A write over a size is refused with `23514` (constraint `<table>_<column>_size`), over a count with `54000` and hint `limit:<key>:<n>`; an RPC that saves a list changes nothing then. Symptom: `x-resource-exhaustion`. Tier: correctness-only. *(documented, `supabase/migrations/20261223100000_input_limits.sql` and `20261227100000_operator_row_limits.sql` headers)*. Voided by: a migration that drops a constraint or trigger; the service role, the engine and GTFS imports are not limited by the per-operator counts (`D-INPUT-SIZE`).
- **`P-ALERT-AT-MOST-ONCE`** — each alert (follow, trip, stop pass, kind) is sent at most once, across resent positions, restarts and several Engine processes; an alert lost between its claim and its send is not sent again. Symptom: `wrong-output`. Tier: correctness-only. *(documented, engine/README.md "Exactly once": "that alert is lost rather than sent twice")*. Voided by: nothing.
- **`P-MIGRATIONS-FROM-MAIN`** — the hosted project's schema, policies, Edge Functions and Auth settings in `config.toml` are what `main` holds, applied by the Supabase GitHub integration on merge; `seed.sql` never runs there. Symptom: `wrong-output`. Tier: correctness-only. *(documented, README "Hosted project (demo)", "Deploys")*. Voided by: settings changed by hand in the dashboard (§1.6), and `config push` or `db push` run by hand, which the README forbids.
- **`P-IMAGE-SIGNED`** — with automatic updates, the host pulls an Engine image only if its signature names `.github/workflows/engine-image.yml` of `buspilot-org/server` on `refs/heads/main` as the signer (cosign, keyless: a short-lived certificate from Sigstore's public authority for the workflow's GitHub identity, recorded in Sigstore's transparency log), and then pulls exactly the digest it checked; an image without that signature is never pulled and the engine is not touched (server#97). Symptom: `integrity-bypass`. Tier: security-critical. *(documented, deploy/README.md "Signed images"; `deploy/engine-update.sh` header)*. Voided by: `ENGINE_VERIFY=off` (`deploy/engine-update.sh:51`) or another `ENGINE_SIGNER`, `ENGINE_SIGNER_REPOSITORY` or `ENGINE_SIGNER_REF` set on the host, manual updates (`docker compose up --build`), and a compromise of GitHub's OIDC issuer or Sigstore's authority. The check also requires the run's repository and ref, so making the workflow reusable (`workflow_call`) doesn't let a caller elsewhere sign. Search: `grep -n "VERIFY\|SIGNER" deploy/engine-update.sh`.
- **`P-ENGINE-AFTER-MIGRATIONS`** — with automatic updates, the host runs a published Engine image only after the migrations of its commit are live on the hosted project: the workflow moves the `main` tag only once the Supabase check run succeeded on the head of `main`, and the host's updater rolls back an image that does not become healthy within 180 s. Symptom: `wrong-output`. Tier: correctness-only. *(documented, `.github/workflows/engine-image.yml` header: "so the engine never starts before its schema"; deploy/README.md "Migrations first", "On the host", step 5)*. Voided by: `engine-update.sh pin` of an older or newer build, manual updates (`docker compose up --build`), and a manual run of the workflow on `main`, which publishes the same commit again.
- **`P-FEED-GUARDED`** — nothing but this project's own guards reads a downloaded feed until it has passed them: at most 50 MB zipped, 500 MB unzipped and 400 MB per entry, at most 200 entries, a compression ratio of at most 200 for entries over 1 MB, declared sizes enforced while inflating, no encryption, no ZIP64, no `..`, GTFS files at most one folder deep, each GTFS file once, UTF-8 only. The first read runs in a worker with a 640 MB heap. A file that fails is recorded as rejected and never stored or validated; one too big for the heap fails that feed for the run, with no version recorded. The validators then read it one at a time, each with a timeout, a memory limit (for MobilityData's, the Java heap) and capped console output (MobilityData's report files are read whole), and a tool that fails or prints no valid report counts as a tool failure, not as a verdict. One feed's failure does not stop the download, checks and import of the others; a feed whose timetable file cannot be built does hold back the next merged build for every operator, and the current build stays in use (engine/README.md "Timetable file"). Symptom: `x-resource-exhaustion`, `x-parser-confusion`. Tier: correctness-only. *(documented, gtfs/README.md "What it does", steps 3, 4 and 6; "Second source: ODPT")*. Voided by: larger limits passed in code (`gtfs/src/zip.ts:24`), `GTFS_TOOL_TIMEOUT_S` and `GTFS_TOOL_MEMORY_MB` (§1.6); where `ulimit -v` is not supported (macOS, development) gtfs-jp-kit runs without a memory limit. Search: `grep -rn "defaultZipLimits\|maxDownloadBytes\|maxOldGenerationSizeMb" gtfs/src`.
- **`P-PUBLISHER-LIVE-GUARDED`** — a publisher's live data address and the file behind it can't be used against the Engine or its network, and change nothing but what is shown and alerted for that feed's own routes (delays and cancellations also move its timetable alerts, notices never do): https on the standard port only, no redirects, no credentials in the address, and only public addresses, checked on the address the connection really goes to; at most 5 MB and 10 s, no compression, at most 300,000 messages, 20,000 trips or vehicles, 2,000 notices, 10,000 routes or trips and 1,000 stops named in them looked up; per host one request at a time for live files and one for notices, four and two in all, each live file at most every 20 s, notices every 5 minutes or when a new timetable file opens. A file that can't be read is dropped as a whole. Ids are looked up in the feed's own timetable only, so a feed can't speak about another's routes. Notices are plain text with a limited length, links only https to a host name of the internet, at most 10 per route or stop, and they end with the period they name; they are never sent as a push. Nothing is stored. A feed is asked only while somebody looks at one of its routes or an alert may be due, so its publisher can tell that somebody does, not who. Symptom: `info-leak`, `x-resource-exhaustion`, `wrong-output`. Tier: security-critical. *(documented, engine/README.md "Live data of publishers"; `engine/test/unit/publisher-rt-fetch.test.ts`, `engine/test/unit/publisher-rt-read.test.ts`, `engine/test/unit/publisher-rt-notices.test.ts`)*.
- **`P-FEED-CONTAINED`** — whatever a feed or a repository's listing contains, it changes no data of an operator that works in Office and no imported data of another feed, only what is its own: the feed's source and version rows, the one read-only operator made for it, its own timetable, its public codes, and the follows on its own stops, routes and trips. It never writes to an operator that works in Office (the import refuses an operator whose source is no longer `import`) and never chooses a bucket key or a file path outside its own (ids must match an allowlist); names and ids reach the database as parameters. An imported operator has no staff. A feed's key is set once and never changes, and no two feeds share one (a feed whose key another one already has is held until someone looks at it), so a later file cannot take over another feed's follows. Symptom: `integrity-bypass`. Tier: security-critical. *(documented, gtfs/README.md "Import": "Each feed gets **one read-only operator**"; `supabase/migrations/20270103100000_gtfs_feed_key.sql` header)*. Voided by: nothing a feed can switch; an operator whose `source` is set back to `import` by hand would be written again (the check at `gtfs/src/apply.ts:88`). Search: `grep -rn "insert into\|update public\|delete from\|unsafe(" gtfs/src`.
- **`P-ODPT-OPEN-ONLY`** — the service imports only the ODPT datasets listed in `sources.json`, only with the licence CC BY 4.0, CC0 1.0 or ODPT Basic License, and only from the address that needs no key; a list with another licence stops the service at start. A feed under the Basic License is `restricted` (`gtfs_source.access`, server#217): it stays out of the public area files, and the database refuses an ODPT feed marked open under any but the first two licences. Symptom: `wrong-output`. Tier: correctness-only. *(documented, gtfs/README.md "Second source: ODPT", "The sources' terms": "we import only CC BY 4.0 and CC0 1.0 datasets so far")*. Voided by: a change to `gtfs/src/config.ts:143` or a wrong licence written into `sources.json`, both by merging only. The licence of a gtfs-data.jp feed is what the repository lists; feeds with doubtful terms are excluded by hand.
- **`P-TIMETABLE-FILE-CHECKED`** — the Engine uses a timetable or area file only when its size and SHA-256 are those in the manifest, and a timetable file only when its schema version fits and SQLite's `quick_check` passes; it opens it read-only and without extensions. A file that fails is dropped and the current one stays in use, and a download is stopped once it is larger than the manifest says (`engine/src/timetables/source.ts:43`), so a cut, half-written or damaged build never reaches riders. Symptom: `bad-data-accepted`. Tier: correctness-only. *(documented, engine/README.md "Timetable file": "A build that fails a check is not used; the current one stays"; "Area files")*. Voided by: nothing in the settings; whoever can write the bucket also writes the hashes, so this proves an intact file, not its author (`D-BUCKET-WRITER-DECIDES`); the checks are at `engine/src/timetables/file.ts:186` and `engine/src/timetables/areas.ts:247`.
- **`P-VALIDATORS-CONTAINED`** — a feed that takes over gtfs-jp-kit or MobilityData's validator reaches neither a network nor the service's credentials: both run in a container of their own, without a network, an env file or a volume but the folder of one Unix socket (`deploy/compose.yaml:104`; in the daily job `.github/workflows/gtfs-daily.yml:73`), with no capabilities and a read-only file system. The service sends one feed at a time over the socket, with a time limit, and reads only the known fields of the answer, with limits (`gtfs/src/validate.ts:281`); an answer it cannot read, or no container, is a failed check, never a clean one and never a run beside the credentials (`gtfs/src/validate.ts:221`). After each feed the container ends what a validator left running and empties the folders it could write to, and it starts again when it cannot (`gtfs/src/validator.ts:84`). Symptom: `info-leak`, `integrity-bypass`. Tier: security-critical. *(documented, gtfs/README.md "The validators' container")*. Voided by: a service started with `GTFS_VALIDATOR_SOCKET` empty or outside the image (development; `gtfs/src/config.ts:249`), a network, env file or volume added to `gtfs-validator` in `compose.override.yaml`, or a hole in the host's kernel or container runtime. The verdict itself is not covered (`D-VALIDATOR-VERDICT`).
- **`P-IMPORT-ONE-AT-A-TIME`** — of two imports on one database (the host's daily run, the daily job, `check` or `apply` by hand) only one works: each takes a lock in the database before it changes anything (`gtfs/src/lock.ts:94`) and keeps it to the end, and one that finds it taken changes nothing, logs that another is running and does not count as a success. The lock ends with the run's database connection, at the latest after 5 minutes without a sign of life, so a run that crashed blocks no later one. A run asks for its lock again before each feed, and before it uploads the merged build, ends follows, deletes old builds or writes the manifest; without it, it stops, so it finishes at most the feed or the step it is at. The merged build has its content's hash in its key, so no run changes the file another run's manifest names. Symptom: `bad-data-accepted`. Tier: correctness-only. *(documented, gtfs/README.md "One import at a time")*. Voided by: imports that share a bucket but not the database, a gtfs service from before server#400 beside a newer one (`R-GTFS-ONE-RUN`), or a lock lost in the moment between the last question and the write; the lock is taken at `gtfs/src/main.ts:54` and asked for at `gtfs/src/check.ts:278`, `gtfs/src/odpt.ts:228` and `gtfs/src/timetables.ts:229`.
- **`P-AREA-FILES-PUBLIC-DATA`** — the area files and their catalogue, which anyone can download, hold only imported timetables that are public and marked open: never a feed only for signed-in clients (server#217), an operator that works in Office (those are in the listed files only, `P-LISTED-AREAS-BY-CHOICE`), an invite-only or private route, rider data or a vehicle position; nothing in a request depends on the rider. Symptom: `info-leak`. Tier: security-critical. *(documented, docs/area-files.md "In short": "Never invite-only or private routes, rider data or vehicle positions"; engine/README.md "Area files")*. Voided by: a change to what the build reads; a change of an imported operator's visibility reaches the files with the next build only (`D-IMPORTED-CHANGE-NEXT-BUILD`), and so does a feed that becomes restricted, whose old public files caches may keep for up to a year; a gtfs service from before server#217, which doesn't know the access, read by an Engine that still takes schema 5 or 6 (a later one refuses its builds, but serves area files such an Engine stored). The visibility is checked at `gtfs/src/areas/rows.ts:258`, the access at `gtfs/src/areas/rows.ts:197`.
- **`P-LISTED-AREAS-BY-CHOICE`** — the listed area files and their catalogue, which anyone can download, hold only active public routes of Office operators whose owner switched on "listed in search", without the routes left out (server#113), and the stops, calendars and trips of those routes: never anything of an unlisted, invite-only, inactive or left-out route, rider data or a vehicle position. A withdrawn route is gone from the server with the next load of the catalog versions (within seconds), without a grace period; the files are not served when those are too old or a known change could not be read for a minute. A notification lost while the connection stays up delays a withdrawal by up to `LIVE_SLOW_RELOAD_SECONDS`. Symptom: `info-leak`. Tier: security-critical. *(documented, engine/README.md "Listed Office operators"; docs/area-files.md "Listed files")*. Voided by: a change to `private.search_scope()` or a query in `engine/src/store/listed.ts` that doesn't start from it; a cache in front of the Engine that ignores `no-cache`. Copies on phones and with others who downloaded a file stay.
- **`P-READABLE-LINKS-BY-CHOICE`** — a readable link (`/v1/public/links/…`, server#71) leads to a route's or stop's short code only while an owner of that operator has readable links on, the name is approved and the route is public and active; off is the default, and only owners switch it on or choose the name. A name never goes to another operator, also not after a rename or when the operator is deleted, unless the team frees it by hand. The answer for a name nobody has, one that is off, waiting or taken back, and one of an operator without a public route is the same `404`. Symptom: `info-leak`, `integrity-bypass`. Tier: security-critical. *(documented, README "Readable links"; engine/README.md "Readable links")*. Voided by: an owner's own choice (`set_readable_links`, owners only at `supabase/migrations/20270309100000_readable_links.sql:228`; the name tells who runs the route); the team with SQL as `postgres`, which can free a name for another operator (`supabase/migrations/20270309100000_readable_links.sql:336`). Only approved names of operators with links on reach the Engine (`engine/src/store/live.ts:88`). A change reaches the Engine as for `P-PUBLIC-ONLY-BY-VISIBILITY`, and an answer may be cached for 30 seconds. `supabase/tests/93_readable_links_test.sql` and `engine/test/replay/live-api.test.ts` check both sides.
- **`P-FEED-PUBLIC-ROUTES-ONLY`** — an operator's published GTFS-JP file holds only active routes that are public, of an operator that works in Office and whose owner switched publishing on, and only the stops and trips of those routes; stops shared with a private route bring nothing of that route with them. The filter is one database function, `private.gtfs_export_scope()`, and every upload checks again, right before it starts, that all its routes are still public. Symptom: `info-leak`. Tier: security-critical. *(documented, gtfs/README.md "Export (publishing GTFS-JP)": "A school route can't get in, not even through a stop it shares."; `supabase/migrations/20270216100000_gtfs_publication.sql` header)*. Voided by: staff who set a route to `public` (`D-SCHOOL-PUBLIC-BY-CHOICE`); a migration that changes the function or `private.route_is_public`. The second check is at `gtfs/src/export/publish.ts:230`.
- **`P-FEED-WITHDRAWN`** — a stored feed file is removed when it shows a route that is no longer public or was deleted, when publishing is switched off or the plan no longer includes it, and when the operator is deleted: usually within seconds, at the next look a minute later if a notification or a deletion failed, and again at each look for two minutes after an upload or deletion without an answer. Symptom: `info-leak`. Tier: security-critical. *(documented, gtfs/README.md "Export (publishing GTFS-JP)", "How fast a file goes")*. That a file which stays longer is a vulnerability, while the service, the database and the storage work, is a ruling *(maintainer, 2026-12)*; an outage of one of them is not. Voided by: a gtfs service that does not run `publish` or `run` (the daily job on GitHub does not), a database or storage that cannot be reached, storage that applies a request later than two minutes after it was sent, another feeds bucket set while files are in the old one, and an edge cache in front of the bucket (`R-FEEDS-BUCKET`); the removal is at `gtfs/src/export/publish.ts:150`. `GTFS_PUBLISH=off` does not void it.

### Worked routing examples

Exported from the synthesized backtest and de-identified. Every closing row
carries its status; `VALID` takes none.

| Reported | Sink | Attacker needs | Symptom | Routes to | Licensed by |
| --- | --- | --- | --- | --- | --- |
| A rider at arrival-times level gets the bus position from the live API | `GET /v1/live/routes/:id` | a member account at `invited_eta` | `info-leak` | `VALID` | `P-POSITION-ONLY-ACTIVE-TRIP`, `P-LIVE-MIRRORS-RLS` |
| Anyone who knows a bus phone's ID can post fake positions for it | `POST /v1/positions` `id` | the device ID | `integrity-bypass` | `BY-DESIGN: property-disclaimed` **(closed)** | `D-POSITION-ID-IS-CREDENTIAL`, a stated limit (engine/README.md "Security") |
| `/v1/positions` answers `200` without any authentication | `POST /v1/positions` | nothing | `x-authentication-bypass` | `KNOWN-NON-FINDING` **(closed)** | `KNF-POSITIONS-200-FOR-UNKNOWN` |
| An editor can count how many devices follow each stop through `alert_delivery` | Data API `alert_delivery` | an editor account | `info-leak` | `BY-DESIGN: property-disclaimed` **(closed)** | `D-ALERT-DELIVERY-TO-EDITORS`, a maintainer ruling (2026-12) |

## 1.12 Security properties the project does *not* provide

Each disclaimer names its boundary, its tier (the worst impact of a report it
would close) and the basis it rests on: a stated limit, or the absence of a
statement. A disclaimer on absence never closes a security-critical report.

| ID | The project does not provide | Conditions / boundary | Tier | False friend? | Provenance |
| --- | --- | --- | --- | --- | --- |
| `D-JOB-LOG-MASKING` | complete hiding of the deployment in the gtfs daily job's public log: GitHub masks the secrets, the job masks the database host and user, the bucket and its endpoint, and the service hides the password and keys; an error that names a bare IP address, a database user named `postgres` or shorter than 4 characters, or a value the masks don't know, is shown | `gtfs-daily-job`. Basis: stated | security-critical | no | *(documented, gtfs/README.md "Running on GitHub Actions": "An error with a bare IP address is not masked")* |
| `D-MISSED-RUN-NOTICE` | a guaranteed alert for a missed gtfs daily run: the outside check runs once a day on Cloudflare's cron, may fail to ask GitHub (then it emails that instead) or to send its email (then it only logs), and is off until switched on | `outside-checks`. Basis: stated | correctness-only | no | *(documented, checks/README.md)* |
| `D-ENGINE-DOWN-NOTICE` | a guaranteed or immediate alert when the engine is down: the outside check asks `/healthz` every five minutes through Cloudflare and the tunnel, emails after two failures in a row (an outage shorter than one interval sends nothing, one of up to about ten minutes may not), sends no reminder while it stays down, may fail to send (then it tries again at the next check), cannot tell the engine from the tunnel or Cloudflare, and is off until switched on; the restart and memory emails (server#342) come only from healthy answers: memory that rises and kills the engine within three minutes sends no memory email, restart emails are at most one an hour (the held ones counted later), a host losing power also counts as an unclean end, and a kill the engine cannot see (the lifecycle file not writable) sends none | `outside-checks`. Basis: stated | correctness-only | no | *(documented, checks/README.md "Engine")* |
| `D-POSITION-ID-IS-CREDENTIAL` | authentication of position senders beyond the device ID: whoever holds a valid ID can send positions for that vehicle while it may send, and fake its trip progress, ETAs and alerts | `engine-positions`; a crew phone's ID works while its shift is open, and for a day after that for late positions (what they can change: `P-POSITION-SENDER-BOUND`), a fixed ID while the vehicle has sign-in off; IDs under 16 characters never work. Basis: stated ("a per-device token is possible later; not done yet") | security-critical | yes: the ID looks like a name and is a credential | *(documented, engine/README.md "Positions (OsmAnd)", "Security")* |
| `D-ENGINE-FULL-DB` | any protection of operator data against the Engine or its host: the Engine reads and writes every operator's rows with a role that bypasses RLS, so a compromise of the Engine, its `.env` or the host exposes all of it | `engine-*`, `deploy-host`; the live API's own checks (`P-LIVE-MIRRORS-RLS`) are what stand between the database and viewers. Basis: stated | security-critical | no | *(documented, engine/README.md "Running", `DATABASE_URL`: "A role that bypasses RLS (as the service role does)")* |
| `D-SCHOOL-PUBLIC-BY-CHOICE` | a rule that keeps school (or any) routes private: the server knows no kind of route; a route is public when staff set `public` on it or as the operator's default | `database`, `engine-live`; the default is `invited_eta`. Basis: stated | security-critical | yes: "school routes are never public" is a product promise kept by staff choices, not by the server | *(documented, README "Route visibility")* |
| `D-ALERT-DELIVERY-TO-EDITORS` | hiding follow activity from editors in `alert_delivery`: the policy "editors read alert deliveries" shows per follow the subscription id, trip, stop pass, kind and time, without the device | `database`, table `alert_delivery`; `subscription` and `device` stay hidden (`P-STAFF-NO-FOLLOWS`), so an editor learns follow activity per pseudonymous follow, not who follows. Basis: a maintainer ruling: accepted | correctness-only | no | *(maintainer, 2026-12)* |
| `D-PUBLIC-OPERATOR-DETAILS` | hiding an operator's settings from the public: `anon` reads every column of `operator` (plan, retention and shift settings) for an operator with an active public route | `database`, table `operator`. Basis: a maintainer ruling: accepted | correctness-only | no | *(maintainer, 2026-12)* |
| `D-ANON-ACCOUNTS-FREE` | limits per person: anonymous accounts cost nothing, so every limit counted per account (invite failures 10 per hour, 10 streams, 50 public routes, downloads of signed-in area files and shapes) can be multiplied by signing in again; only Supabase's per-IP sign-in limit and, for streams, the Engine's per-IP limit bound it; there is no CAPTCHA | `database`, `engine-live`. Basis: stated, and kept by maintainer ruling until CAPTCHA (buspilot-org/server#10) | security-critical | no | *(documented, engine/README.md "Running", `LIVE_STREAMS_PER_IP`: "Anonymous accounts cost nothing"; `supabase/migrations/20261123111632_invite_codes.sql` comment on the sign-in CAPTCHA; maintainer, 2026-12)* |
| `D-TOKEN-UNTIL-EXPIRY` | revocation of an access token before it expires: the Engine checks the signature and expiry, not whether the session was ended; a stream ends at the token's expiry | `engine-live`; access changes (memberships, roles) still apply within seconds. Basis: absence of a statement | correctness-only | no | *(documented, engine/README.md "Members": "an expired one answers `401`")* |
| `D-RATE-LIMITS` | limits on route, trip and stop polling and public `GET`s in the Engine (except readable links that lead nowhere, `D-READABLE-NAMES`, and the public API, `P-API-KEY-CHECKED`), limits that survive a restart or span several processes, per-IP limits that group IPv6 addresses for positions and scans, or buckets that a flood cannot reset (the bucket map keeps at most 100,000 keys and drops the oldest) | `engine-positions`, `engine-live`; public responses are cacheable at the edge for 5 s. Basis: stated (token buckets in memory), kept by maintainer ruling; the edge cache is an operator obligation (`R-EDGE-CACHE`) | correctness-only | no | *(documented, engine/README.md "Positions (OsmAnd)", "Rate limits (token buckets in memory)"; "Polling, caching and streams"; maintainer, 2026-12)*; in the code: the key cap at `engine/src/http/rate-limit.ts:27`, the /64 grouping, for streams, readable links and wrong API keys, at `engine/src/live/streams.ts:276` |
| `D-INPUT-SIZE` | limits on rows the service role, the engine and GTFS imports write, on columns only the service role writes, and on the total of data that piles up over months (posts, live trips: limited per day only); a count limit is exact under concurrent writes from the apps, not under the service role's | `database`; the Data API, Supabase's request limits and the free plan's database size are the outer bounds; a report that a large input crosses operators stays `VALID` under `P-TENANT-RLS`. Basis: a maintainer ruling; the capped fields moved to `P-INPUT-SIZE` (buspilot-org/server#98), the rows per operator too (buspilot-org/server#135) | security-critical | no | *(documented, `supabase/migrations/20261223100000_input_limits.sql` and `20261227100000_operator_row_limits.sql` headers; maintainer, 2026-12)* |
| `D-HEALTHZ-PUBLIC` | a private health endpoint: `/healthz` is public through the tunnel and shows database reachability, counters and the number of open streams | `engine-live`. Basis: stated | correctness-only | no | *(documented, engine/README.md "API" table)* |
| `D-CHANNEL-TOKEN-TTL` | ending a Centrifugo channel at once for a client that works against it: after losing access, a client that subscribes again with its unexpired token gets the channel's last publication and later ones, a little late, until it is unsubscribed again (before every publication on the channel and every 30 seconds), and can keep doing so until the token expires (`CENTRIFUGO_TOKEN_TTL_SECONDS`, 600 s by default) | `engine-live`, Centrifugo on. Basis: stated | security-critical | no | *(documented, engine/README.md "Route channels on Centrifugo": "the token's expiry ends it")* |
| `D-SCAN-COUNTS` | trustworthy scan counts: sheet IDs are printed in public, so anyone can add scans up to the limits | `engine-live`, `POST /v1/public/scans`. Basis: stated | correctness-only | no | *(documented, engine/README.md "Printed sheets": "counts are only trustworthy with `LIVE_CLIENT_IP_HEADER` set")* |
| `D-READABLE-NAMES` | keeping the names of readable links secret, or proof that an operator owns the name it chose: an operator needs an active public route to take a name, but keeps it when its routes become private later; the limit on guessing (200 links that lead nowhere at once per client IP or IPv6 /64, then one every 10 s) only slows a list down, needs `LIVE_CLIENT_IP_HEADER`, is in memory, and is shared by everyone behind one address, so one of them can block readable links there for a while (not short codes); an owner can learn that a name is not to be had and, as the list of kept-back names is public, that another operator took it (20 tries in 24 hours); the list of kept-back names knows only well-known companies and places, and the team can take a wrong name away | `engine-live`, `database`. Basis: stated | correctness-only | yes: a readable name looks like a checked one | *(documented, README "Readable links"; engine/README.md "Readable links")* |
| `D-SHIFT-OPEN-ORACLE` | hiding whether a phone ID has an open shift: `tracking_shift_open` answers true or false to anyone | `database`; phone IDs are 16–64 characters, 128 random bits in the crew app. Basis: stated | correctness-only | no | *(documented, `supabase/migrations/20261205100000_system_check.sql` header: "Reveals nothing else: no shift, vehicle or operator.")* |
| `D-PUSH-VIA-PLATFORMS` | keeping push text from Google and Apple: the route and stop names, times and IDs pass through FCM and APNs | `engine-alerts`. Basis: stated | correctness-only | no | *(documented, engine/README.md "Push message format")* |
| `D-HOST-HOLDS-EVERYTHING` | protection against the host: `.env` (database credentials, and the mail login when `SMTP_*` are set, which can send as `MAIL_FROM`), the FCM key and the tunnel credentials are files on the host; rotation is manual | `deploy-host`. Basis: stated | security-critical | no | *(documented, deploy/README.md "Settings"; engine/README.md "Firebase service account")* |
| `D-MERGE-IS-DEPLOY` | a gate between a merge and production: merging to `main` applies migrations, Edge Functions and Auth settings to the hosted project at once, and with automatic updates the Engine follows within minutes; the image workflow's checks run after the merge, not before; no check runs for the database | `release-path`. Basis: stated | security-critical | no | *(documented, README "Deploys": "Don't run `config push` or `db push` by hand; merging deploys"; deploy/README.md "The image", "Migrations first")* |
| `D-IMAGE-NOT-VERIFIED` | verification beyond the signer: the host checks who signed the image (`P-IMAGE-SIGNED`), not what went into it; whoever can push to `main` or change the image workflow there controls the Engine, as does a change to the Dockerfile's base image or dependencies; there is no build provenance attestation, and a rollback runs a local image without checking it again; a signature never expires, so whoever can write the package can point `main` or a sha tag at an older signed build, and the host takes it (a downgrade, which also bypasses `P-ENGINE-AFTER-MIGRATIONS`) | `release-path`, `deploy-host`. Basis: a maintainer ruling: a stated limit; signing since buspilot-org/server#97 | security-critical | no | *(maintainer, 2026-12)* |
| `D-DEMO-REVIEW-CODE` | a private demo operator: the rider app's review code is the seed's invite code, published in this repository, and exists on the demo project with no expiry or use limit, so anyone can join the demo operator's audience | `database`, the demo operator only. Basis: a maintainer ruling: the demo operator stays fictional (`R-DEMO-OPERATOR-FICTIONAL`) | correctness-only | no | *(maintainer, 2026-12)* |
| `D-SHARED-CAPACITY` | capacity reserved per operator: one operator's riders or staff can use up what all share (2000 Engine streams, the public API's 50 requests a second and its 2 requests about notices at once, Supabase's hourly email limit, 15 staff invitations per project and hour, the free plan's quotas) | every family. Basis: a maintainer ruling | correctness-only | no | *(maintainer, 2026-12)* |
| `D-DB-TLS-UNVERIFIED` | a claim that the Engine's connection to the session pooler is encrypted: it depends on the host's `DATABASE_URL`, which the maintainer has not checked yet | `engine-*`, `deploy-host`. Basis: a maintainer ruling | security-critical | no | *(maintainer, 2026-12)* |
| `D-CHECKLIST-PHOTO-CONTENT` | what a checklist photo holds, and who has a link to it: the server checks the declared type and the size, not the picture, so it does not know whether a client other than the crew app left the location in it, or whether it is a picture at all; whoever may read a photo chooses how long their signed link works (Office: one minute) and can pass the link or the picture on | `database`, Storage bucket `checklist-photos`; limited to staff of the operator (`P-CHECKLIST-PHOTOS`). Basis: stated | correctness-only | yes: a private bucket can look as if a link were bound to a person | *(documented, README "Photos in checklists": "the clients make short-lived signed links")* |
| `D-BUS-SCREEN-PICK-NOT-AUTHENTICATED` | authentication of the person on a bus screen: whoever uses the screen (or holds its session) can act in the name of anyone on today's crew of its bus, or of the driver of its open shift or of one that ended within a day (start and end the shift, answer its checklists, end its trips), with no PIN or second factor; the records then name the person picked, not who tapped, and `shift.bus_screen` marks shifts started there | `database`, the `bus_*` functions; limited to the screen's own bus and today's crew, for a start sent later the people planned on it that day (`P-BUS-SCREEN-OWN-BUS`); the screen stays signed in until revoked. Basis: a maintainer ruling: tap the name only, no PIN (buspilot-org/server#269) | security-critical | yes: a checklist or alcohol-check record from a bus screen looks as if the named person answered it | *(maintainer, 2026-12)* |
| `D-BUS-SCREEN-REVOKE-KEEPS-SHIFT` | ending the bus's open shift when its screen is revoked or replaced: the shift, its crew and its trips stay until the driver or an editor ends it, or the Engine ends it (when idle, after the last trip, or after 16 hours); it no longer tracks with the screen (`P-BUS-SCREEN-REVOKE-STOPS-TRACKING`) and tracks again only after the driver's phone or a newly connected screen takes it over; nothing offers to end it (buspilot-org/server#274) | `database`, `revoke_bus_screen`, `engine-positions`. Basis: a maintainer ruling (buspilot-org/server#274, 2026-12-16) | security-critical | yes: a disconnected screen's shift still shows as open, without tracking | *(maintainer, 2026-12)* |
| `D-SHARED-PHONE-NOT-PROOF` | proof of who holds a registered phone: the list shows the name staff typed, not the device; a copied secret cannot be told from the real phone; a phone stays registered and its secret valid, without an expiry, until an owner or editor (or support with open access) removes it, also after the person who made its code lost their role; registering and removing one shows in the log (`staff_card_log`), which says who made the code or removed the phone, not who holds it, and open codes are not listed or logged | `database`, `edge-register-shared-phone`; the phone alone gets no session and no data (`P-SHARED-PHONE-REGISTERED`). Basis: stated | security-critical | yes: a phone in the list looks like a phone the operator holds | *(documented, README "Shared phones": "The list does not prove who holds a phone")* |
| `D-SUPPORT-LOG-SCOPE` | a full account of what support did: the log names each change that a support account makes to the operator's own data (table, action, row id, changed columns; a row that moves to another operator is in the log of both), not what support read, not the old or new contents, and not who the person is beyond the account's id; a change that the server makes as a result, such as the stop events of a trip, may have no entry of its own: the log then shows only the change that caused it; what the team does with SQL or the service role is not in it | `database`, table `support_change`; who may read or change data at all is `P-SUPPORT-GRANT-ONLY`. Basis: stated | correctness-only | yes: a log of changes looks like a record of everything | *(documented, README "Support access (managed mode)": "not the contents", "writes by anyone else return at the start of the trigger")* |
| `D-SUPPORT-CREATIONS-STAY` | undoing what support made when a grant ends: it stays like any edit and keeps working until staff take it back, also an invite code or a bus phone ID that support has seen; what support read stays known, also a tracker's ID, which works until it is changed | `database`; the log shows that they were made (`D-SUPPORT-LOG-SCOPE`), and the grant's end takes away the editor's rights (`P-SUPPORT-GRANT-ONLY`). Basis: stated | security-critical | yes: ending access looks like taking everything back | *(documented, README "Support access (managed mode)": "what support created stays, like any edit")* |
| `D-API-KEY-NO-PERSON` | tying a key of the public API to a person: it goes on working when its maker leaves the staff, everybody who has its text is the same caller, and the log and the number of requests do not say who used it, from where or what was read | `database`; owners see who made a key and end it (`P-API-KEY-OWNERS-ONLY`); replace the keys of an owner who leaves and end the old ones at once. Basis: stated | security-critical | yes: a list with the maker's name looks like a personal key | *(documented, README "Keys of the public API": "A key belongs to the operator, not to a person")* |
| `D-API-BUS-FOLLOWED` | hiding from a key with `vehicles:read` which bus is which: its ID in the public API stays the same, so one bus can be followed for weeks; a public trip that is in the API and in the public GTFS-Realtime feed shows which ID the bus has in the feed that day, and so its other public trips of the day; whoever has a duty roster knows the driver of a trip, also without that permission; the name is free text, and where it is also painted on the bus it links to anything | `engine-live`; an owner chooses who gets `vehicles:read` and how vehicles are named (`R-API-KEY-CARE`). Basis: a maintainer ruling | security-critical | yes: an ID made for the API looks as if it hid the bus | *(maintainer, 2026-12)* |
| `D-API-ARRIVALS-TELL` | hiding where a bus is from a key without `positions:read`, or on a route that shows only arrival times: names of stops and times are shown on every covered route, a stop named after a family says where it lives, and whoever knows the stops knows from the arrivals about where the bus is; on a route with several audiences a key with `positions:read` gets the position although one of them may not see the map; whoever asks all day can keep a history of their own | `engine-live`; an owner chooses the routes and permissions of a key. Basis: a maintainer ruling | security-critical | yes: a route without a map looks as if it told nothing about the place | *(maintainer, 2026-12)* |
| `D-API-KEY-BEARER` | protection of a key of the public API that got into other hands: until it is ended, whoever has its text does what the key may do, from any address; one that is replaced and not ended at once goes on working for up to 7 days; what was read stays known, and the server cannot see where data goes from the customer's system | `engine-live`, `database`; an owner ends it, and it is refused as `P-API-KEY-CHECKED` says; owners see the last day it was used and the requests per day. Basis: stated | security-critical | yes: an ended key looks as if it had never been used by others | *(documented, README "Keys of the public API": "The old one ends at once or after 7 days"; engine/README.md "Public API")* |
| `D-API-NOTICE-UNCHECKED` | what a key writes in a notice being true, polite or safe: a text can be false or an insult, or carry a link or a phone number of a swindler, and riders see the operator as its sender, with no sign that a program wrote it; within the limits a key with `notices:publish` reaches every rider of its routes, and all members if it covers all routes, also with a push at night; false cancellations and delays of a public route can go into the operator's GTFS-Realtime alerts, and so to route search services; one faulty key can use up the limits of the operator's other keys, not of Office | `engine-live`, `database`; an owner chooses who gets `notices:publish`, and all owners are told; `notices:draft` leaves the release to a person; the limits (`P-API-NOTICE-LIMITS`); clients escape the text (`R-ESCAPE-STAFF-TEXT`). Basis: a maintainer ruling | security-critical | yes: a notice through the API looks like one a person has read | *(maintainer, 2026-12)* |
| `D-API-NOTICE-OUTLIVES-KEY` | taking back what a key wrote when the key ends: its notices stay until their end or until staff withdraw them, also those of a key that was in other hands | `database`; editors can see which posts a key made (`api_notice`). Basis: a maintainer ruling | security-critical | yes: ending a key looks as if it undid what the key did | *(maintainer, 2026-12)* |
| `D-MCP-ASSISTANT` | what an AI assistant does with the answers: it can report them wrongly or leave out how old they are; a text in a notice or a name can steer it, although each answer marks texts by others and most invisible characters are taken out; what it read goes to the company that runs it and may be kept there; and the server cannot tell an assistant from another program with the same key, nor which person asked it. A key with `notices:draft` can still make drafts through the public API, outside the tools | `engine-live`; an owner chooses the key and its permissions and ends it (`R-API-KEY-CARE`), the tools only read (`P-MCP-READ-ONLY`), a draft is released by a person. Basis: stated | security-critical | yes: marked texts look as if they could not mislead an assistant | *(documented, engine/README.md "AI assistants (MCP)": "An assistant can still be misled by a text")* |
| `D-STAFF-CARD-MAKER-KNOWS` | protection of a driver against the owner or editor who makes their card: that person sees the secret and the start code and could use both in the driver's name; after they left they can still hold the secret, which stays valid as long as the card, the start code until it is used or 7 days old, and a phone they registered (`D-SHARED-PHONE-NOT-PROOF`); only the notice to the driver (when mail is set up; never to a driver without an email address) and, for one year, the log say who made a card or start code; an owner can also add a driver by name who does not exist and use the card themself; the log names the driver for whatever is done with it | `database`, `edge-staff-card`; `edge-card-sign-in` accepts the card with its start code or PIN, on a registered phone. Basis: stated | security-critical | yes: an entry with a driver's name looks like proof that the driver did it | *(documented, README "Staff cards": "only the email and the log say who made it")* |
| `D-STAFF-CARD-PIN-GUESS` | protection against someone who has a registered phone and the card and guesses or has seen the PIN: 10 guesses in a row, or up to 19 in 30 days without a lock, and again after each new start code, which is about 1 in 1,000 and 1 in 500 for a random PIN and more for an obvious one; whoever knows the PIN is the driver to the server until it is changed; they can also lock the card on purpose, and the email code then still works | `database`, `edge-card-sign-in`; the tries show in the log with the phone (`P-CARD-SIGN-IN`). Basis: stated | security-critical | yes: a PIN looks like proof of the person | *(documented, README "Signing in with a staff card")* |
| `D-CARD-SIGN-IN-BURST` | room for many card sign-ins at once: Supabase Auth limits `/verify` per address, and where its limit header is set all card sign-ins count as the function's one address, so the 31st in quick succession gets `503 busy`, for every operator of the deployment (each also makes one refresh, limited in the same way); a higher setting refills faster but never allows more than 30 at the same moment | `edge-card-sign-in`, Supabase Auth's rate limits; no wrong try is counted. Basis: stated | correctness-only | no | *(documented, README "Limit on card sign-ins")* |
| `D-CARD-SESSION-RECOVERY-CODES` | blocking every kind of credential during a card session: Supabase Auth's recovery codes for second factors are not covered; they stand in for a second factor, not for the sign-in itself | `database`, Supabase Auth; passkeys, password, phone number and second factors are covered (`P-CARD-SESSION-CONTAINED`). Basis: stated | security-critical | no | *(documented, README "Staff cards": "Auth's recovery codes for second factors are not covered")* |
| `D-CARD-ONLY-ADDRESS-SEEN` | that the made-up address of a driver without an email address is never seen by any client: while a card sign-in runs, about a second, Supabase Auth's own answers (`/user`, a refresh) show it to another phone where the same driver is signed in | `database`, Supabase Auth; the phone that signs in does not get it, the token's `email` claim is empty, and the address receives no mail and opens nothing (`P-CARD-ONLY-DRIVER`). Basis: stated | correctness-only | no | *(documented, README "Drivers without an email address": "could see it from Auth")* |
| `D-SIGNUP-REPEATS-FLAGGED` | refusing a second operator to the same person: sign-up allows one operator per account; another account with the same mailbox under another spelling (Gmail dots, a `+tag`, `googlemail.com`) or at the same company domain gets its operator, flagged for the team's review (`review_reason`), and other mailboxes of the same person are not linked at all | `edge-create-operator`, `private.operator_signup`; Turnstile and the daily caps still apply. Basis: a maintainer ruling: flag, not refuse (buspilot-org/server#307) | correctness-only | yes: "one operator per person" holds per account, not per human | *(maintainer, 2026-12)* |
| `D-SIGNUP-CAPS-SHARED` | a fair share of the sign-up caps: they count for the whole installation, so one client (with many addresses, or several clients) can use up the day's 100 accounts or 20 operators and turn real sign-ups away with `429` until the 24 hours pass; without `SIGNUP_CLIENT_IP_HEADER` there is no per-client cap at all; the per-client cap is per address (per /64 for IPv6), so many people behind one mobile carrier address share it, and with two proxies in front the last `x-forwarded-for` entry is a proxy's, shared by everyone | `edge-sign-up-account`, `edge-create-operator`. Basis: stated | correctness-only | no | *(documented, README "Self-service sign-up": "for the whole installation"; "Unset (the default), the client's address is unknown: no per-client cap"; "many people behind one mobile carrier address share that cap")* |
| `D-SIGNUP-ACCOUNT-NOT-PROOF` | proof that an account made by sign-up belongs to whoever asked: `sign-up-account` creates an account, already confirmed, for any address that passes its checks, without contacting the address; only the email code at sign-in proves it | `edge-sign-up-account`; such an account has no role and no data, and a session for it needs the code sent to the address. Basis: stated | correctness-only | yes: a set `email_confirmed_at` looks like a verified address | *(documented, `supabase/migrations/20270203100000_self_service_signup.sql` header: "A confirmed account proves nothing about the address; the email code at sign-in does")* |
| `D-AUTH-EMAIL-REPLAY` | protection against a replayed hook call: `send-auth-email` keeps no record of `webhook-id`, so whoever captures a signed call can send it again within its 5 minutes and the same email (the same code, to the same address) goes out again | `edge-send-auth-email`; Auth calls the function over HTTPS, and a replay cannot change the address, the kind or the content. Basis: absence of a statement | correctness-only | no | *(documented, `supabase/functions/send-auth-email/handler.ts` header: "older or newer than 5 minutes, are refused")* |
| `D-AUTH-EMAIL-SMTP-DOWN` | email sign-in that survives an SMTP failure: with the Send Email hook on, every sign-in code and invitation goes through `send-auth-email` and the `SMTP_*` server; when that server fails, refuses or answers slower than Auth waits (about 5 seconds), or a secret is missing, nobody gets a code and nobody can sign in with email, and Auth does not fall back to its own mailer | `edge-send-auth-email`, Supabase Auth; devices already signed in keep their sessions; the undo is switching the hook off in the dashboard, after which Auth sends through its own SMTP settings again (HTML only). Basis: stated | correctness-only | no | *(documented, README "Staff sign-in email", "Auth emails with a plain-text part": "a failed send answers with an error that the person asking for the code sees"; README "Set by hand in the dashboard": "To undo it, disable the hook")* |
| `D-ALERT-DELIVERY-GUARANTEE` | that every alert arrives: at most once, not at least once | `engine-alerts`. Basis: stated | correctness-only | no | *(documented, engine/README.md "Sending", "Known limits")* |
| `D-FEED-CONTENT-AS-PUBLISHED` | that an imported timetable is true, complete or harmless as text: a publisher can list a false time, a wrong fare or boarding rule, a stop in the wrong place, or a name that is markup or an insult; the import checks form, not truth, and shows names as written. The same goes for its live data and its notices to riders (server#91): a false delay, an insult, or a link or a phone number of a swindler | `gtfs-service`, `engine-live`; clients escape the text (`R-ESCAPE-FEED-TEXT`), and a file whose trips or stops are dropped by more than a fifth is not imported. Basis: maintainer ruling | correctness-only | yes: "validated" reads like "correct" | *(maintainer, 2026-12)* |
| `D-VALIDATOR-VERDICT` | that the findings on a feed are true once the feed has taken over a validator: it can falsify its own result, and by staying in the validators' container those of later feeds until the container restarts, or make every check fail after a long wait | `gtfs-service`, `gtfs-export`; findings do not decide what is imported (the project's own guards do, in the service: `P-FEED-GUARDED`), but they do decide whether an operator's file is published; and a feed changes only its own operator (`P-FEED-CONTAINED`) | correctness-only | yes: "nothing stays between two feeds" holds for a feed that only leaves processes and files behind | *(documented, gtfs/README.md "The validators' container")* |
| `D-BUCKET-WRITER-DECIDES` | protection against someone who can write the private bucket: the manifest is not signed and its hashes sit next to the files, so a writer decides what the Engine answers for imported operators and what riders download as area files, and can make the Engine download a file of any size, by naming that size; the service does not check the hash of its own feed copies when it reads them again, so a writer also decides what it imports from them (names, the end of follows) | `gtfs-service`, `engine-live`, `engine-alerts`; operators that work in Office are not read from the bucket. Basis: maintainer ruling | security-critical | yes: a SHA-256 check looks like a check of the author | *(maintainer, 2026-12)* |
| `D-IMPORTED-CHANGE-NEXT-BUILD` | an immediate effect of changes in the database on imported operators: a revoked short code or a changed visibility or access (open or only for signed-in clients) reaches the live API and the area files only with the next timetable build, usually daily, later while a feed file fails to build | `engine-live`, `gtfs-service`; imported operators only, whose timetables are published data; a feed that becomes restricted stays in the public files until then, and in caches for up to a year (`R-RESTRICTED-FEEDS`). Basis: stated | correctness-only | yes: revoking a code of an Office operator works at once | *(documented, engine/README.md "Timetable file": "such a change can take up to a day")* |
| `D-FEED-COPIES-REMAIN` | taking back a published feed: whoever downloaded a file keeps it, also after a route turned private | `gtfs-export`. Basis: stated | security-critical | yes: removing the file looks like undoing the publication | *(documented, gtfs/README.md "Export (publishing GTFS-JP)": "Copies someone downloaded can't be taken back.")* |
| `D-FEED-IDENTITY-NOT-CHECKED` | proof of who is behind an operator's published feed: name, website, phone, contact email and corporate number are what the owner typed; only their format, and the number's check digit, are checked | `gtfs-export`, `database`. Basis: maintainer ruling | correctness-only | yes: a valid check digit is not proof of the company | *(maintainer, 2026-12)* |
| `D-HOST-TOOLS-PUBLIC` | hiding from the public that the host is behind: the issues Host tools opens name the commit the Engine runs, when it started and that a newer image is out; nor is a missed issue noticed (GitHub may skip the schedule) | `release-path`; `/healthz` already shows the commit to anyone (`D-HEALTHZ-PUBLIC`). Basis: maintainer ruling | correctness-only | no | *(maintainer, 2026-12)* |
| `D-OFFLINE-START-BELIEVED` | proof that a shift reported as started without signal happened as reported: the server believes the start time (within the last 7 days) and the reason, and records the shift without asking for a takeover, for start checks or about a failed alcohol check (it returns missing and failed checks to the app); the end time the driver, an owner or an editor sends is believed too, between the start and now (limits when it replaces an automatic end: the `end_shift` row); start checks sent later keep the phone's time, from an hour before the start (one the server already had keeps the server's); an earlier shift of the same phone ends at the reported time, also one another person started on a bus the caller may drive; if another tracking shift is open on the bus, riders see only the timetable until one is left, so a driver of the operator can hide a bus's live data this way | `database` (`start_shift`, `bus_start_shift`, `end_shift`, `bus_end_shift`), `engine-live`; starts only by people who may drive that bus; owners and editors get a note (`shift_overlap_note`) only if different people started the two shifts, they were on one bus together for more than 5 minutes at a time and the one on it first was not ended there by the Engine. Basis: stated | correctness-only | yes: a shift in the log looks as if its start checks had been asked for | *(documented, `supabase/migrations/20270224110000_start_shift_offline.sql` header and `start_shift` comment; README "Starting a shift without signal", "Ending a shift without signal"; engine/README.md "Two shifts on one bus")* |
| `D-SHIFT-JOIN-ANY-STAFF` | consent of the driver before a colleague joins: any owner, editor or driver of the operator can join any of its running shifts as an assistant, without the code and without being set for that bus; they then read that shift with its positions and checks until they leave or are taken off (or after its end, if they stayed until then), and with it the tracking ID of the driver's phone, which does not change when they leave and with which positions could be sent for the bus while the shift is open (`R-DEVICE-ID-SECRET`), and until they leave can do what an assistant may, such as telling riders about a delay from the fixed texts or ending the bus's trip early; the driver and the office see who is on the shift, and the driver can take them off, but nothing asks the driver first | `database`; staff of one operator trust each other this far, another operator's staff never join (`P-TENANT-RLS`); others' notes stay closed (`P-SHIFT-NOTES-CREW-ONLY`), the driver's shift cannot be ended or its driver changed by joining (a takeover by someone who may drive the bus, or a change by the office, works as for anybody). An owner or editor who once rode along on a shift cannot end that one with `end_shift`. Basis: a maintainer decision | correctness-only | no | *(documented, README "Joining a shift as an assistant"; maintainer, 2026-12)* |
| `D-PLAN-LIMITS-NOT-ACCESS-RULES` | plan limits as a protection of data: the trip history limit hides older `trip_track` and `stop_event` rows from people who may read them otherwise, and only while limits are enforced; staff can get round it, and `trip_instance`, the shift log, the alert log and boarding checks stay readable as far back as they are kept; nor are the limits a hard cap: a pause that ends by itself and a paused vehicle that drives are not stopped, and crafted requests can get around the checks | `database`; who may read a row at all is `P-TENANT-RLS` and does not depend on the plan. Basis: stated | correctness-only | yes: it is written as a row-level policy | *(documented, `supabase/migrations/20270221100000_plan_history_days.sql` header; README "Plans and entitlements")* |
| `D-RESTRICTED-FEED-ANY-ACCOUNT` | keeping feeds only for signed-in clients (server#217) from someone who takes an account: any anonymous account, which anyone can create, may download their area files and shapes in bulk; the rule keeps them off public addresses and out of shared caches, and limits the requests per account | `engine-live`; who may read is settled by the token check (`P-JWT-VERIFIED`); a way to get the area files or shapes in bulk without a valid token stays a vulnerability (`P-AREA-FILES-PUBLIC-DATA` for the files, `P-JWT-VERIFIED` for the token check, and for shapes the `404` at `/v1/public/shapes/routes/:route`). Basis: maintainer decision in server#217 | security-critical | yes: "signed-in only" sounds like a check of who it is | *(maintainer, 2026-12)* |

Well-known attack classes the project leaves to others: denial of service
beyond the limits above (Cloudflare and Supabase's own limits), credential
stuffing against Supabase Auth (the platform's limits), and HTML injection
through staff text in a client that renders it unescaped (the client's job).

## 1.13 Downstream responsibilities

What the operator of a deployment (today the Buspilot team; a self-hoster
alike) and the client apps must do for §1.5–§1.11 to hold.

- **`R-MAIN-IS-PRODUCTION`** — treat a merge to `main` as a deployment:
  run `npx supabase db reset` and `npx supabase test db` before merging,
  check `config diff` for a change to `config.toml`, never run `config push`
  or `db push` by hand *(documented, README "Hosted project (demo)",
  "Deploys")*. Who may merge to `main` and run workflows, and the branch
  rules, are operator configuration *(maintainer, 2026-12)*.
- **`R-SUPPORT-ACCOUNTS`** — keep `private.support_agent` short: only
  accounts of people who do support now, one per person, since an owner's
  grant lets every account on the list in; take a person's account off the
  list when they stop, which closes every open grant for them. After a grant,
  the operator's staff go through the log and take back what support made and
  nobody needs, such as invite codes and bus phone IDs, and change a tracker's
  ID where support should no longer know it *(documented, README "Support access (managed mode)",
  "Support accounts", "Rights")*.
- **`R-GTFS-IMPORT-ENVIRONMENT`** — keep the GitHub environment
  `gtfs-import` limited to the `main` branch, without required reviewers
  (they would hold every run), with a bucket key for that bucket only; the
  rule lives in the repository settings, not in the code. Switch the daily
  job on only while the host's gtfs service is off or runs `publish` only *(documented,
  gtfs/README.md "Running on GitHub Actions")*.
- **`R-GTFS-ONE-RUN`** — switch the import on in one place: the host's
  `run` or the daily job, not both (the host may go on with `publish`
  only), since the second one at a time fails; let all imports that write to
  one bucket use the same database, and run no gtfs service from before
  server#400 beside a newer one: it does not know the lock *(documented,
  gtfs/README.md "Running on GitHub Actions", "One import at a time")*.
- **`R-GTFS-BUCKETS`** — keep the gtfs service's bucket private (no public
  access, no custom domain); give the service a token that can read and write
  that bucket only, and the Engine another one that can only read it
  *(documented, gtfs/README.md "The bucket (Cloudflare R2)"; deploy/README.md
  "gtfs service")*.
- **`R-FEEDS-BUCKET`** — put the operators' own feeds in a second bucket with
  its own token; on its domain set the cache rule "Bypass cache" and check
  `cf-cache-status` before the first operator publishes; before changing to
  another feeds bucket or taking the setting away, switch publishing off for
  everyone and wait until the files are gone *(documented, gtfs/README.md
  "The feeds bucket")*. Whether the hosted service is set up this
  way is operator configuration, not a promise of this model
  *(maintainer, 2026-12)*.
- **`R-FEED-SETTINGS-CHOICE`** — an owner enters only a website, phone
  number and email address that may be public: they are part of the published
  file *(documented, `supabase/migrations/20270216100000_gtfs_publication.sql`
  comment: "Published in the feed")*.
- **`R-ESCAPE-FEED-TEXT`** — clients and consumers escape names and headsigns
  of imported feeds, area files and published feeds, and publishers' notices
  in the live API, before they render them, say that a notice comes from the
  bus company,
  and open the CSV files as data, not as spreadsheet formulas
  *(maintainer, 2026-12)*.
- **`R-PLATFORM-SETTINGS`** — keep the settings that live outside the
  repository: "enable RLS on new tables automatically", the email rate
  limit, custom SMTP, the Send Email hook, anonymous sign-ins, pg_cron running *(documented,
  README "Set by hand in the dashboard"; "RLS")*.
- **`R-HOOK-ON`** — run Supabase Auth with the custom access token hook; on
  a self-hosted Auth server set `GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED` and
  its URI. Without it nothing refuses a session of a driver without an email
  address that was not opened with a card *(documented, README "Sign-in for
  app review"; README "Drivers without an email address": "so the hook must be on")*.
- **`R-ENGINE-SETTINGS`** — `DATABASE_URL` is the session pooler with a
  role that bypasses RLS; `SUPABASE_URL` is the project's `https` URL;
  `.env` is `chmod 600`; no port is published *(documented,
  deploy/README.md "Settings"; compose.yaml comment)*.
- **`R-ROUTING-PRIVATE`** — with `ROUTING_URL` set, name only the operator's
  own routing service, on a network that only the Engine shares with it, and
  keep that service from logging requests: it gets positions of buses. The
  deploy setup does this when followed as written: the valhalla service
  publishes no port, is only on the Compose network `routing`, which has no
  way out, and discards its access log. In Coolify the service has no network;
  the other services of the setup can ask it through `routing-door`. The Engine refuses all but
  private addresses and names, but cannot tell where a private name or a proxy leads. *(documented,
  engine/README.md "Drive times by road"; deploy/README.md "valhalla service"; deploy/coolify/compose.yaml comments)*
- **`R-CENTRIFUGO-PRIVATE`** — with Centrifugo on, keep its server API
  (`CENTRIFUGO_API_URL`) reachable only from the Engine, and keep
  `CENTRIFUGO_API_KEY` and `CENTRIFUGO_TOKEN_SECRET` in the host's `.env`,
  shared only with Centrifugo's own settings *(documented, engine/README.md
  "Running", "Route channels on Centrifugo")*. The deploy setup does this
  when followed as written: the `centrifugo` service publishes no port,
  serves the server API (with the key), health and metrics only on its
  internal port 9000, reachable only on the Compose network,
  gets only its two keys from `.env`, and the tunnel sends only
  `/connection/websocket` to its client port *(documented, deploy/README.md
  "centrifugo service"; `deploy/compose.yaml`)*.
- **`R-CLIENT-IP-HEADER`** — set `LIVE_CLIENT_IP_HEADER=CF-Connecting-IP`
  only when every request comes through Cloudflare *(documented,
  engine/README.md "Running")*.
- **`R-API-HOST-FIRST`** — set `PUBLIC_API_HOST` and restart the Engine
  before a tunnel or proxy sends the public API's host name to it, and keep
  the two names the same; otherwise the Engine's internal addresses answer
  there *(documented, engine/README.md "Running", `PUBLIC_API_HOST`)*.
- **`R-API-KEY-CARE`** — an operator makes one key for each recipient, with
  the fewest permissions and routes that do the job; keeps keys on servers,
  never in a web page or an app; ends a key that leaked at once, without the
  7 days, and looks through the keys when an owner leaves or an integrator
  changes; and names vehicles without a driver's name or a licence plate
  before giving `vehicles:read`; and gives an AI assistant a key of its own
  with `trips:read` and `notices:read`, after deciding that the company that
  runs it may see these data *(documented, README "Keys of the public API";
  engine/README.md "Public API", "AI assistants (MCP)")*.
- **`R-DEVICE-ID-SECRET`** — treat a device ID and the setup QR code as
  credentials: give dedicated phones the `bpv-` + 32 hex ID from Office, keep
  `LOG_LEVEL` at `info`, and do not turn on Cloudflare features that store
  full request URLs for senders that use the query string *(documented,
  engine/README.md "Security"; deploy/README.md "What reaches the logs")*.
- **`R-EDGE-CACHE`** — keep a Cloudflare cache rule that caches the Engine's
  public JSON (`/v1/public/…`) as its `Cache-Control` headers ask (5 s for
  answers, 30 s for `404`), since the Engine itself does not limit public
  `GET`s; never add a cache rule for `/v1/member/…` *(documented, engine/README.md "Polling, caching and streams":
  "Responses are `Cache-Control: public, max-age=5, s-maxage=5` for
  Cloudflare"; maintainer, 2026-12)*.
- **`R-RESTRICTED-FEEDS`** — before the first feed only for signed-in clients
  is imported, and while there is one, never run a gtfs service from before
  server#217, also not as a rollback: it puts every feed into the public area
  files; the Engine refuses such builds, but only since it reads no schema
  below 7, so don't roll it back behind that either; when an open feed becomes
  restricted, check that the new build is live, wait until 11 minutes after
  the switch (`areas.lastSwitchAt` in `/healthz`; the Engine still serves the
  replaced files until then), then purge `/v1/public/areas*` and
  `/v1/public/shapes*` at the edge; a build in which a feed's file fails is
  not published, so a newly restricted feed stays public until the failing one
  is fixed or excluded *(documented, engine/README.md "Feeds only for
  signed-in clients")*.
- **`R-PLATFORM-LOGS`** — a privacy report about what Supabase, Cloudflare
  or GitHub log goes to the operator's platform settings, not to the code;
  keep Cloudflare features that store full request URLs off
  *(maintainer, 2026-12)*.
- **`R-FCM-KEY`** — a dedicated service account with only the FCM role, the
  key readable only by the Engine, never committed, rotated by hand
  *(documented, engine/README.md "Firebase service account")*.
- **`R-TUNNEL-CERT`** — delete the `cert.pem` that `cloudflared tunnel login` created once the
  tunnel works; it can manage every tunnel and DNS record of the zone
  *(documented, deploy/README.md "Tunnel and DNS")*.
- **`R-DEPLOY-ORDER`** — apply a migration and update the Engine in the
  order the change says (for example, privacy windows: stop the Engine,
  merge, start the new Engine) *(documented, engine/README.md "Deploying
  the migration"; deploy/README.md "Updating")*.
- **`R-ENGINE-UPDATES`** — use one update mode at a time; in automatic mode
  do not build on the host; pin or roll back with `engine-update.sh`, remembering
  that migrations do not roll back *(documented, deploy/README.md
  "Updating", "Automatic updates", "Everyday commands")*.
- **`R-DEMO-OPERATOR-FICTIONAL`** — keep only fictional riders, staff and
  routes in the demo operator, whose review code is public *(maintainer, 2026-12)*.
- **`R-REVIEW-ACCOUNT`** — keep the review account's password only in the
  password manager and Play Console; rotate it by deleting the user
  *(documented, README "Sign-in for app review")*.
- **`R-CLIENT-TOKENS`** — clients send the access token in the
  `Authorization` header, never in the URL, and refresh it *(documented,
  engine/README.md "Members": "Never put the token in the URL")*.
- **`R-VISIBILITY-CHOICE`** — operators (through Office) set `public` only
  on routes whose stops may be public; Office should say so where it is set
  *(documented, README "Route visibility")*.
- **`R-BUS-SCREEN-CODE`** — owners and editors show a bus screen code only
  to the screen it is for, never in a photo, chat or notice; revoke a bus
  screen that is lost, stolen or no longer in the bus (Office: "この画面を
  使えなくする"); its positions stop at once, its shift stays open
  (`D-BUS-SCREEN-REVOKE-KEEPS-SHIFT`) *(documented, buspilot-org/office `i18n/locales/ja.json`,
  `busScreen.keepPrivate` and `busScreen.disconnect`)*.
- **`R-SHARED-PHONE-CODE`** — owners and editors show a shared phone's code
  only to the phone it is for, never in a photo, chat or notice, and remove a
  phone that is lost, stolen or that nobody recognises. A new code does not
  cancel an open one: cancel a leaked code by its id, or let it run out. If
  the phone in your hand is refused but the list shows it as registered,
  someone else may have used the code: remove it at once. When an owner or
  editor leaves or loses the role, compare the list with the phones you hold
  and remove the ones nobody can show: phones they registered stay in it, and
  the list keeps only the account id of who made the code (the log, for a
  year, also their name)
  *(documented, README "Shared phones": "Show the code only to the phone it is for")*.
- **`R-STAFF-CARD-HANDOVER`** — owners and editors give a staff card and its start
  code to the driver in person, never as a photo or in a chat; cancel a card
  that is lost; when an owner or editor leaves, make new cards for the drivers
  whose cards they made. The log says who made a card for one year only, and
  by account id alone if they had set no name: for older cards, replace every
  one whose date falls in the time they had the role. Set the `SMTP_*` and
  `MAIL_FROM` secrets, so that drivers are told
  *(documented, README "Staff cards": "give card and start code to the driver in person")*.
- **`R-CARD-TOKEN-END`** — clients take the end of an access token from the token (`exp`),
  not from `expires_in` or `expires_at` in Supabase Auth's answer to a refresh,
  which still say one hour for a card session; they treat a refused refresh
  (`403` or `refresh_token_not_found`) as signed out
  *(documented, README "Signing in with a staff card": "take the end from the token")*.
- **`R-SIGNUP-SETUP`** — before switching sign-up on (`update
  private.signup_setting set enabled = true`), set `TURNSTILE_SECRET_KEY`
  (the secret for Office's site key) and `TURNSTILE_HOSTNAMES` to Office's
  host; use `SIGNUP_CAPTCHA=off` only on a self-hosted installation without
  Turnstile; set `signup_setting.plan` to the plan new operators should get
  (`free` once billing starts) *(documented, README hosted setup: "Set it
  before switching sign-up on"; README "Self-service sign-up")*.
- **`R-SEND-EMAIL-HOOK-SETUP`** — before switching the Send Email hook on,
  set the `SMTP_*` and `MAIL_FROM` secrets to the operator's own SMTP
  server; point the hook at the function's HTTPS URL, generate its secret
  there and copy it to the Edge Function secrets as `SEND_EMAIL_HOOK_SECRET`,
  kept only in the dashboard and the team password manager; then sign in
  once to check. Keep `[auth.hook.send_email]` out of `config.toml`. If
  sign-in codes stop arriving, disable the hook. On a self-hosted Auth
  server use `GOTRUE_HOOK_SEND_EMAIL_ENABLED`, `GOTRUE_HOOK_SEND_EMAIL_URI`
  and `GOTRUE_HOOK_SEND_EMAIL_SECRETS` with the same secret *(documented,
  README "Set by hand in the dashboard"; README "Staff sign-in email",
  "Auth emails with a plain-text part")*.
- **`R-SIGNUP-CLIENT-IP-HEADER`** — set `SIGNUP_CLIENT_IP_HEADER` only
  after confirming which header the proxy in front of the Edge Functions
  sets or appends itself, never to a header the client controls; for a list
  such as `x-forwarded-for` the last entry counts *(documented, README
  hosted setup: "so that a client cannot forge it"; README "Self-service
  sign-up")*.
- **`R-ESCAPE-STAFF-TEXT`** — clients escape staff-written names, titles
  and posts before rendering them *(maintainer, 2026-12)*.
- **`R-MIN-BUILD`** — raise `latest_build` and `min_build` in `public.app_version_policy`
  (readable by anyone, also before sign-in; only the service role or the operator's SQL writes it)
  only once the new build is live in the store, and keep `note` free of
  anything private, since `anon` reads it *(documented, README "Minimum app
  build": "Raise either only once the new build is live in the store")*.

## 1.14 Known misuse patterns

- **Making a school route `public`** (or the operator default): its stops,
  timetable and live positions become readable by anyone. Use `invited_eta`
  or `invited_map` (`D-SCHOOL-PUBLIC-BY-CHOICE`).
- **Sharing the setup QR code or a bus phone's ID** in a chat or a photo:
  it lets the holder post positions for that bus. Replace the ID in Office
  if it leaked (`D-POSITION-ID-IS-CREDENTIAL`).
- **Treating a record from a bus screen as signed by the person it names**:
  anyone at the screen can tap any name on today's crew list; read
  `shift.bus_screen` before relying on who answered
  (`D-BUS-SCREEN-PICK-NOT-AUTHENTICATED`).
- **Sending a bus screen code as a photo or in a chat**: whoever uses it
  first gets the bus's screen and signs out the one in the bus
  (`R-BUS-SCREEN-CODE`).
- **Sending a shared phone's code as a photo or in a chat**: whoever uses it
  first gets a phone in the operator's list. A new code does not cancel the
  old one: cancel the leaked code by its id or, if it was already used, remove
  the phone; then issue a new code (`R-SHARED-PHONE-CODE`).
- **Sending a staff card or its start code as a photo or in a chat**: whoever
  has both has what the driver has. Make a new card, which stops the old one
  (`R-STAFF-CARD-HANDOVER`).
- **Writing the PIN on the card, or one PIN for all drivers**: the card alone
  then opens the account on a shared phone. Each driver chooses a PIN and tells
  nobody, the office included (`D-STAFF-CARD-PIN-GUESS`).
- **Deleting a row of `private.card_session` by hand**: if Auth still has the
  session, it then counts as a normal one, without an end and without the
  limits of a card session. End it with `private.end_card_sessions()`
  (`P-CARD-SESSION-CONTAINED`).
- **Switching sign-up on with `SIGNUP_CAPTCHA=off` on a deployment open to
  the internet**: only the daily caps then stop bulk sign-ups; set the
  Turnstile secret instead (`R-SIGNUP-SETUP`, `D-SIGNUP-CAPS-SHARED`).
- **Naming a header the client sends in `SIGNUP_CLIENT_IP_HEADER`** (for
  example `x-forwarded-for` where the proxy does not append to it): every
  request can claim a new address and the per-client cap is gone
  (`R-SIGNUP-CLIENT-IP-HEADER`).
- **Reading `email_confirmed_at` as proof of an address** for accounts made
  by sign-up (`D-SIGNUP-ACCOUNT-NOT-PROOF`).
- **Running the Engine with `LOG_LEVEL=debug`** in normal production: logs
  then hold device IDs (`P-LOGS-NO-POSITIONS`).
- **Publishing the Engine's port** or setting `LIVE_CLIENT_IP_HEADER` while
  the Engine is reachable without Cloudflare: clients then forge their IP
  (`R-CLIENT-IP-HEADER`).
- **Publishing Centrifugo's internal port 9000, or a tunnel rule to it**:
  the API key is then the only guard against anyone publishing to or
  unsubscribing from any channel, and health and metrics become public. A
  wider rule to port 8000 answers `404` today, but would expose any
  transport enabled there later (`R-CENTRIFUGO-PRIVATE`).
- **Running `supabase config push`, `db push` or `seed.sql` against the
  hosted project**: the demo invite code and a short device ID would
  appear there (`P-MIGRATIONS-FROM-MAIN`).
- **A migration that adds a table or function without RLS and explicit
  grants**: the hosted project's auto-RLS and the parity test catch tables,
  not functions; revoke `execute` from `public` and `anon` on new functions
  (`P-ANON-READ-ONLY`).
- **Running `docker compose up -d --build` in automatic mode**: it replaces
  the published image with a build from the clone until the next update
  (`R-ENGINE-UPDATES`).
- **Running the import on the host while `GTFS_DAILY_RUN` is on**: when both
  run at the same time, the second one changes nothing and fails
  (`R-GTFS-ONE-RUN`, `P-IMPORT-ONE-AT-A-TIME`).
- **Giving the feeds bucket's domain Cloudflare's default caching**: `.zip`
  files then stay available for two hours after they were removed
  (`R-FEEDS-BUCKET`, `P-FEED-WITHDRAWN`).
- **Stopping the gtfs service on the host when the daily job takes over**
  while operators publish: the job does not run publishing, so nothing builds
  or removes their files; keep the service on with `publish`
  (`P-FEED-WITHDRAWN`).
- **Using the anon key or an anonymous account as an identity of a person**:
  it identifies an install, nothing more.

## 1.15 Known non-findings (recurring false positives)

Every entry is discharged by a claim in this document, matched on the
behaviour of the code, scoped to named components, and carries its own
provenance.

| ID | Components | Symptom / attack class | What gets reported | Conditions for an exact match | Discharged by | Provenance |
| --- | --- | --- | --- | --- | --- | --- |
| `KNF-POSITIONS-200-FOR-UNKNOWN` | engine-positions | `x-authentication-bypass` | `/v1/positions` accepts requests without authentication and answers `200` | the report shows a `200` for an unknown or short ID, with no database row or log line written for it and no change to any trip | `P-POSITION-SENDER-BOUND` | *(documented, engine/README.md "Who may send": "Any other ID gets the same `200`")* |
| `KNF-ANON-KEY-PUBLIC` | database | `info-leak` | the anon key that public pages send to Supabase is public | the report shows only that the key is public, not a read or write beyond what RLS allows for `anon` | `P-ANON-READ-ONLY`, `P-TENANT-RLS` | *(documented, engine/README.md "Polling, caching and streams": "timetable, stops and shapes come from Supabase (anon key, RLS)")* |
| `KNF-ANON-SELECT-GRANT` | database | `info-leak` | `anon` and `authenticated` hold `SELECT` (and `authenticated` writes) on every `public` table | the report rests on the grant alone, without a row that RLS returns to the wrong caller | `P-TENANT-RLS` | *(documented, `supabase/migrations/20261123111629_row_level_security.sql` comment: "Supabase grants everything on public tables to anon and authenticated by default")* |
| `KNF-CORS-ANY-ORIGIN` | engine-live | `x-csrf` | the Engine answers `Access-Control-Allow-Origin: *` | the endpoint authenticates with a header token, not a cookie, and the report needs a cookie-borne credential | `P-JWT-VERIFIED` | *(documented, engine/README.md "Polling, caching and streams": "CORS is open (`*`, no cookies)")* |
| `KNF-404-FOR-FORBIDDEN` | engine-live | `x-wrong-status` | the live API answers `404` instead of `403` for a route the viewer may not see | the route exists and the viewer lacks access | `P-LIVE-MIRRORS-RLS` | *(documented, engine/README.md "Who sees what": "never `403`")* |

## 1.16 Conditions that would change this model

Revise the model when any of these happens:

- A new entry point: an Engine route, an RPC granted to `anon` or
  `authenticated`, a new Edge Function, tag events on the vehicle events endpoint,
  Realtime broadcast for positions, GTFS-RT feeds in either direction
  (buspilot-org/server#45).
- A change to the address for AI assistants (server#489): a tool that writes,
  a sign-in with an account (OAuth) instead of a key, or a server without a
  key.
- A per-device token for position senders, hardware trackers or an adapter
  in front of `/v1/positions`.
- A change to auth emails (server#13): another email kind sent by
  `send-auth-email`, links or values other than the code, the address, Office's
  address and the operator name in its templates, a retry or queue, or the
  Send Email hook moved into `config.toml`.
- A change to bus screens: a PIN or another check of the person who taps, a
  longer or reusable code, more than one screen per bus, or a bus account
  with more rights than its `bus_*` functions.
- A change to shared phones: anything else that accepts a phone's secret, a longer
  or reusable code, or support registering phones.
- A change to staff cards: other limits on wrong tries, a shorter PIN, longer
  tokens for a card session, a sign-in without a registered phone or without
  signal, cards for anyone but drivers, support
  making or reading them, a longer card session, a new kind of credential
  in Supabase Auth, or its manual linking or OAuth server switched on.
- A change to drivers without an email address: giving them an address later,
  another way in, a role at a second operator, editors adding them, or an
  address kept between sign-ins.
- A change to self-service sign-up: more than one operator per account, a
  refused repeat, an emailed link instead of the email code, a relaxed
  access token hook, billing or the referral module reading
  `private.operator_signup`, or a client address taken from anything but a
  configured header.
- A change to who may see what: a new visibility level, a new role, a policy
  on `subscription`, `follow_notice`, `alert_delivery`, `device` or
  `vehicle_state`, or a change to `private.route_access`.
- A change to the privacy windows, the retention jobs or what the Engine
  logs.
- A dedicated database role for the Engine, or an Engine that runs as more
  than one process.
- A change to the Auth setup: CAPTCHA (buspilot-org/server#10), passkeys,
  password sign-in, the access token hook, a Send Email hook
  (buspilot-org/server#13).
- A change to the release path: CI, branch protection, Engine images from a
  registry (buspilot-org/server#22), a second hosted project.
- A new deployment context: a paid production project next to the demo,
  another region, an operator that self-hosts.
- A change to the gtfs service: another feed source or licence, above all
  the first feed under the ODPT Basic License or a source with a key
  (buspilot-org/server#216);
  a validator added, replaced or sandboxed; Office operators' routes in the
  area files; a signed manifest; another format or address of the operators'
  feeds; more in them than public routes; the gtfs image published.
- A change to the
  gtfs daily job's triggers, permissions, environment rules (required
  reviewers, branches) or masking; the daily job switched on; a new outside
  check, or the checks Worker given a route.
- A change to the image workflow, its triggers or permissions, the GHCR
  package's visibility or access, or the host's updater; signed images.
- Every further step of the public API (buspilot-org/server#455, #456, office#209): its pull
  request turns the requirements below that it fulfils into properties,
  limits, inputs and outputs of this model, and removes them from the list.
- The first release tag (bind the model to it).
- A report that cannot be routed to exactly one §1.17 disposition.

### The public API: requirements before it is built

An operator's own systems will read what its buses do today and send notices
to riders, with a key that an owner makes; later, webhooks will tell those
systems about events. This part was written before the code
(buspilot-org/server#450), so that each step can be checked against it. The
main decisions are the maintainer's *(maintainer, 2026-12)*; the numbers are
starting values and may change when a step is built. The rows say what each
step **must** do. The keys in the database exist since server#451
(`P-API-KEY-OWNERS-ONLY`, `P-API-KEY-HASH-ONLY`, `D-API-KEY-NO-PERSON`), their
check, the limits and the API's own host name since server#452
(`P-API-KEY-CHECKED`, `P-API-APART`, `D-API-KEY-BEARER`), reading routes and
trips since server#453 (`P-API-READ-COVERED`, `P-API-POSITION-MAP-ONLY`,
`P-API-NO-PEOPLE`, `D-API-BUS-FOLLOWED`, `D-API-ARRIVALS-TELL`), and notices
since server#454 (`P-API-WRITE-CHECKED`, `P-API-NOTICE-OWN`,
`P-API-NOTICE-LIMITS`, `P-API-NOTICE-ONCE`, `P-API-READ-NOTICES`,
`D-API-NOTICE-UNCHECKED`, `D-API-NOTICE-OUTLIVES-KEY`); what is
left here does not describe the server as it is, and closes no
report; the column "What stays possible" is no disclaimer of §1.12 yet.

What is new compared with the rest of this model:

- **A credential without a person.** A key belongs to an operator and works
  until it ends, also after its maker has left. Everybody who has its text is
  the same caller to the server.
- **A reader outside Buspilot.** What a key reads goes to a system that this
  project cannot see, and perhaps to another company.
- **A writer without a person.** A program can write to every rider of an
  operator, as often as it likes and at night.
- **An outbound connection to an address a customer chose.** Today the Engine
  connects only to addresses that are fixed in the code or that the operator of
  the deployment set.

New actors: the **holder of a key** (the operator's own system, another
company it gave the key to, or whoever found it), untrusted beyond the key's
permissions and routes; an **owner who sets up a webhook**, untrusted as to
where the address leads; the **receiver of webhooks**, untrusted in everything
it answers; and **anyone on the internet**, who can send messages to that
receiver in Buspilot's name and requests without a valid key to the API.

**Notices**

| ID | What can go wrong | Requirement | What stays possible | Step |
| --- | --- | --- | --- | --- |
| `API-NOTICE-OWN` | a key changes a draft after a person read it and before that person releases it | Office releases exactly the version that the person saw (text, target, end, push), checked in the transaction that releases it: the database has `publish_post_now(post, updated_at)` since server#454, and Office has to call it (what a key may touch: `P-API-NOTICE-OWN`) | a key with `notices:publish` can change its own notice again after a person edited it | office#209 |

**Webhooks**

| ID | What can go wrong | Requirement | What stays possible | Step |
| --- | --- | --- | --- | --- |
| `API-HOOK-INTERNAL` | an address leads into the internal network (the host's other containers, the machine itself, a cloud's metadata service) | HTTPS only, with a checked certificate; no private, loopback, link-local or otherwise internal address, in IPv4, in IPv6 or in an IPv6 form that contains an IPv4 address; checked on the address actually connected to, at the moment of connecting, so that a name cannot lead elsewhere after the check; no redirects; the answer is read only up to a small size and never shown, only its status; an internal address and a name that does not exist give the owner the same message; a self-hoster allows single hosts by a setting of the deployment, not of an operator; which ports are allowed, how the deployment's own public addresses are treated, and whether the sender runs as a process of its own that cannot reach the internal services, are decided when it is built | every receiver sees the network address the messages come from, which the tunnel hides today; the difference between "no answer" and a status tells an owner whether a public address answers, as any client could find out | server#456 |
| `API-HOOK-REDIRECTED` | whoever has a leaked key sends the operator's data to an address of their own | only an owner sets up an address, in Office; no request of the API adds or changes one; every owner gets an email about a new address | an owner can name an address that is not theirs | server#456, office#210 |
| `API-HOOK-FORGED` | somebody sends the receiver false messages, or repeats a real one | signed as Standard Webhooks describes, over message ID, time and content; the secret is kept encrypted with a key that only the Engine has, is never logged, and can be changed with two signatures for a while; a message has the same ID each time it is sent | a receiver that checks neither signature, time nor ID believes anybody; messages can come twice or in another order | server#456 |
| `API-HOOK-CONTENT` | a message says more than the key may read | the key's permissions and routes and the rules for reading, all checked when the message is sent, not when it was queued; never a position; nothing after the key or the plan ended | what was sent stays with the receiver; a message for every stop tells about where the bus is, also on a route that shows only arrival times | server#456 |
| `API-HOOK-LOAD` | a slow, broken or attacked receiver holds up the Engine, or the Engine floods a third party | 15 seconds at most, few at a time, so that one receiver cannot hold up the others; a small number of addresses per operator; a fixed number of repeats; off after 3 days without a success, with an email to the owners; the queue is cleaned up | an address of somebody who did not ask for it gets every event with its repeats (six messages) until it is switched off, and without an end if it answers with success | server#456 |

**Load**

| ID | What can go wrong | Requirement | What stays possible | Step |
| --- | --- | --- | --- | --- |
| `API-LOAD` | requests to the API delay positions or arrival alerts, which run in the same process | answers about routes and trips go on coming from memory; those about notices come from the database, 2 at once and 1 per operator, with a limited queue; the list is kept for 10 seconds per key, has at most about 1 MB of text and is written out at most once a second (server#454); all within the limits that exist (§1.7 "Size, shape and rate"), and the trips are worked out at most once a second for all keys that may read the same (server#453; with more than 20 such groups of keys at once, some more often); a load test with many keys, also reading and writing notices, with positions and alerts running, before the first customer | the request limits are in memory and start again after a restart (`D-RATE-LIMITS`); nothing reserves processor time for positions; one busy customer can use up the shared ceiling (`D-SHARED-CAPACITY`) | server#455 |

What the operator will have to do, once it is built, besides
`R-API-KEY-CARE`: check the signature, time and ID of every webhook message.

## 1.17 Triage dispositions

| Disposition | Meaning | Licensed by |
| --- | --- | --- |
| `VALID` | Violates a claimed property, via an in-scope adversary and input. | §1.11, §1.7, §1.10 |
| `VALID-HARDENING` | No §1.11 property violated, but the API makes a §1.14 misuse easy enough to harden. Private; maintainer discretion; usually no CVE. | §1.14 |
| `OUT-OF-MODEL: trusted-input` | Requires attacker control of an input marked trusted. | §1.7 |
| `OUT-OF-MODEL: adversary-not-in-scope` | Requires an excluded attacker capability. | §1.10 |
| `OUT-OF-MODEL: unsupported-component` | Lands in out-of-scope code. | §1.3 |
| `OUT-OF-MODEL: non-default-build` | Requires a §1.6 configuration marked dev-only or unsupported. Non-default alone is not enough. | §1.6 |
| `OUT-OF-MODEL: dependency-contract` | Root cause is a dependency failing its own contract; Buspilot's use is conformant. Forward upstream. | §1.9 |
| `BY-DESIGN: property-disclaimed` | Concerns a property explicitly not provided. | §1.12 |
| `KNOWN-NON-FINDING` | Matches a documented recurring false positive. | §1.15 |
| `MODEL-GAP` | Fits none of the above. | triggers §1.16 |

Precedence (first matching rule wins):

1. An exact §1.15 pattern → `KNOWN-NON-FINDING`.
2. Unsupported component → `OUT-OF-MODEL: unsupported-component`.
3. Unsupported configuration → `OUT-OF-MODEL: non-default-build`.
4. Conformant use of a dependency that violated its own contract →
   `OUT-OF-MODEL: dependency-contract`.
5. Required control of a trusted input → `OUT-OF-MODEL: trusted-input`.
6. Required excluded attacker capability →
   `OUT-OF-MODEL: adversary-not-in-scope`.
7. Explicitly disclaimed property → `BY-DESIGN: property-disclaimed`.
8. Violated claimed property → `VALID`; otherwise an easy-to-prevent §1.14
   misuse may be `VALID-HARDENING`.
9. No unique supported conclusion → `MODEL-GAP`.

Closure constraint, all statuses: a disposition that closes a report against
the reporter (`OUT-OF-MODEL: *`, `BY-DESIGN: *`, `KNOWN-NON-FINDING`) must be
licensed by a **documented** or **maintainer** claim. An **inferred** claim
only escalates, under every policy. Under `strict` (this model) an
**assumption** also only escalates. Under `relaxed` an **assumption** may
license a provisional close for `trusted-input`, `adversary-not-in-scope`,
`unsupported-component`, `non-default-build` or a non-security-critical
`property-disclaimed`, never `KNOWN-NON-FINDING`, a security-critical
`property-disclaimed` or `dependency-contract`. A disclaimer that rests on the
absence of a statement never closes a security-critical report. `VALID` and
`MODEL-GAP` fail safe under every policy. An accepted model has zero
**inferred** and zero **assumption** claims.

Every closing disposition carries a status: `closed` (licensed by a
**documented** or **maintainer** claim), `provisional` (a `relaxed`-policy
**assumption** close; cite the `QN`, keep the §1.18 item open, re-open on
challenge) or `escalated` (the route is right but its claim cannot close yet;
hand to the maintainer with the intended disposition and the blocking `QN`).
Report both, as `DISPOSITION (status)`. An escalated finding is not a
`MODEL-GAP`.

## 1.18 Open questions for the maintainers

Not applicable — the maintainer answered all four waves (Q1–Q12 on 2026-12-02, Q13–Q20 on 2026-12-24), accepting the proposed answers (with the changes recorded in `docs/threat-model-pilot-notes.md`); the claims they ratified carry *(maintainer, 2026-12)*, and the questions were retired as the procedure requires.

## 1.19 Machine-readable companions

`threat-model.yaml` (schema `threat-model-sidecar/v2`) and
`threat-model.json` (the plugin's `schema.json`, `spec_version` 1) sit
beside this file at the repository root. Authority order: prose > yaml >
json. The YAML records the SHA-256 of the exact prose bytes it was derived
from; the JSON is a lossy export bound only by commit and date and is never
a triage input. Regenerate both whenever this file changes. The JSON is
completed by hand after export: the plugin's exporter takes the first
paragraph of §1.2 as `description`, cannot read §1.4's tags for
`trust_boundaries`, folds **maintainer** into **documented**, has no
`dependency-contract` disposition, and folds **assumption** claims into
**inferred**; the prose and the YAML carry all ten dispositions and every
tag kind.

## Appendix: prior security-policy back-map

Not applicable — the repository had no `SECURITY.md` and no document titled threat model at the bound commit; the change that adds this model adds a `SECURITY.md` derived from it; the statements mined for this draft come from the README, `engine/README.md`, `deploy/README.md`, `supabase/config.toml` comments, migration header comments and source-file header comments, each cited inline.

## Appendix A: glossary

| Term | Plain meaning |
| --- | --- |
| Threat model | The written security contract between a project and the people who run or use it. Not a bug list; it describes the project as it is. |
| Operator | A customer of Buspilot: a school, a driving school, a hotel. Its data is one tenant in the shared database. |
| Operator of the deployment | Whoever runs the Supabase project, the host and the Cloudflare zone (today the Buspilot team). |
| Triager | Whoever decides whether an incoming report is a real problem, citing the section that justifies the call. |
| Disposition | The single bucket a report lands in after triage (§1.17). The set is closed. |
| Provenance tag | Who said so: **documented** (a source in this repository), **maintainer** (confirmed in a question wave), **assumption** (a cautious default to be ratified), **inferred** (an open question). Only the first two can close a report. |
| Close / escalate | Closing tells the reporter "not a problem for us" and needs a documented or maintainer claim. Otherwise the report goes to the maintainer with the intended disposition. |
| Sink | The specific place data flows into: a request field, an RPC argument, a table column. |
| Control kind | What an attacker controls: the data, its size or rate, a resource name (an ID, a code), serialized state (a token), or a collaborator's behaviour. |
| RLS | Row-level security: Postgres policies that decide, per row and per user, what a query returns or may change. |
| Anon key | The public key every client sends to Supabase; it identifies the project, not a person. |
| Access token | The signed token Supabase Auth issues to a signed-in user (anonymous rider or staff); the Engine checks it itself. |
| Device ID | The ID a phone sends with each position; on `/v1/positions` it is the only credential. |
| Privacy window | The time around a trip in which a vehicle's coordinates may be stored and shown. |
| Visibility | Per route: `public`, `invited_map` or `invited_eta` (arrival times only). |
| Follow | A rider device's subscription to a stop (with a scope and a schedule) for arrival alerts. |
| GTFS-JP | Japan's standard format for bus timetables: a zip of CSV files. |
| Feed | One GTFS-JP file with its address: one the service imports (open, or only for signed-in clients), or an operator's own that it publishes. |
| Feed key | The lasting name of an imported feed: the publisher's corporate number and the feed's name. |
| Timetable file, manifest | The SQLite file with all imported timetables, and the small file that names the current one with its size and hash. |
| Area file | The timetable of one prefecture that the rider app downloads to search on the phone. |
| Private bucket, feeds bucket | Two storage places: one only the services can read, one with a public address for the operators' own feeds. |
| Security-critical / correctness-only | The tier of a property or disclaimer: whether a violation is a vulnerability or a bug. |
| False friend | Something that looks like a security guarantee but is not (a device ID looks like a name and is a credential). |
| Silence basis | A disclaimer written because nothing promises the property, rather than because the project stated a limit. It never closes a security-critical report. |
