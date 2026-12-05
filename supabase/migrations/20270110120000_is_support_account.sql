-- Whether the signed-in user is a Buspilot support account (office#98).
--
-- Office shows a support account its own text while no operator has given
-- support access, instead of "ask an owner to add you". It only tells users
-- about themselves; private.is_support_agent() stays closed to clients.

create function public.is_support_account()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_support_agent()
$$;

comment on function public.is_support_account() is
  'Whether the signed-in user is a Buspilot support account (office#98, server#189). False for everyone else.';

revoke execute on function public.is_support_account() from public, anon;
grant execute on function public.is_support_account() to authenticated, service_role;
