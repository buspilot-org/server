-- A follow moved to the trip that takes over (server#487). On its own: a new
-- value can't be used in the transaction that adds it.
alter type public.follow_notice_kind add value if not exists 'moved';
