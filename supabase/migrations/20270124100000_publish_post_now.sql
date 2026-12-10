-- "Publish now" with the database's time (server#261, office#124).
--
-- Office sent the browser's time as `published_at` for "publish now". A
-- browser clock ahead of the database kept the post from riders for a
-- moment, and the timed-post job (20270123100000_catalog_timed_posts.sql)
-- then counted it once more; a clock behind dated it in the past.
--
--   select * from publish_post_now(p_post)
--
-- sets `published_at = now()` on a draft or a post scheduled for later and
-- returns the post. Office saves the post (a new one as a draft) and then
-- calls this for "now". A post already published (`published_at` reached)
-- is left as it is and returned: it is already visible, and moving its
-- time would only reorder the news list.
--
-- Security invoker: the update goes through the post's RLS, so only owners
-- and editors of the post's operator (policy "editors write posts") can
-- publish. An unknown post, or one the caller may not edit, raises P0002
-- ("post not found"; PostgREST answers 404), the same for both. A post whose
-- `expires_at` is not after now() fails the table's check (23514) and stays
-- a draft.
--
-- Everything else is an ordinary update of the post, so it behaves as
-- before: the catalog-version and change-log triggers count a draft that
-- becomes published once (a draft write counts nothing), with `changed_at`
-- equal to the new `published_at`, so the timed-post job does not count it
-- again; the engine pushes a post with `send_push` when `published_at` is
-- reached, whichever write set it (news_push: it polls, there is no
-- trigger).
--
-- Two calls for the same post at nearly the same time: the second waits for
-- the first's row lock and checks the post again. If its transaction began
-- before the first's, the first's time is still after its now(), so it
-- updates the post once more (to its own, slightly earlier, now()). That
-- counts one extra version, which is harmless; the post is pushed once.

create function public.publish_post_now(p_post uuid)
returns public.post
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v public.post;
begin
  update public.post
     set published_at = now()
   where id = p_post
     and (published_at is null or published_at > now())
  returning * into v;
  if found then
    return v;
  end if;
  -- Already published, or not a post the caller may edit.
  select * into v from public.post where id = p_post and private.can_edit(operator_id);
  if not found then
    raise exception 'post not found' using errcode = 'P0002';
  end if;
  return v;
end;
$$;

comment on function public.publish_post_now(uuid) is
  'Publishes a draft or scheduled post now, with the database''s time (server#261). An already published post is returned unchanged. Caller''s rights: owners and editors of the post''s operator (RLS); otherwise P0002.';

revoke execute on function public.publish_post_now(uuid) from public, anon;
grant execute on function public.publish_post_now(uuid) to authenticated;
