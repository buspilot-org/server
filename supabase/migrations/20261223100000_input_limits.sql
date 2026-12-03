-- Size limits for user input (server#98).
--
-- Until now most text and jsonb columns, the number of follows per device,
-- trigger_value, the stop and audience lists of RPCs and device.push_token
-- had no limit of their own (threat model: D-INPUT-SIZE). This migration
-- caps them in the database, so the Data API, the RPCs and the engine's
-- writes all meet the same limits. The caps are far above normal use and
-- above the largest value in the hosted demo project when this was written
-- (GTFS-JP imports included: longest stop name 100 characters, longest
-- pattern 97 stops), so nothing that works today is refused.
--
-- Two kinds of error, so the apps can tell the rider or staff what to do:
--
-- * Too long (text, names in each language, lists inside a jsonb value):
--   check constraints named <table>_<column>_size. A write that breaks one
--   fails with 23514 (check_violation) and the constraint name in the
--   error (PostgREST: "code": "23514", "message" names the constraint).
--   Checklist answers (written by submit_checklist): 22023, message
--   'answer too long (at most 1000 characters)'.
-- * Too many rows of one kind (follows per device, routes per follow,
--   stops per pattern or live trip, audiences per live trip, items per
--   checklist): 54000 (program_limit_exceeded) with the message
--   'limit exceeded: <what>' and hint 'limit:<key>:<number>', for example
--   hint 'limit:follows_per_device:100'. Counted after each statement, so
--   an RPC that writes a whole list (save_pattern_stops, save_live_trip,
--   follow_stop) is refused as a whole and changes nothing. Two writes in
--   parallel can together go a few rows over a count limit; that is fine
--   for a limit meant against abuse.
--
-- The limits (characters, not bytes; a name in several languages is
-- checked per language, and at most 10 languages):
--
--   names that GTFS imports write too (not truncated by the importer):
--     operator, route, stop, trip headsign                             500
--   other names: audience, live trip title, checklist, checklist item
--     and choice labels, link labels                                   200
--   post title                                                         200
--   post body                                                        10000
--   stop notes, checklist item help                                   2000
--   route short name, vehicle name                                     100
--   calendar name, pattern name (the importer cuts it at 200)          200
--   invite code label, vehicle credential label, calendar exception
--     reason, tag uid                                                  200
--   planned shift note                                                2000
--   GTFS ids (route, stop, trip, calendar, shape)                      255
--   operator timezone, plan                                             64
--   operator link url                                                 2048
--   branding urls                                                     2048
--   operator languages                                                  10
--   device.push_token                                                 1024
--   checklist choice options                                            50
--   checklist text answer                                             1000
--   route recording: suggested stops                                   500
--   subscription.trigger_value: minutes 1-120, stops 1-50
--
--   follows (subscription rows) per device                             100
--   routes per follow (subscription_route)                              50
--   stops per pattern (pattern_stop)                                   500
--   planned stops per live trip (trip_instance_stop)                   200
--   audiences per live trip (trip_instance_audience)                    50
--   items per checklist (checklist_item)                               100
--
-- Columns only the service role writes (engine and gtfs state, snapshots
-- in follow_notice, checklist_record, trip_track) are bounded by their
-- sources and get no limit of their own.

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- A multilingual text (private.is_i18n_text) whose every language value has
-- at most p_max characters, with at most 10 languages. Null passes (the
-- column's own check decides about null).
create function private.i18n_within(p_value jsonb, p_max integer)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_value is null
    or jsonb_typeof(p_value) <> 'object'
    or (
      (select count(*) from jsonb_object_keys(p_value)) <= 10
      and not exists (
        select 1 from jsonb_each_text(p_value) e(key, val)
         where char_length(e.val) > p_max
      )
    )
$$;

comment on function private.i18n_within(jsonb, integer) is
  'True when a multilingual text has at most 10 languages and each value has at most p_max characters (server#98).';

-- Every value of a flat jsonb object has at most p_max characters (as text).
create function private.json_values_within(p_value jsonb, p_max integer)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_value is null
    or jsonb_typeof(p_value) <> 'object'
    or not exists (
      select 1 from jsonb_each_text(p_value) e(key, val) where char_length(e.val) > p_max
    )
$$;

-- Checklist choices: at most 50, each value and label within the name limit.
create function private.checklist_options_within(p_options jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_options is null
    or jsonb_typeof(p_options) <> 'array'
    or (
      jsonb_array_length(p_options) <= 50
      and not exists (
        select 1 from jsonb_array_elements(p_options) o
         where not private.i18n_within(o -> 'label', 200)
            or char_length(o ->> 'value') > 200
      )
    )
$$;

-- Raises the count-limit error (54000) the apps recognise by its hint.
create function private.raise_limit(p_what text, p_key text, p_max integer)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  raise exception 'limit exceeded: % (at most %)', p_what, p_max
    using errcode = 'program_limit_exceeded', hint = format('limit:%s:%s', p_key, p_max);
end;
$$;

revoke execute on function private.i18n_within(jsonb, integer) from public;
revoke execute on function private.json_values_within(jsonb, integer) from public;
revoke execute on function private.checklist_options_within(jsonb) from public;
-- Check constraints run as the writing role, like private.is_i18n_text.
grant execute on function
  private.i18n_within(jsonb, integer),
  private.json_values_within(jsonb, integer),
  private.checklist_options_within(jsonb)
  to anon, authenticated, service_role;
revoke execute on function private.raise_limit(text, text, integer) from public;

-- -----------------------------------------------------------------------------
-- Text and jsonb sizes
-- -----------------------------------------------------------------------------

alter table public.operator
  add constraint operator_name_size check (private.i18n_within(name, 500)),
  add constraint operator_timezone_size check (char_length(timezone) <= 64),
  add constraint operator_plan_size check (char_length(plan) <= 64),
  add constraint operator_languages_size check (cardinality(languages) <= 10),
  add constraint operator_branding_size check (private.json_values_within(branding, 2048));

alter table public.operator_link
  add constraint operator_link_label_size check (private.i18n_within(label, 200)),
  add constraint operator_link_url_size check (char_length(url) <= 2048);

alter table public.audience
  add constraint audience_name_size check (private.i18n_within(name, 200));

alter table public.route
  add constraint route_name_size check (private.i18n_within(name, 500)),
  add constraint route_short_name_size check (char_length(short_name) <= 100),
  add constraint route_gtfs_id_size check (char_length(gtfs_id) <= 255);

alter table public.stop
  add constraint stop_name_size check (private.i18n_within(name, 500)),
  add constraint stop_notes_size check (private.i18n_within(notes, 2000)),
  add constraint stop_gtfs_id_size check (char_length(gtfs_id) <= 255);

alter table public.trip
  add constraint trip_headsign_size check (private.i18n_within(headsign, 500)),
  add constraint trip_gtfs_id_size check (char_length(gtfs_id) <= 255);

alter table public.trip_pattern
  add constraint trip_pattern_name_size check (char_length(name) <= 200);

alter table public.service_calendar
  add constraint service_calendar_name_size check (char_length(name) <= 200),
  add constraint service_calendar_gtfs_id_size check (char_length(gtfs_id) <= 255);

alter table public.calendar_exception
  add constraint calendar_exception_reason_size check (char_length(reason) <= 200);

alter table public.shape
  add constraint shape_gtfs_id_size check (char_length(gtfs_id) <= 255);

alter table public.trip_instance
  add constraint trip_instance_title_size check (private.i18n_within(title, 200));

alter table public.post
  add constraint post_title_size check (private.i18n_within(title, 200)),
  add constraint post_body_size check (private.i18n_within(body, 10000));

alter table public.vehicle
  add constraint vehicle_name_size check (char_length(name) <= 100);

alter table public.vehicle_credential
  add constraint vehicle_credential_label_size check (char_length(label) <= 200),
  add constraint vehicle_credential_token_hash_size check (char_length(token_hash) <= 200);

alter table public.tag
  add constraint tag_tag_uid_size check (char_length(tag_uid) <= 200);

alter table public.invite_code
  add constraint invite_code_label_size check (char_length(label) <= 200);

alter table public.planned_shift
  add constraint planned_shift_note_size check (char_length(note) <= 2000);

alter table public.checklist
  add constraint checklist_name_size check (private.i18n_within(name, 200));

alter table public.checklist_item
  add constraint checklist_item_label_size check (private.i18n_within(label, 200)),
  add constraint checklist_item_help_size check (private.i18n_within(help, 2000)),
  add constraint checklist_item_options_size check (private.checklist_options_within(options)),
  add constraint checklist_item_expected_size check (
    jsonb_typeof(expected) <> 'array' or jsonb_array_length(expected) <= 50
  );

alter table public.route_recording
  add constraint route_recording_suggested_stops_size check (
    jsonb_typeof(suggested_stops) <> 'array'
    or (jsonb_array_length(suggested_stops) <= 500 and octet_length(suggested_stops::text) <= 262144)
  );

alter table public.device
  add constraint device_push_token_size check (char_length(push_token) <= 1024);

-- Minutes or stops before the bus arrives. The rider app offers far less;
-- above this the alert would come before the trip starts anyway.
alter table public.subscription
  add constraint subscription_trigger_value_size check (
    trigger_value <= case trigger when 'stops' then 50 else 120 end
  );

-- Free-text checklist answers. submit_checklist stores each answer in
-- checklist_record.answers ([{item_id, key, label, kind, value, ok}, ...]);
-- a text answer is the only value a person types.
create function private.check_checklist_answers()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (
    select 1 from jsonb_array_elements(new.answers) a
     where jsonb_typeof(a -> 'value') = 'string'
       and char_length(a ->> 'value') > 1000
  ) then
    raise exception 'answer too long (at most 1000 characters)'
      using errcode = 'invalid_parameter_value', hint = 'limit:checklist_answer:1000';
  end if;
  return new;
end;
$$;

revoke execute on function private.check_checklist_answers() from public;

create trigger checklist_record_answers_size
  before insert or update of answers on public.checklist_record
  for each row execute function private.check_checklist_answers();

-- -----------------------------------------------------------------------------
-- Number of rows per parent
-- -----------------------------------------------------------------------------
-- Statement-level triggers with transition tables: one count per parent
-- touched by the statement, so a GTFS import of thousands of pattern stops
-- costs one grouped query, not one per row.

-- Follows per device.
create function private.limit_follows_per_device()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from (select distinct device_id from new_rows) n
     where (select count(*) from public.subscription s where s.device_id = n.device_id) > 100
  ) then
    perform private.raise_limit('follows per device', 'follows_per_device', 100);
  end if;
  return null;
end;
$$;

-- Routes per follow.
create function private.limit_routes_per_follow()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from (select distinct subscription_id from new_rows) n
     where (select count(*) from public.subscription_route r where r.subscription_id = n.subscription_id) > 50
  ) then
    perform private.raise_limit('routes per follow', 'routes_per_follow', 50);
  end if;
  return null;
end;
$$;

-- Stops per pattern.
create function private.limit_stops_per_pattern()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from (select distinct pattern_id from new_rows) n
     where (select count(*) from public.pattern_stop p where p.pattern_id = n.pattern_id) > 500
  ) then
    perform private.raise_limit('stops per pattern', 'stops_per_pattern', 500);
  end if;
  return null;
