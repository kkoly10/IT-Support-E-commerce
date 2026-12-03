-- Customer computer registration and staff-verified existing endpoint adoption.
-- This does not issue Personal Commands invitations, install software, activate
-- a service order, or create execution authority. All writes use trusted RPCs.
begin;

create schema computer_private;
revoke all on schema computer_private from public, anon, authenticated;
grant usage on schema computer_private to service_role;

create table public.computer_enrollments (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id),
  device_id uuid not null,
  requested_by uuid not null references public.profiles(id),
  name text not null check (length(btrim(name)) between 2 and 100),
  platform text not null check (platform in ('win32','darwin','linux')),
  basis text not null check (basis in ('operator','service_order')),
  service_order_id uuid references public.service_orders(id),
  scope_evidence text not null default '' check (length(scope_evidence) <= 2000),
  registration_input jsonb not null check (jsonb_typeof(registration_input) = 'object'),
  status text not null default 'requested' check (status in ('requested','verified','revoked')),
  pc_device_id text,
  verified_by uuid references public.profiles(id),
  verified_at timestamptz,
  verified_hostname text,
  observed_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  revoked_by uuid references public.profiles(id),
  revoked_at timestamptz,
  foreign key (device_id, organization_id) references public.devices(id, organization_id),
  check ((basis = 'service_order') = (service_order_id is not null)),
  check (basis <> 'operator' or length(btrim(scope_evidence)) >= 12),
  check (
    (pc_device_id is null and verified_by is null and verified_at is null and verified_hostname is null and observed_at is null)
    or (pc_device_id is not null and pc_device_id ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
      and verified_by is not null and verified_at is not null
      and (verified_hostname is null or length(btrim(verified_hostname)) between 1 and 255) and observed_at is not null)
  ),
  check ((status = 'requested' and pc_device_id is null)
    or (status = 'verified' and pc_device_id is not null) or status = 'revoked'),
  check ((status = 'revoked') = (revoked_at is not null and revoked_by is not null)),
  check (status = 'revoked' or (revoked_at is null and revoked_by is null))
);
create unique index computer_enrollment_current_device
  on public.computer_enrollments(device_id) where status <> 'revoked';
create unique index computer_enrollment_current_pc
  on public.computer_enrollments(pc_device_id) where status = 'verified';
create index computer_enrollment_org_history
  on public.computer_enrollments(organization_id, created_at desc);
alter table public.computer_enrollments enable row level security;
revoke all on public.computer_enrollments from public, anon, authenticated, service_role;
grant select, insert, update on public.computer_enrollments to service_role;

-- Legacy browser grants included TRUNCATE/TRIGGER as well as ordinary writes.
-- Keep the existing tenant SELECT policies, but make device writes server-owned.
revoke all on public.devices from public, anon, authenticated;
grant select on public.devices to authenticated;

create function computer_private.actor(p_actor uuid, p_organization uuid, p_staff boolean default false)
returns public.profiles language plpgsql security invoker set search_path = '' as $$
declare a public.profiles;
begin
  if not support_private.is_service_writer() then
    raise exception 'computer_forbidden' using errcode='42501';
  end if;
  select * into a from public.profiles where id=p_actor for share;
  if not found then raise exception 'computer_actor_invalid' using errcode='42501'; end if;
  if a.role::text not in ('admin','super_admin') and
    (p_staff or a.organization_id is distinct from p_organization) then
    raise exception 'computer_forbidden' using errcode='42501';
  end if;
  return a;
end; $$;

create function computer_private.scope(p_actor uuid,p_organization uuid,p_basis text,p_service_order uuid,p_evidence text)
returns void language plpgsql security invoker set search_path = '' as $$
declare o public.organizations; so public.service_orders;
begin
  select * into o from public.organizations where id=p_organization for share;
  if not found or o.client_status in ('paused','former') then
    raise exception 'computer_organization_unavailable' using errcode='42501';
  end if;
  if p_basis='operator' then
    if p_service_order is not null or length(btrim(coalesce(p_evidence,''))) < 12
      or not exists(select 1 from public.profiles where id=p_actor and role::text in ('admin','super_admin')) then
      raise exception 'computer_forbidden' using errcode='42501';
    end if;
  elsif p_basis='service_order' then
    select * into so from public.service_orders where id=p_service_order and organization_id=p_organization for share;
    if not found or so.status not in ('accepted','onboarding','active') then
      raise exception 'computer_onboarding_required' using errcode='42501';
    end if;
  else
    raise exception 'computer_input_invalid' using errcode='22023';
  end if;
