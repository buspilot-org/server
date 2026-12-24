#!/usr/bin/env python3
"""Tries staff card sign-ins in parallel against the LOCAL stack (server#392).

pgTAP runs in one connection, so it cannot show that the locks work. This
does: many wrong PINs and start codes at once, and a card cancelled, a phone
removed, a new start code or a role elsewhere in the middle of sign-ins, and a
driver without an email address who signs in several times at once. Run it
after a change to card_sign_in, record_card_session or their locks. It makes
operators and accounts of its own and deletes them again. About 30 seconds.

It uses whatever stack runs under the project_id of that folder's config.toml.
Every clone has the same one, so make sure that it runs your migrations.

    npx supabase start
    python3 supabase/scripts/card-sign-in-parallel.py [folder with supabase/]

CONTAINER_CLI=podman if there is no docker command, SUPABASE_CLI for another CLI.
"""
import json, os, random, re, shlex, subprocess, sys, threading, time, urllib.error, urllib.request, uuid

FOLDER = sys.argv[1] if len(sys.argv) > 1 else "."
CLI = shlex.split(os.environ.get("SUPABASE_CLI", "npx supabase"))
status = subprocess.run([*CLI, "status", "-o", "env"], cwd=FOLDER, capture_output=True, text=True).stdout
ENV = dict(re.findall(r'^(\w+)="(.*)"$', status, re.M))
URL = ENV.get("API_URL", "")
if not re.match(r"http://(127\.0\.0\.1|localhost):\d+$", URL):
    sys.exit("No local stack here: start it with `npx supabase start`.")
ANON = ENV.get("PUBLISHABLE_KEY") or ENV["ANON_KEY"]
SERVICE = ENV.get("SERVICE_ROLE_KEY") or ENV["SECRET_KEY"]
PROJECT = re.search(r'^project_id = "(.+)"', open(f"{FOLDER}/supabase/config.toml").read(), re.M).group(1)
PSQL = [os.environ.get("CONTAINER_CLI", "docker"), "exec", "-i", f"supabase_db_{PROJECT}",
        "psql", "-U", "postgres", "-d", "postgres", "-Atq", "-v", "ON_ERROR_STOP=1"]


