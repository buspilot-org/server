-- Reissue an invite code (editors): for a lost sheet.
--
-- Codes are stored only as a hash and shown once (invite_codes migration), so
-- a lost sheet cannot be reprinted. Reissuing swaps the code in one step:
-- a new code for the same audience with the same label, expiry and max uses
-- (uses start at 0), and the old code is revoked. Memberships made with the
-- old code are NOT revoked: riders who already joined stay. To also remove
-- them, use revoke_invite_code(id, true) instead.
--
-- Revoked or expired codes are refused (errcode 22023): create a new code
-- instead. A used-up code can be reissued; the new code starts at 0 uses.

create function public.reissue_invite_code(p_invite_code_id uuid)
returns table (invite_code_id uuid, code text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_old public.invite_code%rowtype;
  v_code text;
  v_id uuid;
begin
  -- Check the editor role before locking, so callers cannot lock other
  -- operators' rows (this function bypasses RLS).
  if not coalesce(private.can_edit((select ic.operator_id from public.invite_code ic where ic.id = p_invite_code_id)), false) then
    raise exception 'invite code not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  -- Lock the old row so two parallel reissues cannot both succeed.
  select * into v_old
    from public.invite_code ic
   where ic.id = p_invite_code_id
   for update;
  if not found then  -- deleted in the meantime
    raise exception 'invite code not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  if v_old.revoked_at is not null then
    raise exception 'invite code is already revoked: create a new code instead'
      using errcode = 'invalid_parameter_value';
  end if;
  if v_old.expires_at is not null and v_old.expires_at <= now() then
    raise exception 'invite code has expired: create a new code instead'
      using errcode = 'invalid_parameter_value';
  end if;

  v_code := private.generate_invite_code();
  insert into public.invite_code (operator_id, audience_id, code_hash, label, expires_at, max_uses, created_by)
  values (v_old.operator_id, v_old.audience_id, private.hash_invite_code(v_code),
          v_old.label, v_old.expires_at, v_old.max_uses, auth.uid())
  returning id into v_id;

  -- Only the code: memberships made with it stay active.
  update public.invite_code set revoked_at = now() where id = v_old.id;

  return query select v_id, v_code;
end;
$$;

comment on function public.reissue_invite_code(uuid) is
  'Replaces an active invite code with a new one (same audience, label, expiry and max uses; uses 0) and revokes the old code without revoking its memberships, in one transaction (editors). Returns the new plain code once.';

revoke execute on function public.reissue_invite_code(uuid) from public, anon;
grant execute on function public.reissue_invite_code(uuid) to authenticated;