end; $$;

-- Every enrollment/binding mutation acquires the device key before the PC key.
-- The shared PC key serializes assignments even when the devices/tenants differ.
create function computer_private.lock_device(p_device uuid)
returns void language sql security invoker set search_path = '' as $$
  select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-computer-device:' || p_device::text,0));
$$;
create function computer_private.lock_pc(p_pc text)
returns void language sql security invoker set search_path = '' as $$
  select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-computer-pc:' || lower(p_pc),0));
$$;

create function computer_private.assert_assignment(p_organization uuid,p_device uuid,p_pc text,p_enrollment uuid)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if exists(select 1 from public.computer_enrollments where status='verified' and pc_device_id=p_pc and id<>p_enrollment)
    or exists(select 1 from public.support_device_bindings where revoked_at is null and (
      (lower(pc_device_id)=p_pc and (organization_id<>p_organization or device_id<>p_device))
      or (device_id=p_device and pc_device_id<>p_pc))) then
    raise exception 'computer_pc_already_assigned' using errcode='23505';
  end if;
end; $$;

create function computer_private.enrollment_guard()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  perform computer_private.lock_device(new.device_id);
  if tg_op='INSERT' then
    if new.status<>'requested' then raise exception 'computer_verification_required' using errcode='23514'; end if;
  else
    if (to_jsonb(new)-array['status','pc_device_id','verified_by','verified_at','verified_hostname','observed_at','revoked_by','revoked_at'])
      is distinct from (to_jsonb(old)-array['status','pc_device_id','verified_by','verified_at','verified_hostname','observed_at','revoked_by','revoked_at'])
      or old.status='revoked' and new is distinct from old
      or old.status=new.status and new is distinct from old
      or old.status='verified' and (
        new.status not in ('verified','revoked') or new.pc_device_id is distinct from old.pc_device_id
        or new.verified_by is distinct from old.verified_by or new.verified_at is distinct from old.verified_at
        or new.verified_hostname is distinct from old.verified_hostname or new.observed_at is distinct from old.observed_at)
      or old.status='requested' and new.status not in ('requested','verified','revoked') then
      raise exception 'computer_identity_immutable' using errcode='23514';
    end if;
  end if;
  if new.status='verified' then
    perform computer_private.lock_pc(new.pc_device_id);
    perform computer_private.assert_assignment(new.organization_id,new.device_id,new.pc_device_id,new.id);
  end if;
  return new;
end; $$;
create trigger computer_enrollment_guard before insert or update on public.computer_enrollments
  for each row execute function computer_private.enrollment_guard();

-- This supplements, and does not replace or weaken, support_private.binding_guard.
-- Existing legacy bindings remain valid. Once an enrollment record exists for a
-- device, new execution bindings require its current verified, matching identity.
create function computer_private.binding_guard()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments;
begin
  perform computer_private.lock_device(new.device_id);
  perform computer_private.lock_pc(new.pc_device_id);
  if exists(select 1 from public.computer_enrollments where status='verified' and pc_device_id=lower(new.pc_device_id)
    and (organization_id<>new.organization_id or device_id<>new.device_id)) then
    raise exception 'computer_pc_already_assigned' using errcode='23505';
  end if;
  if exists(select 1 from public.computer_enrollments where device_id=new.device_id) then
    select * into e from public.computer_enrollments where device_id=new.device_id and status<>'revoked';
    if not found then raise exception 'computer_enrollment_revoked' using errcode='55000'; end if;
    if e.status<>'verified' then raise exception 'computer_verification_required' using errcode='55000'; end if;
    if e.organization_id<>new.organization_id or e.pc_device_id<>new.pc_device_id then
      raise exception 'computer_pc_already_assigned' using errcode='23505';
    end if;
  end if;
  return new;
end; $$;
create trigger support_binding_computer_guard before insert on public.support_device_bindings
  for each row execute function computer_private.binding_guard();

