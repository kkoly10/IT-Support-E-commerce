-- Recoverable, tenant-bound Personal Commands enrollment. Browser roles never
-- write enrollment proofs, invitations, or execution authority.
begin;

alter table public.computer_enrollments
  add column verification_source text not null default 'staff' check (verification_source in ('staff','hub_enrollment')),
  add column verification_receipt jsonb,
  add constraint computer_enrollment_id_org unique (id,organization_id);

-- The former evidence constraint required a human profile for every verified
-- endpoint. Automatic hub evidence has its own truthful provenance instead.
do $$
declare constraint_name text;
begin
  select conname into strict constraint_name from pg_catalog.pg_constraint
    where conrelid='public.computer_enrollments'::regclass and contype='c'
      and pg_catalog.pg_get_constraintdef(oid) like '%verified_by%';
  execute format('alter table public.computer_enrollments drop constraint %I',constraint_name);
end $$;
alter table public.computer_enrollments add constraint computer_enrollment_verification_evidence check (coalesce((
  (pc_device_id is null and verified_by is null and verified_at is null and verified_hostname is null
    and observed_at is null and verification_source='staff' and verification_receipt is null)
  or (pc_device_id ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    and verified_at is not null and observed_at is not null
    and (verified_hostname is null or length(btrim(verified_hostname)) between 1 and 255)
    and ((verification_source='staff' and verified_by is not null and verification_receipt is null)
      or (verification_source='hub_enrollment' and verified_by is null
        and jsonb_typeof(verification_receipt)='object'
        and verification_receipt->>'deviceId'=pc_device_id
        and verification_receipt->>'organizationId'=organization_id::text
        and verification_receipt->>'enrollmentId'=id::text)))
),false));

