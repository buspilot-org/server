-- What an operator would publish as GTFS-JP, for Office's page (server#44,
-- office#32): the routes and stops in private.gtfs_export_scope(), so staff
-- see the same filter the export uses. Staff only; names come from the tables
-- they already read.
create function public.gtfs_export_preview(p_operator_id uuid)
returns table (kind text, id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  with scope as materialized (
    select distinct s.pattern_id, s.route_id
      from private.gtfs_export_scope(p_operator_id) s
     where private.is_staff(p_operator_id)
  )
  select 'route', s.route_id from scope s group by s.route_id
  union all
  select 'stop', ps.stop_id
    from public.pattern_stop ps
   where ps.pattern_id in (select s.pattern_id from scope s)
   group by ps.stop_id
$$;

comment on function public.gtfs_export_preview(uuid) is
  'Staff: the routes and stops the operator''s GTFS-JP file would contain (kind route or stop).';

revoke execute on function public.gtfs_export_preview(uuid) from public, anon;
grant execute on function public.gtfs_export_preview(uuid) to authenticated;