create function public.computer_register(
  p_actor uuid,p_request uuid,p_organization uuid,p_name text,p_platform text,
  p_basis text,p_service_order uuid,p_scope_evidence text,p_existing_device uuid default null
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare a public.profiles; e public.computer_enrollments; d public.devices; registration jsonb;
begin
  a:=computer_private.actor(p_actor,p_organization);
  if p_request is null or p_organization is null or p_name is null or length(btrim(p_name)) not between 2 and 100
    or p_name ~ '[[:cntrl:]]' or p_platform is null or p_platform not in ('win32','darwin','linux')
    or p_basis is null or p_basis not in ('operator','service_order')
    or p_scope_evidence is null or length(p_scope_evidence)>2000 then
    raise exception 'computer_input_invalid' using errcode='22023';
  end if;
  if p_existing_device is not null and a.role::text not in ('admin','super_admin') then
    raise exception 'computer_forbidden' using errcode='42501';
  end if;
  registration:=jsonb_build_object('actor',p_actor,'requested',p_request,'organization',p_organization,
    'name',p_name,'platform',p_platform,'basis',p_basis,'serviceOrder',p_service_order,
    'scopeEvidence',p_scope_evidence,'existingDevice',p_existing_device);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-computer-request:' || p_request::text,0));
  select * into e from public.computer_enrollments where id=p_request;
  if found then
    if e.requested_by<>p_actor or e.registration_input is distinct from registration then
      raise exception 'computer_request_conflict' using errcode='23505';
    end if;
    return to_jsonb(e);
  end if;
  -- A separate organization advisory key bounds concurrent request IDs. The
  -- scope's FOR SHARE row lock is compatible with a binding INSERT's FK lock;
  -- FOR UPDATE here would invert that FK's order during existing-device adoption.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-computer-org:' || p_organization::text,0));
  perform computer_private.scope(p_actor,p_organization,p_basis,p_service_order,p_scope_evidence);
  if (select count(*) from public.computer_enrollments where organization_id=p_organization and status='requested')>=20 then
    raise exception 'computer_pending_limit' using errcode='54000';
  end if;
  if p_existing_device is not null then
    perform computer_private.lock_device(p_existing_device);
    select * into d from public.devices where id=p_existing_device and organization_id=p_organization for update;
    if not found then raise exception 'computer_forbidden' using errcode='42501'; end if;
    if exists(select 1 from public.computer_enrollments where device_id=d.id and status<>'revoked') then
      raise exception 'computer_device_already_registered' using errcode='23505';
    end if;
  else
    insert into public.devices(organization_id,created_by_user_id,name,os_family,support_status,is_attended_only,unattended_access_approved)
      values(p_organization,p_actor,btrim(p_name),p_platform,'pending_enrollment',true,false) returning * into d;
  end if;
  insert into public.computer_enrollments(id,organization_id,device_id,requested_by,name,platform,basis,service_order_id,scope_evidence,registration_input)
    values(p_request,p_organization,d.id,p_actor,btrim(p_name),p_platform,p_basis,p_service_order,p_scope_evidence,registration) returning * into e;
  -- Do not infer completed installation from an editable legacy device status.
  update public.devices set support_status='pending_enrollment',updated_at=clock_timestamp() where id=d.id;
  return to_jsonb(e);
end; $$;