create table public.computer_setup_operations (
  enrollment_id uuid primary key,
  organization_id uuid not null,
  request_id uuid not null unique,
  requested_by uuid not null references public.profiles(id),
  integration_id text not null check (integration_id ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  invitation_hash text not null check (invitation_hash ~ '^[a-f0-9]{64}$'),
  invitation_expires_at timestamptz not null,
  request_input jsonb not null check (jsonb_typeof(request_input)='object'),
  desired_state text not null default 'active' check (desired_state in ('active','revoked')),
  phase text not null default 'preparing' check (phase in ('preparing','invited','consumed','expired','revoked')),
  provider_revision integer not null default 0 check (provider_revision>=0),
  provider_status jsonb,
  revoke_request_id uuid not null default gen_random_uuid() unique,
  revoked_at timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz not null default date_trunc('milliseconds',clock_timestamp()),
  updated_at timestamptz not null default clock_timestamp(),
  foreign key (enrollment_id,organization_id) references public.computer_enrollments(id,organization_id),
  check ((desired_state='revoked')=(revoked_at is not null)),
  check (provider_status is null or jsonb_typeof(provider_status)='object'),
  check (invitation_expires_at>created_at and invitation_expires_at<=created_at+interval '24 hours')
);
alter table public.computer_setup_operations enable row level security;
revoke all on public.computer_setup_operations from public,anon,authenticated,service_role;
grant select,insert,update on public.computer_setup_operations to service_role;

create table public.computer_diagnostic_authorizations (
  id uuid primary key,
  enrollment_id uuid not null references public.computer_setup_operations(enrollment_id),
  organization_id uuid not null references public.organizations(id),
  requested_by uuid not null references public.profiles(id),
  request_input jsonb not null check (jsonb_typeof(request_input)='object'),
  scope_kind text not null check (scope_kind in ('operator','service_order')),
  service_order_id uuid references public.service_orders(id),
  scope_evidence text not null check (length(btrim(scope_evidence)) between 12 and 2000),
  policy_id text not null default 'kocre-health-diagnostics-v1' check (policy_id='kocre-health-diagnostics-v1'),
  expected_revision integer not null check (expected_revision>=0),
  expires_at timestamptz not null,
  binding_id uuid unique references public.support_device_bindings(id),
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  closure_reason text check (closure_reason in ('expired','superseded','revoked','approval_invalid')),
  created_at timestamptz not null default date_trunc('milliseconds',clock_timestamp()),
  check ((scope_kind='service_order')=(service_order_id is not null)),
  check ((binding_id is null)=(confirmed_at is null)),
  check ((cancelled_at is null)=(closure_reason is null)),
  check (expires_at>created_at and expires_at<=created_at+interval '24 hours')
);
create unique index computer_diagnostic_pending on public.computer_diagnostic_authorizations(enrollment_id)
  where confirmed_at is null and cancelled_at is null;
alter table public.computer_diagnostic_authorizations enable row level security;
revoke all on public.computer_diagnostic_authorizations from public,anon,authenticated,service_role;
grant select,insert,update on public.computer_diagnostic_authorizations to service_role;

alter table public.support_device_bindings
  add column provider_kind text not null default 'legacy' check (provider_kind in ('legacy','integration')),
  add column provider_enrollment_id uuid references public.computer_setup_operations(enrollment_id),
  add column provider_integration_id text,
  add column provider_grant_revision integer,
  add constraint support_binding_provider_evidence check (coalesce((
    (provider_kind='legacy' and provider_enrollment_id is null and provider_integration_id is null and provider_grant_revision is null)
    or (provider_kind='integration' and provider_enrollment_id is not null
      and provider_integration_id ~ '^[a-z0-9][a-z0-9_-]{0,79}$'
      and provider_grant_revision>0 and approved_runbooks=array['health_diagnostics']::text[] and runbook_config='{}'::jsonb)
  ),false));

create or replace function computer_private.enrollment_guard()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  perform computer_private.lock_device(new.device_id);
  if tg_op='INSERT' then
    if new.status<>'requested' then raise exception 'computer_verification_required' using errcode='23514'; end if;
  else
    if (to_jsonb(new)-array['status','pc_device_id','verified_by','verified_at','verified_hostname','observed_at','revoked_by','revoked_at','verification_source','verification_receipt'])
      is distinct from (to_jsonb(old)-array['status','pc_device_id','verified_by','verified_at','verified_hostname','observed_at','revoked_by','revoked_at','verification_source','verification_receipt'])
      or old.status='revoked' and new is distinct from old
      or old.status=new.status and new is distinct from old
      or old.status='verified' and (
        new.status not in ('verified','revoked') or new.pc_device_id is distinct from old.pc_device_id
        or new.verified_by is distinct from old.verified_by or new.verified_at is distinct from old.verified_at
        or new.verified_hostname is distinct from old.verified_hostname or new.observed_at is distinct from old.observed_at
        or new.verification_source is distinct from old.verification_source or new.verification_receipt is distinct from old.verification_receipt)
      or old.status='requested' and new.status not in ('requested','verified','revoked') then
      raise exception 'computer_identity_immutable' using errcode='23514';
    end if;
  end if;
  if new.status='verified' then
    perform computer_private.lock_pc(new.pc_device_id);
    perform computer_private.assert_assignment(new.organization_id,new.device_id,new.pc_device_id,new.id);
    if new.verification_source='staff' and exists(select 1 from public.computer_setup_operations where enrollment_id=new.id) then
      raise exception 'computer_verification_source_conflict' using errcode='PT409';
    end if;
    if new.verification_source='hub_enrollment' and not exists(
      select 1 from public.computer_setup_operations s where s.enrollment_id=new.id and s.organization_id=new.organization_id
        and s.desired_state='active' and s.phase='consumed' and s.provider_status#>>'{device,id}'=new.pc_device_id
        and s.provider_status->>'integrationId'=new.verification_receipt->>'integrationId'
        and s.invitation_hash=new.verification_receipt->>'invitationHash'
    ) then raise exception 'computer_hub_proof_required' using errcode='23514'; end if;
  end if;
  return new;
end; $$;

create function public.computer_setup_prepare(p_actor uuid,p_request uuid,p_enrollment uuid,p_integration text,p_invitation_hash text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments; s public.computer_setup_operations; input jsonb; stamp timestamptz;
begin
  select * into e from public.computer_enrollments where id=p_enrollment;
  if not found then raise exception 'computer_not_found' using errcode='P0002'; end if;
  perform computer_private.actor(p_actor,e.organization_id);
  if p_request is null or p_integration is null or p_integration !~ '^[a-z0-9][a-z0-9_-]{0,79}$'
    or p_invitation_hash is null or p_invitation_hash !~ '^[a-f0-9]{64}$' or e.platform not in ('win32','darwin') then
    raise exception 'computer_setup_input_invalid' using errcode='22023';
  end if;
  input:=jsonb_build_object('actor',p_actor,'requestId',p_request,'enrollmentId',p_enrollment,
    'organizationId',e.organization_id,'integrationId',p_integration,'invitationHash',p_invitation_hash,'platform',e.platform);
  perform computer_private.lock_device(e.device_id);
  select * into e from public.computer_enrollments where id=p_enrollment for update;
  select * into s from public.computer_setup_operations where enrollment_id=p_enrollment for update;
  if found then
    if s.request_id<>p_request or s.request_input is distinct from input then
      raise exception 'computer_setup_request_conflict' using errcode='PT409';
    end if;
    if s.desired_state='revoked' or e.status='revoked' then raise exception 'computer_enrollment_revoked' using errcode='PT409'; end if;
    perform computer_private.scope(p_actor,e.organization_id,e.basis,e.service_order_id,e.scope_evidence);
    return to_jsonb(s);
  end if;
  if e.status<>'requested' then raise exception 'computer_setup_already_verified' using errcode='PT409'; end if;
  perform computer_private.scope(p_actor,e.organization_id,e.basis,e.service_order_id,e.scope_evidence);
  stamp:=date_trunc('milliseconds',clock_timestamp());
  insert into public.computer_setup_operations(enrollment_id,organization_id,request_id,requested_by,integration_id,
    invitation_hash,invitation_expires_at,request_input,created_at,updated_at)
    values(e.id,e.organization_id,p_request,p_actor,p_integration,p_invitation_hash,stamp+interval '24 hours',input,stamp,stamp)
    returning * into s;
  return to_jsonb(s);
end; $$;

-- Receipt identity is checked independently of HTTP transport. A pre-issue
-- revoke tombstone legitimately has no invitation metadata, but still has
-- exact integration, organization and enrollment identities.
create function computer_private.setup_proof(s public.computer_setup_operations,e public.computer_enrollments,p_status jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
declare tombstone boolean;
begin
  if jsonb_typeof(p_status) is distinct from 'object' or p_status->>'version' is distinct from '1'
    or p_status->>'integrationId' is distinct from s.integration_id
    or p_status->>'organizationId' is distinct from s.organization_id::text
    or p_status->>'enrollmentId' is distinct from s.enrollment_id::text
    or p_status->>'phase' is null or p_status->>'phase' not in ('invited','consumed','expired','revoked')
    or jsonb_typeof(p_status->'grant') is distinct from 'object'
    or coalesce(p_status#>>'{grant,revision}','') !~ '^[0-9]{1,9}$'
    or jsonb_typeof(p_status#>'{grant,active}') is distinct from 'boolean' then
    raise exception 'computer_setup_proof_invalid' using errcode='22023';
  end if;
  tombstone:=p_status->>'phase'='revoked' and p_status->>'issueRequestId' is null;
  if tombstone then
    if p_status->>'invitationHash' is not null or p_status->>'expiresAt' is not null or p_status->>'platform' is not null
      or p_status->>'consumedAt' is not null or p_status->>'device' is not null then
      raise exception 'computer_setup_proof_invalid' using errcode='22023';
    end if;
  elsif p_status->>'issueRequestId' is distinct from s.request_id::text
    or p_status->>'invitationHash' is distinct from s.invitation_hash
    or p_status->>'platform' is distinct from e.platform
    or p_status->>'label' is distinct from left(e.name,40)
    or p_status->>'expiresAt' is distinct from ((extract(epoch from s.invitation_expires_at)*1000)::bigint)::text then
    raise exception 'computer_setup_proof_invalid' using errcode='22023';
  end if;
  if p_status->>'phase'='consumed' and (
    coalesce(p_status#>>'{device,id}','') !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    or p_status#>>'{device,platform}' is distinct from e.platform
    or coalesce(p_status->>'consumedAt','') !~ '^[0-9]{13}$'
  ) then raise exception 'computer_setup_proof_invalid' using errcode='22023'; end if;
  if p_status->>'phase'='revoked' and (p_status#>>'{grant,active}'<>'false' or p_status->>'revokedAt' is null) then
    raise exception 'computer_setup_proof_invalid' using errcode='22023';
  end if;
end; $$;

create function public.computer_setup_record(p_actor uuid,p_enrollment uuid,p_status jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments; s public.computer_setup_operations; pc text; proof jsonb; stamp timestamptz;
begin
  select * into e from public.computer_enrollments where id=p_enrollment;
  if not found then raise exception 'computer_not_found' using errcode='P0002'; end if;
  perform computer_private.actor(p_actor,e.organization_id);
  perform computer_private.lock_device(e.device_id);
  select * into s from public.computer_setup_operations where enrollment_id=e.id for update;
  if not found then raise exception 'computer_setup_not_found' using errcode='P0002'; end if;
  perform computer_private.setup_proof(s,e,p_status);
  pc:=p_status#>>'{device,id}';
  if pc is not null then perform computer_private.lock_pc(pc); end if;
  select * into e from public.computer_enrollments where id=p_enrollment for update;
  -- Old reads cannot roll back a confirmed grant/revocation or consumption.
  if (p_status#>>'{grant,revision}')::integer<s.provider_revision or s.phase='revoked'
    or s.phase='consumed' and p_status->>'phase' in ('invited','expired') then return to_jsonb(s); end if;
  stamp:=clock_timestamp();
  update public.computer_setup_operations set phase=p_status->>'phase',provider_status=p_status,
    provider_revision=(p_status#>>'{grant,revision}')::integer,last_synced_at=stamp,updated_at=stamp,
    desired_state=case when p_status->>'phase'='revoked' or p_status#>>'{device,status}'='revoked' then 'revoked' else desired_state end,
    revoked_at=case when p_status->>'phase'='revoked' or p_status#>>'{device,status}'='revoked' then coalesce(revoked_at,stamp) else revoked_at end
    where enrollment_id=e.id returning * into s;
  if s.desired_state='revoked' then
    -- A hub-side revoke is equally authoritative for stopping future Kocre work.
    perform public.computer_disconnect(p_actor,e.id);
    return to_jsonb(s);
  end if;
  if s.phase='consumed' then
    perform computer_private.scope(p_actor,e.organization_id,e.basis,e.service_order_id,e.scope_evidence);
    if e.status='revoked' then raise exception 'computer_enrollment_revoked' using errcode='PT409'; end if;
    if e.status='verified' and (e.pc_device_id<>pc or e.verification_source<>'hub_enrollment') then
      raise exception 'computer_identity_immutable' using errcode='PT409';
    end if;
    perform computer_private.assert_assignment(e.organization_id,e.device_id,pc,e.id);
    if e.status='requested' then
      proof:=jsonb_build_object('integrationId',s.integration_id,'organizationId',e.organization_id,
        'enrollmentId',e.id,'issueRequestId',s.request_id,'invitationHash',s.invitation_hash,
        'consumedAt',p_status->'consumedAt','deviceId',pc);
      update public.computer_enrollments set status='verified',pc_device_id=pc,verified_by=null,verified_at=stamp,
        verified_hostname=null,observed_at=stamp,verification_source='hub_enrollment',verification_receipt=proof
        where id=e.id;
      update public.devices set os_family=e.platform,support_status='enrolled',updated_at=stamp
        where id=e.device_id and organization_id=e.organization_id;
    end if;
  end if;
  return to_jsonb(s);
end; $$;

create function public.computer_diagnostics_prepare(p_actor uuid,p_request uuid,p_enrollment uuid,p_evidence text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments; s public.computer_setup_operations; a public.computer_diagnostic_authorizations;
  o public.organizations; kind text; input jsonb; stamp timestamptz;
begin
  select * into e from public.computer_enrollments where id=p_enrollment;
  if not found then raise exception 'computer_not_found' using errcode='P0002'; end if;
  perform computer_private.actor(p_actor,e.organization_id,true);
  if p_request is null or p_evidence is null or length(btrim(p_evidence)) not between 12 and 2000 or p_evidence ~ '[[:cntrl:]]' then
    raise exception 'computer_setup_input_invalid' using errcode='22023'; end if;
  perform computer_private.lock_device(e.device_id);
  select * into e from public.computer_enrollments where id=e.id for update;
  select * into s from public.computer_setup_operations where enrollment_id=e.id for update;
  if not found or s.desired_state<>'active' or s.phase<>'consumed' or e.status<>'verified' or e.verification_source<>'hub_enrollment' then
    raise exception 'computer_setup_not_ready' using errcode='PT409'; end if;
  perform computer_private.scope(p_actor,e.organization_id,e.basis,e.service_order_id,e.scope_evidence);
  select * into o from public.organizations where id=e.organization_id for share;
  kind:=case when o.is_internal_test then 'operator' else 'service_order' end;
  if kind='service_order' and (o.client_status<>'active' or o.support_ready is distinct from true
    or not exists(select 1 from public.service_orders where id=e.service_order_id and organization_id=e.organization_id and status='active')) then
    raise exception 'computer_support_not_ready' using errcode='PT409'; end if;
  input:=jsonb_build_object('actor',p_actor,'requestId',p_request,'enrollmentId',e.id,'organizationId',e.organization_id,
    'scopeKind',kind,'scopeEvidence',p_evidence,'policyId','kocre-health-diagnostics-v1');
  select * into a from public.computer_diagnostic_authorizations where id=p_request;
  if found then
    if a.request_input is distinct from input then raise exception 'computer_setup_request_conflict' using errcode='PT409'; end if;
    if a.cancelled_at is not null then raise exception 'computer_diagnostics_closed' using errcode='PT409'; end if;
    return to_jsonb(a);
  end if;
  if exists(select 1 from public.computer_diagnostic_authorizations where enrollment_id=e.id and confirmed_at is null and cancelled_at is null) then
    raise exception 'computer_diagnostics_pending' using errcode='PT409'; end if;
  stamp:=date_trunc('milliseconds',clock_timestamp());
  insert into public.computer_diagnostic_authorizations(id,enrollment_id,organization_id,requested_by,request_input,
    scope_kind,service_order_id,scope_evidence,expected_revision,expires_at,created_at)
    values(p_request,e.id,e.organization_id,p_actor,input,kind,case when kind='service_order' then e.service_order_id else null end,
      p_evidence,s.provider_revision,stamp+interval '24 hours',stamp) returning * into a;
  return to_jsonb(a);
end; $$;

create function public.computer_diagnostics_confirm(p_actor uuid,p_request uuid,p_status jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare a public.computer_diagnostic_authorizations; e public.computer_enrollments; s public.computer_setup_operations;
  b public.support_device_bindings; stamp timestamptz;
begin
  select * into a from public.computer_diagnostic_authorizations where id=p_request;
  if not found then raise exception 'computer_setup_not_found' using errcode='P0002'; end if;
  perform computer_private.actor(p_actor,a.organization_id,true);
  if p_actor<>a.requested_by then raise exception 'computer_forbidden' using errcode='42501'; end if;
  select * into e from public.computer_enrollments where id=a.enrollment_id;
  perform computer_private.lock_device(e.device_id);
  perform computer_private.lock_pc(e.pc_device_id);
  select * into a from public.computer_diagnostic_authorizations where id=p_request for update;
  select * into s from public.computer_setup_operations where enrollment_id=e.id for update;
  perform computer_private.setup_proof(s,e,p_status);
  if a.binding_id is not null then return to_jsonb(a); end if;
  if a.cancelled_at is not null or s.desired_state<>'active' or e.status<>'verified' or p_status->>'phase'<>'consumed'
    or p_status#>>'{device,id}' is distinct from e.pc_device_id then
    raise exception 'computer_enrollment_revoked' using errcode='PT409'; end if;
  perform computer_private.scope(p_actor,e.organization_id,e.basis,e.service_order_id,e.scope_evidence);
  if a.scope_kind='operator' and not exists(select 1 from public.organizations where id=a.organization_id and is_internal_test)
    or a.scope_kind='service_order' and (
      not exists(select 1 from public.organizations where id=a.organization_id and client_status='active' and support_ready=true)
      or not exists(select 1 from public.service_orders where id=a.service_order_id and organization_id=a.organization_id and status='active')) then
    raise exception 'computer_support_not_ready' using errcode='PT409'; end if;
  if p_status#>>'{grant,policyId}' is distinct from a.policy_id
    or p_status#>>'{grant,revision}' is distinct from (a.expected_revision+1)::text
    or p_status#>>'{grant,expiresAt}' is distinct from ((extract(epoch from a.expires_at)*1000)::bigint)::text
    or p_status#>>'{grant,active}' is distinct from 'true' or p_status#>>'{grant,revokedAt}' is not null
    or a.expires_at<=clock_timestamp() or s.provider_revision>a.expected_revision+1 then
    raise exception 'computer_grant_proof_invalid' using errcode='PT409'; end if;
  stamp:=clock_timestamp();
  update public.support_device_bindings set revoked_at=stamp where device_id=e.device_id and revoked_at is null;
  insert into public.support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,runbook_config,
    scope_kind,service_order_id,scope_evidence,approved_by,expires_at,provider_kind,provider_enrollment_id,provider_integration_id,provider_grant_revision)
    values(e.organization_id,e.device_id,e.pc_device_id,array['health_diagnostics']::text[],'{}'::jsonb,
      a.scope_kind,a.service_order_id,a.scope_evidence,p_actor,a.expires_at,'integration',e.id,s.integration_id,a.expected_revision+1)
    returning * into b;
  update public.computer_diagnostic_authorizations set binding_id=b.id,confirmed_at=stamp where id=a.id returning * into a;
  update public.computer_setup_operations set provider_status=p_status,provider_revision=a.expected_revision+1,
    last_synced_at=stamp,updated_at=stamp where enrollment_id=e.id;
  return to_jsonb(a);
end; $$;

-- Reconcile a previously approved intent before allowing a replacement. An
-- expired or provably superseded grant is terminal; an uncertain live request
-- remains pending. A confirmed grant uses its real, stored staff approval.
create function public.computer_diagnostics_reconcile(p_actor uuid,p_enrollment uuid,p_status jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments; s public.computer_setup_operations; a public.computer_diagnostic_authorizations;
  reason text; confirmed jsonb;
begin
  select * into e from public.computer_enrollments where id=p_enrollment;
  if not found then raise exception 'computer_not_found' using errcode='P0002'; end if;
  perform computer_private.actor(p_actor,e.organization_id,true);
  perform computer_private.lock_device(e.device_id);
  if e.pc_device_id is not null then perform computer_private.lock_pc(e.pc_device_id); end if;
  select * into s from public.computer_setup_operations where enrollment_id=e.id for update;
  if not found then raise exception 'computer_setup_not_found' using errcode='P0002'; end if;
  perform computer_private.setup_proof(s,e,p_status);
  if (p_status#>>'{grant,revision}')::integer<s.provider_revision then
    raise exception 'computer_grant_proof_invalid' using errcode='PT409'; end if;
  select * into a from public.computer_diagnostic_authorizations where enrollment_id=e.id and confirmed_at is null and cancelled_at is null for update;
  if not found then return jsonb_build_object('state',case when s.desired_state='revoked' then 'revoked' else 'none' end); end if;
  if s.desired_state='revoked' or e.status='revoked' or p_status->>'phase'='revoked' then reason:='revoked';
  elsif a.expires_at<=clock_timestamp() then reason:='expired';
  elsif not exists(select 1 from public.profiles where id=a.requested_by and role::text in ('admin','super_admin'))
    or exists(select 1 from public.organizations where id=a.organization_id and client_status in ('paused','former'))
    or a.scope_kind='operator' and not exists(select 1 from public.organizations where id=a.organization_id and is_internal_test)
    or a.scope_kind='service_order' and (
      not exists(select 1 from public.organizations where id=a.organization_id and client_status='active' and support_ready=true)
      or not exists(select 1 from public.service_orders where id=a.service_order_id and organization_id=a.organization_id and status='active')) then reason:='approval_invalid';
  elsif p_status->>'phase'='consumed' and p_status#>>'{device,id}'=e.pc_device_id
    and p_status#>>'{grant,policyId}'=a.policy_id
    and p_status#>>'{grant,revision}'=(a.expected_revision+1)::text
    and p_status#>>'{grant,expiresAt}'=((extract(epoch from a.expires_at)*1000)::bigint)::text
    and p_status#>>'{grant,active}'='true' and p_status#>>'{grant,revokedAt}' is null then
    confirmed:=public.computer_diagnostics_confirm(a.requested_by,a.id,p_status);
    return jsonb_build_object('state','confirmed','authorization',confirmed);
  elsif (p_status#>>'{grant,revision}')::integer>a.expected_revision then reason:='superseded';
  else return jsonb_build_object('state','pending','authorization',to_jsonb(a)); end if;
  update public.computer_diagnostic_authorizations set cancelled_at=clock_timestamp(),closure_reason=reason where id=a.id returning * into a;
  return jsonb_build_object('state',reason,'authorization',to_jsonb(a));
end; $$;

create or replace function public.computer_disconnect(p_actor uuid,p_enrollment uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e public.computer_enrollments; target text; stamp timestamptz;
begin
  select * into e from public.computer_enrollments where id=p_enrollment;
  if not found then raise exception 'computer_not_found' using errcode='P0002'; end if;
  perform computer_private.actor(p_actor,e.organization_id);
  perform computer_private.lock_device(e.device_id);
  for target in select pc_device_id from public.computer_enrollments where id=e.id and pc_device_id is not null
    union select pc_device_id from public.support_device_bindings where device_id=e.device_id and revoked_at is null
    order by 1 loop perform computer_private.lock_pc(target); end loop;
  select * into e from public.computer_enrollments where id=p_enrollment for update;
  stamp:=clock_timestamp();
  update public.computer_setup_operations set desired_state='revoked',revoked_at=coalesce(revoked_at,stamp),updated_at=stamp
    where enrollment_id=e.id and desired_state<>'revoked';
  update public.computer_diagnostic_authorizations set cancelled_at=stamp,closure_reason='revoked'
    where enrollment_id=e.id and cancelled_at is null and confirmed_at is null;
  update public.support_device_bindings set revoked_at=stamp where device_id=e.device_id and revoked_at is null;
  if e.status='revoked' then return to_jsonb(e); end if;
  update public.computer_enrollments set status='revoked',revoked_by=p_actor,revoked_at=stamp where id=e.id returning * into e;
  update public.devices set support_status='retired',is_attended_only=true,unattended_access_approved=false,
    unattended_approved_at=null,unattended_approved_by_user_id=null,updated_at=stamp where id=e.device_id;
  return to_jsonb(e);
end; $$;

-- A QA-only grant must stop being usable if an operator converts the account
-- out of internal-test status. Historical explicit operator bindings retain
-- their original semantics; this is limited to the new integration authority.
create or replace function public.support_assert_execution(p_job_id uuid,p_worker_id text,p_fence bigint,p_binding_id uuid,p_runbook_id text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; b public.support_device_bindings;
begin
  j:=support_private.lock_job(p_job_id,p_worker_id,p_fence);
  select * into b from public.support_device_bindings where id=p_binding_id for update;
  if not found or b.organization_id <> j.organization_id or b.device_id is distinct from j.device_id or b.id is distinct from j.device_binding_id
    or b.revoked_at is not null or b.expires_at<=clock_timestamp() or not p_runbook_id=any(b.approved_runbooks)
    or not exists(select 1 from public.profiles where id=b.approved_by and role::text in ('admin','super_admin'))
    or exists(select 1 from public.organizations where id=j.organization_id and client_status in ('paused','former'))
    or b.provider_kind='integration' and b.scope_kind='operator'
      and not exists(select 1 from public.organizations where id=j.organization_id and is_internal_test=true) then
    raise exception 'support_execution_scope_denied' using errcode='42501';
  end if;
  if b.scope_kind='service_order' and (
    not exists(select 1 from public.service_orders where id=b.service_order_id and organization_id=j.organization_id and status='active')
    or not exists(select 1 from public.organizations where id=j.organization_id and client_status='active' and support_ready=true)
  ) then
    raise exception 'support_execution_scope_denied' using errcode='42501';
  end if;
  return jsonb_build_object('job',to_jsonb(j),'binding',to_jsonb(b));
end; $$;

revoke all on function computer_private.setup_proof(public.computer_setup_operations,public.computer_enrollments,jsonb) from public,anon,authenticated;
grant execute on function computer_private.setup_proof(public.computer_setup_operations,public.computer_enrollments,jsonb) to service_role;
revoke all on function public.computer_setup_prepare(uuid,uuid,uuid,text,text),public.computer_setup_record(uuid,uuid,jsonb),
  public.computer_diagnostics_prepare(uuid,uuid,uuid,text),public.computer_diagnostics_confirm(uuid,uuid,jsonb),public.computer_diagnostics_reconcile(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.computer_setup_prepare(uuid,uuid,uuid,text,text),public.computer_setup_record(uuid,uuid,jsonb),
  public.computer_diagnostics_prepare(uuid,uuid,uuid,text),public.computer_diagnostics_confirm(uuid,uuid,jsonb),public.computer_diagnostics_reconcile(uuid,uuid,jsonb) to service_role;

comment on table public.computer_setup_operations is 'Private durable enrollment intent and authenticated hub proof. No invitation plaintext or endpoint credential. Revocation is monotonic.';
comment on table public.computer_diagnostic_authorizations is 'Staff-approved finite health-only grants; internal operator scope does not assert commercial support readiness.';
comment on column public.computer_enrollments.verification_source is 'Staff adoption or authenticated invitation consumption; a hub proof never invents a human verifier.';
commit;