end;
$$;

-- Planned stops per live trip.
create function private.limit_stops_per_live_trip()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from (select distinct trip_instance_id from new_rows) n
     where (select count(*) from public.trip_instance_stop s where s.trip_instance_id = n.trip_instance_id) > 200
  ) then
    perform private.raise_limit('stops per live trip', 'stops_per_live_trip', 200);
  end if;
  return null;
end;
$$;

-- Audiences per live trip.
create function private.limit_audiences_per_live_trip()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from (select distinct trip_instance_id from new_rows) n
     where (select count(*) from public.trip_instance_audience a where a.trip_instance_id = n.trip_instance_id) > 50
  ) then
    perform private.raise_limit('audiences per live trip', 'audiences_per_live_trip', 50);
  end if;
  return null;
end;
$$;

-- Items per checklist.
create function private.limit_items_per_checklist()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from (select distinct checklist_id from new_rows) n
     where (select count(*) from public.checklist_item i where i.checklist_id = n.checklist_id) > 100
  ) then
    perform private.raise_limit('items per checklist', 'items_per_checklist', 100);
  end if;
  return null;
end;
$$;

revoke execute on function private.limit_follows_per_device() from public;
revoke execute on function private.limit_routes_per_follow() from public;
revoke execute on function private.limit_stops_per_pattern() from public;
revoke execute on function private.limit_stops_per_live_trip() from public;
revoke execute on function private.limit_audiences_per_live_trip() from public;
revoke execute on function private.limit_items_per_checklist() from public;

