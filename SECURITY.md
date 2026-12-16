# Security policy

## Reporting a vulnerability

Please report security problems privately, through GitHub's private
vulnerability reporting: open the **Security** tab of this repository and
choose **Report a vulnerability**. Do not open a public issue for a security
problem.

Please include what you found, how to reproduce it, and which commit or
deployment you tested.

## What we treat as a vulnerability

The security contract of this repository is its threat model,
[`threat-model.md`](threat-model.md) (with the machine-readable
[`threat-model.yaml`](threat-model.yaml) and
[`threat-model.json`](threat-model.json)). It says which inputs and
adversaries the server treats as untrusted, which properties it promises
(§1.11), which it does not (§1.12), and what operators and client apps must
do (§1.13).

- A report that breaks a property in §1.11 is a vulnerability. The most
  important ones: one operator's data never reaches another operator's staff
  or members; staff never read who follows which stop; a route is shown to
  the public only when its visibility is `public`; a bus position is shown
  only at map level and only while a trip is active; coordinates are stored
  only inside a trip's privacy window.
- A report about a property listed in §1.12 (for example, a device ID as the
  only credential of a position sender) is a known limit, and we close it
  citing the model.
- Reports about the client apps (Office, the rider app, the crew app, the
  website) belong in their own repositories.
- Security problems in the hosted service at office.buspilot.org, including
  billing and payments, can also be reported here. Use the same private
  vulnerability reporting, and tell us which page or address you tested.
  Problems in Office's own pages and code belong in the Office repository, as
  above.

## Supported versions

The hosted service runs `main`. There are no releases yet; fixes go to
`main`.