def sql(query):
    r = subprocess.run(PSQL, input=query, capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(r.stderr)
    return r.stdout.strip()


def call(path, body, token=None, key=ANON):
    headers = {"apikey": key, "Content-Type": "application/json", "Authorization": f"Bearer {token or key}"}
    req = urllib.request.Request(URL + path, json.dumps(body).encode(), headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"null")


def at_once(jobs):
    out = []

    def run(job):
        try:
            out.append(job())
        except Exception as e:  # a thread's error would otherwise get lost
            check(False, "a call failed", repr(e))
    threads = [threading.Thread(target=run, args=(j,)) for j in jobs]
    for t in threads: t.start()
    for t in threads: t.join()
    return out


failed = 0
returned_in_all = refused_in_all = 0


def check(good, what, seen):
    global failed
    failed += not good
    print("ok  " if good else "FAIL", what, "" if good else seen)


RUN = uuid.uuid4().hex[:8]
OP, OTHER, PHONE, EDITOR, DRIVER, NO_EMAIL = (str(uuid.uuid4()) for _ in range(6))
FIRST_DRIVER = DRIVER
PHONE_SECRET = uuid.uuid4().hex * 2
ADD_PHONE = f"""insert into public.shared_phone (id, operator_id, name) values ('{PHONE}', '{OP}', 'Shelf');
insert into private.shared_phone_secret (phone_id, secret_hash)
values ('{PHONE}', encode(extensions.digest('{PHONE_SECRET}', 'sha256'), 'hex'));"""
card = {}


def office(function):
    """A new card or start code; clears the daily limit first."""
    sql(f"delete from private.staff_card_event where operator_id = '{OP}' and kind in ('card_made', 'start_code_made')")
    card.update(json.loads(sql(f"select public.{function}('{OP}', '{DRIVER}', '{EDITOR}')"))["card"])


def sign_in(**given):
    return call("/functions/v1/card-sign-in", {"phone_secret": PHONE_SECRET, "card_secret": card["card_secret"], **given})


def new_pin(function="make_staff_card_start_code"):
    office(function)
    s, r = sign_in(start_code=card["start_code"], new_pin="4711")
    assert s == 200, (s, r)


def count(n, **given):
    answers = [r.get("error", "ok") for _, r in at_once([lambda: sign_in(**given)] * n)]
    return {a: answers.count(a) for a in answers}


def during_sign_ins(what, change, undo):
    global returned_in_all, refused_in_all
    alive, codes, returned = 0, set(), 0
    for _ in range(8):
        # At random moments, so that the change comes before, between and after
        # the steps of the sign-ins (about 0.1 s each).
        def soon(job):
            time.sleep(random.uniform(0, 0.12))
            return job()
        got = [r for r in at_once([lambda: soon(change)] + [lambda: soon(lambda: sign_in(pin="4711"))] * 2) if r]
        codes |= {(s, r.get("error")) for s, r in got}
        sessions = [r["session"] for s, r in got if s == 200]
        returned += len(sessions)
        alive += sum(call("/auth/v1/token?grant_type=refresh_token", {"refresh_token": x["refresh_token"]})[0] == 200
                     for x in sessions)
        # Nor a session that is not marked as a card session.
        alive += int(sql(f"""select count(*) from auth.sessions s where s.user_id = '{DRIVER}'
          and not exists (select 1 from private.card_session c where c.session_id = s.id)"""))
        undo()
    returned_in_all += returned
    refused_in_all += 16 - returned
    check(alive == 0 and all(s < 500 or s == 503 for s, _ in codes),
          f"{what} during 16 sign-ins: {returned} got tokens, no session lives on", (alive, codes))


DEADLOCKS = "select deadlocks from pg_stat_database where datname = 'postgres'"
before = sql(DEADLOCKS)
started = sql("select now()")
try:
    for user, name in ((EDITOR, "editor"), (DRIVER, "driver")):
        s, r = call("/auth/v1/admin/users", {"id": user, "email": f"{name}-{RUN}@example.test", "email_confirm": True}, key=SERVICE)
        assert s == 200, (s, r)
    sql(f"""insert into public.operator (id, slug, name) values ('{OP}', 'par-{RUN}', '{{"en": "A"}}'), ('{OTHER}', 'par2-{RUN}', '{{"en": "B"}}');
    insert into public.staff_role (operator_id, user_id, role, self_signed_in_at)
    values ('{OP}', '{EDITOR}', 'editor', now()), ('{OP}', '{DRIVER}', 'driver', now()); {ADD_PHONE}""")

    new_pin("make_staff_card")
    n = count(30, pin="0815")
    check(n == {"wrong_pin": 4, "waiting": 26}, "30 wrong PINs at once: 5 are looked at", n)
    sql(f"update private.staff_card set wait_until = now() where user_id = '{DRIVER}'")
    n = count(30, pin="0815")
    check(n == {"wrong_pin": 4, "locked": 26}, "30 more: 5 are looked at, then locked", n)
    office("make_staff_card_start_code")
    wrong = f"{(int(card['start_code']) + 1) % 10**6:06}"
    n = count(20, start_code=wrong, new_pin="4711")
    check(n == {"wrong_start_code": 4, "start_code_ended": 16}, "20 wrong start codes at once: 5 are looked at", n)
    office("make_staff_card_start_code")
    n = count(6, start_code=card["start_code"], new_pin="4711")
    check(n == {"ok": 1, "pin_needed": 5}, "one start code 6 times at once: works once", n)

    during_sign_ins("a new card", lambda: office("make_staff_card"), lambda: new_pin("make_staff_card"))
    during_sign_ins("a new start code", lambda: office("make_staff_card_start_code"), new_pin)
    during_sign_ins("a removed phone", lambda: sql(f"delete from public.shared_phone where id = '{PHONE}'"), lambda: sql(ADD_PHONE))
    during_sign_ins("a role elsewhere",
                    lambda: sql(f"insert into public.staff_role (operator_id, user_id, role) values ('{OTHER}', '{DRIVER}', 'driver')"),
                    lambda: sql(f"delete from public.staff_role where operator_id = '{OTHER}' and user_id = '{DRIVER}'"))
    # A driver without an email address (server#393): one sign-in at a time.
    owner = f"delete from public.staff_role where user_id = '{DRIVER}'; update public.staff_role set role = 'owner' where user_id = '{EDITOR}';"
    s, r = call("/auth/v1/admin/users", {"id": NO_EMAIL, "email": f"driver-{RUN}@no-email.buspilot.invalid", "email_confirm": True}, key=SERVICE)
    assert s == 200, (s, r)
    sql(owner + f"select public.add_card_only_driver('{OP}', '{NO_EMAIL}', '{EDITOR}', 'No email')")
    DRIVER = NO_EMAIL
    new_pin("make_staff_card")
    n = count(8, pin="4711")
    check(n.get("ok", 0) >= 1 and set(n) <= {"ok", "busy"}, "8 sign-ins of a driver without an address at once: in or busy", n)
    n = count(1, pin="4711")
    check(n == {"ok": 1}, "and then it works at once", n)
    n = sql(f"""select count(*) from auth.users u where u.email like 'driver-%@no-email.buspilot.invalid' and u.created_at >= '{started}'""")
    check(n == "0", "no address and no stray account is left", n)

    check(returned_in_all and refused_in_all, "some sign-ins came first and some came too late",
          (returned_in_all, refused_in_all))
    time.sleep(2)  # the count is written with a delay
    check(sql(DEADLOCKS) == before, "no deadlock", (before, sql(DEADLOCKS)))
finally:
    for query in (f"delete from public.operator where id in ('{OP}', '{OTHER}')",
                  f"delete from auth.users where id in ('{EDITOR}', '{FIRST_DRIVER}', '{NO_EMAIL}')",
                  f"delete from private.card_session where user_id in ('{FIRST_DRIVER}', '{NO_EMAIL}')"):
        try:
            sql(query)
        except RuntimeError as e:
            check(False, "cleaning up", e)
sys.exit(f"{failed} failed" if failed else 0)