-- Inserts and updates (an update could move rows to another parent); one
-- trigger per event, as transition tables require.
create trigger subscription_limit_ins after insert on public.subscription
  referencing new table as new_rows for each statement execute function private.limit_follows_per_device();
create trigger subscription_limit_upd after update on public.subscription
  referencing new table as new_rows for each statement execute function private.limit_follows_per_device();

create trigger subscription_route_limit_ins after insert on public.subscription_route
  referencing new table as new_rows for each statement execute function private.limit_routes_per_follow();
create trigger subscription_route_limit_upd after update on public.subscription_route
  referencing new table as new_rows for each statement execute function private.limit_routes_per_follow();

create trigger pattern_stop_limit_ins after insert on public.pattern_stop
  referencing new table as new_rows for each statement execute function private.limit_stops_per_pattern();
create trigger pattern_stop_limit_upd after update on public.pattern_stop
  referencing new table as new_rows for each statement execute function private.limit_stops_per_pattern();

create trigger trip_instance_stop_limit_ins after insert on public.trip_instance_stop
  referencing new table as new_rows for each statement execute function private.limit_stops_per_live_trip();
create trigger trip_instance_stop_limit_upd after update on public.trip_instance_stop
  referencing new table as new_rows for each statement execute function private.limit_stops_per_live_trip();

create trigger trip_instance_audience_limit_ins after insert on public.trip_instance_audience
  referencing new table as new_rows for each statement execute function private.limit_audiences_per_live_trip();
create trigger trip_instance_audience_limit_upd after update on public.trip_instance_audience
  referencing new table as new_rows for each statement execute function private.limit_audiences_per_live_trip();

create trigger checklist_item_limit_ins after insert on public.checklist_item
  referencing new table as new_rows for each statement execute function private.limit_items_per_checklist();
create trigger checklist_item_limit_upd after update on public.checklist_item
  referencing new table as new_rows for each statement execute function private.limit_items_per_checklist();
