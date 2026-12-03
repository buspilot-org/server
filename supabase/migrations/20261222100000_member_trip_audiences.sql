-- Riders see which of their own audiences a live trip belongs to (server#127),
-- so the rider app can offer a team follow (server#122) on the right trips.
--
-- Only rows of an audience the rider is an active member of, and only for
-- trips the rider may see: other audiences of the same trip stay hidden
-- (staff still read and write every row through "staff choose audiences of
-- their trips").

create policy "members see their own audiences of visible trips" on public.trip_instance_audience
  for select to authenticated
  using (private.is_member(audience_id) and private.trip_instance_access(trip_instance_id) >= 1);