create function public.computer_verify(
  p_actor uuid,p_enrollment uuid,p_pc_device text,p_platform text,p_hostname text,p_observed_at timestamptz
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments; now_at timestamptz;
begin
  select * into e from public.computer_enrollments where id=p_enrollment;
  if not found then raise exception 'computer_not_found' using errcode='P0002'; end if;
  perform computer_private.actor(p_actor,e.organization_id,true);
  perform computer_private.scope(p_actor,e.organization_id,e.basis,e.service_order_id,e.scope_evidence);
  if p_pc_device is null or p_pc_device !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    or p_platform is distinct from e.platform
    or p_hostname is not null and (length(btrim(p_hostname)) not between 1 and 255 or p_hostname ~ '[[:cntrl:]]') then
    raise exception 'computer_observation_invalid' using errcode='22023';
  end if;
  perform computer_private.lock_device(e.device_id);
  perform computer_private.lock_pc(p_pc_device);
  select * into e from public.computer_enrollments where id=p_enrollment for update;
  now_at:=clock_timestamp();
  if p_observed_at is null or not isfinite(p_observed_at) or p_observed_at>now_at or p_observed_at<now_at-interval '30 seconds' then
    raise exception 'computer_observation_invalid' using errcode='22023';
  end if;
  if e.status='revoked' then raise exception 'computer_enrollment_revoked' using errcode='55000'; end if;
  if e.status='verified' and e.pc_device_id<>p_pc_device then
    raise exception 'computer_identity_immutable' using errcode='23514';
  end if;
  perform computer_private.assert_assignment(e.organization_id,e.device_id,p_pc_device,e.id);
  if e.status='verified' then return to_jsonb(e); end if;
  update public.computer_enrollments set status='verified',pc_device_id=p_pc_device,verified_by=p_actor,
    verified_at=now_at,verified_hostname=btrim(p_hostname),observed_at=p_observed_at where id=e.id returning * into e;
  -- The restricted provider intentionally omits hostname. Preserve legacy
  -- metadata when absent, but retain NULL in verified_hostname as the evidence.
  update public.devices set hostname=coalesce(btrim(p_hostname),hostname),os_family=p_platform,support_status='enrolled',
    last_seen_at=p_observed_at,updated_at=now_at where id=e.device_id and organization_id=e.organization_id;
  return to_jsonb(e);
end; $$;

create function public.computer_disconnect(p_actor uuid,p_enrollment uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments; target text; now_at timestamptz;
begin
  select * into e from public.computer_enrollments where id=p_enrollment;
  if not found then raise exception 'computer_not_found' using errcode='P0002'; end if;
  -- Any confirmed portal member of this organization may stop its support
  -- access. Email confirmation is checked by the API; editable contact flags
  -- confer no authority here. Offboarding remains possible while paused/former.
  perform computer_private.actor(p_actor,e.organization_id);
  perform computer_private.lock_device(e.device_id);
  for target in select pc_device_id from public.computer_enrollments where id=e.id and pc_device_id is not null
    union select pc_device_id from public.support_device_bindings where device_id=e.device_id and revoked_at is null
    order by 1 loop
    perform computer_private.lock_pc(target);
  end loop;
  select * into e from public.computer_enrollments where id=p_enrollment for update;
  if e.status='revoked' then return to_jsonb(e); end if;
  now_at:=clock_timestamp();
  update public.support_device_bindings set revoked_at=now_at where device_id=e.device_id and revoked_at is null;
  update public.computer_enrollments set status='revoked',revoked_by=p_actor,revoked_at=now_at where id=e.id returning * into e;
  update public.devices set support_status='retired',is_attended_only=true,unattended_access_approved=false,
    unattended_approved_at=null,unattended_approved_by_user_id=null,updated_at=now_at where id=e.device_id;
  -- Never rewrite support history or mark an external action cancelled/resolved.
  return to_jsonb(e);
end; $$;

revoke all on all functions in schema computer_private from public, anon, authenticated;
grant execute on all functions in schema computer_private to service_role;
revoke all on function public.computer_register(uuid,uuid,uuid,text,text,text,uuid,text,uuid) from public, anon, authenticated;
revoke all on function public.computer_verify(uuid,uuid,text,text,text,timestamptz) from public, anon, authenticated;
revoke all on function public.computer_disconnect(uuid,uuid) from public, anon, authenticated;
grant execute on function public.computer_register(uuid,uuid,uuid,text,text,text,uuid,text,uuid) to service_role;
grant execute on function public.computer_verify(uuid,uuid,text,text,text,timestamptz) to service_role;
grant execute on function public.computer_disconnect(uuid,uuid) to service_role;

comment on table public.computer_enrollments is
  'Private registration and verified exact-endpoint identity; not an installer invitation, execution grant, or commercial activation.';
comment on column public.computer_enrollments.registration_input is
  'Immutable private RPC input for exact idempotency, including operator scope evidence; never expose to customer responses.';
comment on function public.computer_disconnect(uuid,uuid) is
  'Revokes Kocre enrollment and execution bindings atomically. Does not revoke the separate PC owner identity or cancel an OS action already dispatched.';

commit;
