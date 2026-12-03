-- New written offers activate the account when the designated client accepts
-- the exact immutable offer. Payment, agreement execution, endpoint readiness,
-- and existing support execution grants remain independent facts.
-- Existing service orders retain their manual activation workflow.

alter table public.organizations
  add column is_internal_test boolean not null default false;

alter table public.service_orders
  add column activation_mode text not null default 'manual'
    check (activation_mode in ('manual','acceptance')),
  add column terms_version text,
  add column terms_text text,
  add column terms_hash text,
  add column offer_snapshot jsonb,
  add column offer_hash text,
  add column is_internal_test boolean not null default false,
  add column setup_completed_at timestamptz,
  add column setup_completed_by uuid references auth.users(id) on delete set null,
  add constraint service_orders_acceptance_terms check (
    (activation_mode='manual' and terms_version is null and terms_text is null
      and terms_hash is null and offer_snapshot is null and offer_hash is null)
    or (activation_mode='acceptance' and terms_version is not null and terms_version='offer-terms-v1'
      and terms_text is not null and terms_hash is not null and offer_hash is not null and offer_snapshot is not null
      and char_length(terms_text) between 20 and 20000
      and terms_hash ~ '^[0-9a-f]{64}$' and offer_hash ~ '^[0-9a-f]{64}$'
      and jsonb_typeof(offer_snapshot)='object')
  );

comment on column public.organizations.is_internal_test is
  'Server-owned internal QA provenance. Public signup cannot choose this flag. No billing or operational readiness is implied.';
comment on column public.service_orders.activation_mode is
  'manual preserves pre-existing activation semantics; acceptance activates only the account when the exact offer is accepted.';
comment on column public.service_orders.offer_snapshot is
  'Immutable published commercial scope, prices, designated signer, request context and exact offer terms. Hash is SHA-256 of this PostgreSQL JSONB text.';

create table public.service_order_requests (
  id uuid primary key,
  actor_id uuid not null,
  organization_id uuid not null references public.organizations(id),
  order_id uuid not null references public.service_orders(id),
  action text not null,
  client_payload jsonb not null check (jsonb_typeof(client_payload)='object'),
  result jsonb not null check (jsonb_typeof(result)='object'),
  created_at timestamptz not null default now()
);
alter table public.service_order_requests enable row level security;
revoke all on public.service_order_requests from public,anon,authenticated,service_role;
grant select,insert on public.service_order_requests to service_role;

-- Also remove inherited TRUNCATE/TRIGGER/REFERENCES grants. Browser clients
-- may inspect their orders; all writes use checked service-only functions.
revoke all on public.service_orders from public,anon,authenticated;
grant select on public.service_orders to authenticated;
grant select,insert,update on public.service_orders to service_role;
drop policy if exists service_orders_tenant_read on public.service_orders;
create policy service_orders_tenant_read on public.service_orders
for select to authenticated using (
  exists(select 1 from public.profiles p where p.id=(select auth.uid())
    and (p.role::text in ('admin','super_admin') or p.organization_id=service_orders.organization_id))
);

create or replace function public.prevent_direct_commercial_activation()
returns trigger language plpgsql security invoker set search_path='' as $$
declare writer boolean := current_setting('role',true) in ('service_role','postgres')
  or (coalesce(current_setting('role',true),'none')='none'
    and exists(select 1 from pg_catalog.pg_roles where rolname=session_user and rolsuper));
begin
  if not coalesce(writer,false) then
    if tg_op='INSERT' then
      if new.is_internal_test is distinct from false or new.support_ready is distinct from false
        or new.onboarding_status is distinct from 'not_started'
        or new.client_status is distinct from 'lead'
        or new.agreement_status is distinct from 'none'
        or new.payment_status is distinct from 'none' or new.support_activated_at is not null
        or new.plan::text not in ('pending','starter') then
        raise exception 'activation_commercial_write_forbidden' using errcode='42501';
      end if;
    elsif new.is_internal_test is distinct from old.is_internal_test
      or new.support_ready is distinct from old.support_ready
      or new.onboarding_status is distinct from old.onboarding_status
      or new.client_status is distinct from old.client_status
      or new.plan is distinct from old.plan
      or new.agreement_status is distinct from old.agreement_status
      or new.payment_status is distinct from old.payment_status
      or new.support_activated_at is distinct from old.support_activated_at then
      raise exception 'activation_commercial_write_forbidden' using errcode='42501';
    end if;
  end if;
  return new;
end; $$;
drop trigger if exists tr_prevent_direct_commercial_activation on public.organizations;
create trigger tr_prevent_direct_commercial_activation before insert or update on public.organizations
for each row execute function public.prevent_direct_commercial_activation();

create function support_private.offer_snapshot(o public.service_orders)
returns jsonb language sql immutable security invoker set search_path='' as $$
  select jsonb_build_object(
    'id',o.id,'organization_id',o.organization_id,'activation_mode',o.activation_mode,
    'service_key',o.service_key,'supported_users',o.supported_users,
    'authorized_signer_user_id',o.authorized_signer_user_id,'price_version',o.price_version,
    'monthly_cents',o.monthly_cents,'setup_cents',o.setup_cents,'one_time_cents',o.one_time_cents,
    'pricing_explanation',o.pricing_explanation,'scope_summary',o.scope_summary,
    'exclusions',o.exclusions,'external_costs',o.external_costs,'support_window',o.support_window,
    'quote_valid_until_utc',o.quote_valid_until at time zone 'UTC',
    'offered_at_utc',o.offered_at at time zone 'UTC','offered_by',o.offered_by,
    'source_selection',o.source_selection,'terms_version',o.terms_version,
    'terms_text',o.terms_text,'terms_hash',o.terms_hash,'is_internal_test',o.is_internal_test
  );
$$;

create function support_private.service_order_guard()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if not support_private.is_service_writer() then
    raise exception 'activation_service_only' using errcode='42501';
  end if;
  if tg_op='UPDATE' and new.activation_mode is distinct from old.activation_mode then
    raise exception 'activation_offer_immutable' using errcode='23514';
  end if;
  if new.activation_mode='acceptance' then
    if tg_op='INSERT' then
      if new.status<>'offered' or new.revision<>0 or new.accepted_at is not null
        or new.accepted_by is not null or new.accepted_name is not null
        or new.activated_at is not null or new.activated_by is not null
        or new.agreement_reference is not null or new.agreement_verified_at is not null
        or new.agreement_verified_by is not null or new.payment_reference is not null
        or new.payment_verified_at is not null or new.payment_verified_by is not null
        or new.onboarding_started_at is not null or new.onboarding_started_by is not null
        or new.setup_completed_at is not null or new.setup_completed_by is not null
        or new.check_evidence<>'{}'::jsonb
        or new.is_internal_test is distinct from (select o.is_internal_test from public.organizations o where o.id=new.organization_id)
      then raise exception 'activation_invalid_offer' using errcode='23514'; end if;
      new.terms_hash := encode(sha256(convert_to(new.terms_text,'UTF8')),'hex');
      new.offer_snapshot := support_private.offer_snapshot(new);
      new.offer_hash := encode(sha256(convert_to(new.offer_snapshot::text,'UTF8')),'hex');
    else
      if support_private.offer_snapshot(new) is distinct from old.offer_snapshot
        or new.offer_snapshot is distinct from old.offer_snapshot
        or new.offer_hash is distinct from old.offer_hash then
        raise exception 'activation_offer_immutable' using errcode='23514';
      end if;
      if old.accepted_at is not null and (new.accepted_at is distinct from old.accepted_at
        or new.accepted_by is distinct from old.accepted_by or new.accepted_name is distinct from old.accepted_name
        or new.activated_at is distinct from old.activated_at or new.activated_by is distinct from old.activated_by
        or new.onboarding_started_at is distinct from old.onboarding_started_at
        or new.onboarding_started_by is distinct from old.onboarding_started_by) then
        raise exception 'activation_acceptance_immutable' using errcode='23514';
      end if;
      if new.revision<>old.revision+1 then
        raise exception 'activation_revision_conflict' using errcode='40001';
      end if;
      if new.status is distinct from old.status and not
        (old.status='offered' and new.status in ('active','declined','withdrawn')) then
        raise exception 'activation_invalid_state' using errcode='55000';
      end if;
    end if;
    if new.status='active' and (new.accepted_at is null or new.accepted_by is null
      or new.accepted_by<>new.authorized_signer_user_id or coalesce(char_length(btrim(new.accepted_name)),0)<2
      or new.activated_at is distinct from new.accepted_at or new.activated_by is distinct from new.accepted_by) then
      raise exception 'activation_invalid_acceptance' using errcode='23514';
    end if;
    if new.is_internal_test and (new.payment_reference is not null or new.payment_verified_at is not null) then
      raise exception 'activation_internal_test_billing_disabled' using errcode='55000';
    end if;
  end if;
  return new;
end; $$;
create trigger service_order_guard before insert or update on public.service_orders
for each row execute function support_private.service_order_guard();

create function support_private.service_order_request_guard()
returns trigger language plpgsql security invoker set search_path='' as $$
begin raise exception 'activation_receipt_immutable' using errcode='23514'; end; $$;
create trigger service_order_request_guard before update or delete on public.service_order_requests
for each row execute function support_private.service_order_request_guard();

create function support_private.activation_actor(p_actor uuid,p_organization uuid)
returns public.profiles language plpgsql security invoker set search_path='' as $$
declare a public.profiles;
begin
  if not support_private.is_service_writer() then
    raise exception 'activation_service_only' using errcode='42501';
  end if;
  select * into a from public.profiles where id=p_actor for share;
  if not found or a.organization_id is null or a.role::text not in ('client','admin','super_admin') then
    raise exception 'activation_actor_invalid' using errcode='42501';
  end if;
  if a.role::text='client' and a.organization_id<>p_organization then
    raise exception 'activation_forbidden' using errcode='42501';
  end if;
  return a;
end; $$;

create function support_private.activation_check_keys(p_service text)
returns text[] language sql immutable security invoker set search_path='' as $$
select case p_service
  when 'one_time' then array['primary_contact','issue_scope','session_scheduled']
  when 'remote' then array['primary_contact','support_test','access_review']
  when 'managed' then array['primary_contact','support_test','access_review','endpoint_enrolled','patch_baseline']
  when 'secure' then array['primary_contact','support_test','access_review','endpoint_enrolled','patch_baseline','endpoint_protection','recovery_scope']
  when 'custom' then array['primary_contact','written_scope','handoff_test']
  else array[]::text[] end;
$$;

create function public.service_order_publish(
  p_actor uuid,p_request uuid,p_organization uuid,p_expected_discovery jsonb,p_offer jsonb,p_client_payload jsonb
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare a public.profiles; org public.organizations; signer public.profiles;
  prior public.service_order_requests; o public.service_orders; result jsonb;
  stamp timestamptz := statement_timestamp();
begin
  a := support_private.activation_actor(p_actor,p_organization);
  if a.role::text not in ('admin','super_admin') then raise exception 'activation_forbidden' using errcode='42501'; end if;
  if p_request is null or jsonb_typeof(p_client_payload) is distinct from 'object'
    or octet_length(p_client_payload::text)>65536 then
    raise exception 'activation_invalid_request' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('service-order-request:'||p_request::text,0));
  select * into prior from public.service_order_requests where id=p_request;
  if found then
    if prior.actor_id<>p_actor or prior.organization_id<>p_organization or prior.action<>'offer'
      or prior.client_payload is distinct from p_client_payload then
      raise exception 'activation_request_conflict' using errcode='23505';
    end if;
    return prior.result;
  end if;
  select * into org from public.organizations where id=p_organization for update;
  if not found then raise exception 'activation_organization_not_found' using errcode='P0002'; end if;
  if org.client_status='active' then raise exception 'activation_already_active' using errcode='55000'; end if;
  if org.client_status is null or org.client_status not in ('lead','onboarding') then
    raise exception 'activation_organization_ineligible' using errcode='55000';
  end if;
  if org.discovery_profile is distinct from p_expected_discovery then
    raise exception 'activation_request_changed' using errcode='40001';
  end if;
  if exists(select 1 from public.service_orders where organization_id=org.id
    and status in ('offered','accepted','onboarding','active')) then
    raise exception 'activation_current_order_exists' using errcode='23505';
  end if;
  if jsonb_typeof(p_offer) is distinct from 'object' or p_offer->>'activation_mode' is distinct from 'acceptance'
    or p_offer->>'terms_version' is distinct from 'offer-terms-v1'
    or jsonb_typeof(p_offer->'terms_text') is distinct from 'string'
    or char_length(btrim(p_offer->>'terms_text')) not between 20 and 20000
    or p_offer->>'service_key' is null or p_offer->>'service_key' not in ('one_time','remote','managed','secure','custom')
    or coalesce(p_offer->>'supported_users','') !~ '^[0-9]{1,3}$'
    or (p_offer->>'supported_users')::integer not between 1 and 250
    or char_length(coalesce(p_offer->>'scope_summary','')) not between 12 and 8000
    or char_length(coalesce(p_offer->>'exclusions',''))>4000
    or char_length(coalesce(p_offer->>'external_costs',''))>4000
    or char_length(coalesce(p_offer->>'support_window','')) not between 1 and 500
    or char_length(coalesce(p_offer->>'pricing_explanation',''))>500
    or char_length(coalesce(p_offer->>'price_version','')) not between 1 and 100
    or coalesce(p_offer->>'authorized_signer_user_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or (p_offer - array['activation_mode','terms_version','terms_text','service_key','supported_users',
      'authorized_signer_user_id','price_version','monthly_cents','setup_cents','one_time_cents',
      'scope_summary','exclusions','external_costs','support_window','pricing_explanation'])<>'{}'::jsonb then
    raise exception 'activation_invalid_offer' using errcode='22023';
  end if;
  select * into signer from public.profiles where id=(p_offer->>'authorized_signer_user_id')::uuid for share;
  if not found or signer.role::text<>'client' or signer.organization_id is distinct from org.id then
    raise exception 'activation_signer_invalid' using errcode='42501';
  end if;
  insert into public.service_orders(
    organization_id,service_key,supported_users,authorized_signer_user_id,price_version,
    monthly_cents,setup_cents,one_time_cents,pricing_explanation,scope_summary,exclusions,
    external_costs,support_window,source_selection,quote_valid_until,offered_at,offered_by,
    activation_mode,terms_version,terms_text,is_internal_test
  ) values (
    org.id,p_offer->>'service_key',(p_offer->>'supported_users')::integer,signer.id,p_offer->>'price_version',
    (p_offer->>'monthly_cents')::integer,(p_offer->>'setup_cents')::integer,(p_offer->>'one_time_cents')::integer,
    coalesce(p_offer->>'pricing_explanation',''),p_offer->>'scope_summary',coalesce(p_offer->>'exclusions',''),
    coalesce(p_offer->>'external_costs',''),p_offer->>'support_window',
    jsonb_build_object('service',p_offer->>'service_key','users',(p_offer->>'supported_users')::integer,
      'request_context',org.discovery_profile),stamp+interval '30 days',stamp,a.id,
    'acceptance','offer-terms-v1',btrim(p_offer->>'terms_text'),org.is_internal_test
  ) returning * into o;
  result := jsonb_build_object('accepted',true,'requestId',p_request,'order',to_jsonb(o));
  insert into public.service_order_requests(id,actor_id,organization_id,order_id,action,client_payload,result)
  values(p_request,a.id,org.id,o.id,'offer',p_client_payload,result);
  return result;
end; $$;

create function public.service_order_action(
  p_actor uuid,p_request uuid,p_organization uuid,p_order uuid,p_expected_revision integer,p_action text,p_payload jsonb
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare a public.profiles; org public.organizations; prior public.service_order_requests;
  o public.service_orders; result jsonb; exact_payload jsonb; stamp timestamptz:=statement_timestamp();
  key text; ref text; customer_action boolean; allowed_keys text[];
begin
  a := support_private.activation_actor(p_actor,p_organization);
  customer_action := p_action in ('accept','decline');
  if p_action not in ('accept','decline','withdraw','record_agreement','record_payment','verify_check','complete_setup')
    or p_action is null or p_request is null or p_order is null or p_expected_revision is null or p_expected_revision<0
    or jsonb_typeof(p_payload) is distinct from 'object' or octet_length(p_payload::text)>65536 then
    raise exception 'activation_invalid_request' using errcode='22023';
  end if;
  if (customer_action and a.role::text<>'client') or (not customer_action and a.role::text not in ('admin','super_admin')) then
    raise exception 'activation_forbidden' using errcode='42501';
  end if;
  exact_payload := jsonb_build_object('orderId',p_order,'expectedRevision',p_expected_revision,'payload',p_payload);
  perform pg_advisory_xact_lock(hashtextextended('service-order-request:'||p_request::text,0));
  select * into prior from public.service_order_requests where id=p_request;
  if found then
    if prior.actor_id<>p_actor or prior.organization_id<>p_organization or prior.order_id<>p_order
      or prior.action<>p_action or prior.client_payload is distinct from exact_payload then
      raise exception 'activation_request_conflict' using errcode='23505';
    end if;
    return prior.result;
  end if;
  select * into org from public.organizations where id=p_organization for update;
  if not found then raise exception 'activation_organization_not_found' using errcode='P0002'; end if;
  select * into o from public.service_orders where id=p_order and organization_id=org.id for update;
  if not found then raise exception 'activation_order_not_found' using errcode='P0002'; end if;
  if o.activation_mode<>'acceptance' then raise exception 'activation_legacy_order' using errcode='55000'; end if;
  if customer_action and a.id<>o.authorized_signer_user_id then raise exception 'activation_signer_invalid' using errcode='42501'; end if;
  if o.revision<>p_expected_revision then raise exception 'activation_revision_conflict' using errcode='40001'; end if;
  if (p_action in ('accept','decline','withdraw') and o.status<>'offered')
    or (p_action in ('record_agreement','record_payment','verify_check','complete_setup') and o.status<>'active') then
    raise exception 'activation_invalid_state' using errcode='55000';
  end if;
  allowed_keys := case p_action
    when 'accept' then array['acknowledged','acceptedName','termsVersion','termsHash','offerHash']
    when 'record_agreement' then array['attested','reference']
    when 'record_payment' then array['attested','reference']
    when 'verify_check' then array['checkKey','evidence'] else array[]::text[] end;
  if (p_payload-allowed_keys)<>'{}'::jsonb then raise exception 'activation_invalid_request' using errcode='22023'; end if;
  if o.is_internal_test and p_action='record_payment' then
    raise exception 'activation_internal_test_billing_disabled' using errcode='55000';
  end if;
  if p_action='accept' then
    if org.client_status is null or org.client_status not in ('lead','onboarding') then
      raise exception 'activation_organization_ineligible' using errcode='55000';
    end if;
    if o.quote_valid_until<=stamp then raise exception 'activation_offer_expired' using errcode='55000'; end if;
    if p_payload->'acknowledged' is distinct from 'true'::jsonb
      or jsonb_typeof(p_payload->'acceptedName') is distinct from 'string'
      or char_length(btrim(p_payload->>'acceptedName')) not between 2 and 120 then
      raise exception 'activation_acknowledgement_required' using errcode='22023';
    end if;
    if p_payload->>'termsVersion' is distinct from o.terms_version
      or p_payload->>'termsHash' is distinct from o.terms_hash
      or p_payload->>'offerHash' is distinct from o.offer_hash then
      raise exception 'activation_terms_changed' using errcode='40001';
    end if;
    update public.service_orders set status='active',accepted_at=stamp,accepted_by=a.id,
      accepted_name=btrim(p_payload->>'acceptedName'),activated_at=stamp,activated_by=a.id,
      onboarding_started_at=stamp,onboarding_started_by=a.id,revision=revision+1,updated_at=stamp
      where id=o.id returning * into o;
    update public.organizations set plan=o.service_key::public.plan_tier,team_size=o.supported_users,
      client_status='active',onboarding_status='in_progress',support_ready=false,updated_at=stamp
      where id=org.id;
  elsif p_action in ('decline','withdraw') then
    update public.service_orders set status=case p_action when 'decline' then 'declined' else 'withdrawn' end,
      revision=revision+1,updated_at=stamp where id=o.id returning * into o;
  elsif p_action in ('record_agreement','record_payment') then
    ref := btrim(p_payload->>'reference');
    if p_payload->'attested' is distinct from 'true'::jsonb
      or jsonb_typeof(p_payload->'reference') is distinct from 'string' or char_length(ref) not between 8 and 1000 then
      raise exception 'activation_evidence_required' using errcode='22023';
    end if;
    if p_action='record_agreement' then
      update public.service_orders set agreement_reference=ref,agreement_verified_at=stamp,agreement_verified_by=a.id,
        revision=revision+1,updated_at=stamp where id=o.id returning * into o;
      update public.organizations set agreement_status='signed',updated_at=stamp where id=org.id;
    else
      update public.service_orders set payment_reference=ref,payment_verified_at=stamp,payment_verified_by=a.id,
        revision=revision+1,updated_at=stamp where id=o.id returning * into o;
      update public.organizations set payment_status='active',updated_at=stamp where id=org.id;
    end if;
  elsif p_action='verify_check' then
    key := p_payload->>'checkKey'; ref := btrim(p_payload->>'evidence');
    if key is null or not key=any(support_private.activation_check_keys(o.service_key)) then
      raise exception 'activation_unknown_check' using errcode='22023';
    end if;
    if jsonb_typeof(p_payload->'evidence') is distinct from 'string' or char_length(ref) not between 8 and 1000 then
      raise exception 'activation_evidence_required' using errcode='22023';
    end if;
    update public.service_orders set check_evidence=jsonb_set(check_evidence,array[key],
      jsonb_build_object('evidence',ref,'verifiedAt',stamp,'verifiedBy',a.id)),revision=revision+1,updated_at=stamp
      where id=o.id returning * into o;
  else
    if org.client_status is distinct from 'active' or org.plan::text is distinct from o.service_key then
      raise exception 'activation_organization_ineligible' using errcode='55000';
    end if;
    if o.accepted_at is null or o.accepted_by is null or o.agreement_verified_at is null
      or nullif(btrim(o.agreement_reference),'') is null or o.payment_verified_at is null
      or nullif(btrim(o.payment_reference),'') is null then
      raise exception 'activation_setup_incomplete' using errcode='55000';
    end if;
    foreach key in array support_private.activation_check_keys(o.service_key) loop
      if nullif(o.check_evidence->key->>'verifiedAt','') is null
        or nullif(btrim(o.check_evidence->key->>'evidence'),'') is null then
        raise exception 'activation_setup_incomplete' using errcode='55000';
      end if;
    end loop;
    update public.service_orders set setup_completed_at=coalesce(setup_completed_at,stamp),
      setup_completed_by=coalesce(setup_completed_by,a.id),revision=revision+1,updated_at=stamp
      where id=o.id returning * into o;
    update public.organizations set support_ready=true,onboarding_status='completed',
      agreement_status='signed',payment_status='active',
      support_activated_at=coalesce(support_activated_at,o.setup_completed_at),needs_human_review=false,updated_at=stamp
      where id=org.id;
  end if;
  result := jsonb_build_object('accepted',true,'requestId',p_request,'order',to_jsonb(o));
  insert into public.service_order_requests(id,actor_id,organization_id,order_id,action,client_payload,result)
  values(p_request,a.id,org.id,o.id,p_action,exact_payload,result);
  return result;
end; $$;

-- Confirmation belongs to authenticated auth.getUser() at the server boundary.
-- service_role cannot SELECT auth.users in this project; do not broaden that
-- privilege just to duplicate the verification here. These RPCs are never
-- granted to browser roles and recheck current profile/signer membership.
revoke all on function public.service_order_publish(uuid,uuid,uuid,jsonb,jsonb,jsonb) from public,anon,authenticated;
revoke all on function public.service_order_action(uuid,uuid,uuid,uuid,integer,text,jsonb) from public,anon,authenticated;
grant execute on function public.service_order_publish(uuid,uuid,uuid,jsonb,jsonb,jsonb) to service_role;
grant execute on function public.service_order_action(uuid,uuid,uuid,uuid,integer,text,jsonb) to service_role;
revoke all on function support_private.offer_snapshot(public.service_orders),
  support_private.service_order_guard(),support_private.service_order_request_guard(),
  support_private.activation_actor(uuid,uuid),support_private.activation_check_keys(text) from public,anon,authenticated;
grant execute on function support_private.offer_snapshot(public.service_orders),
  support_private.service_order_guard(),support_private.service_order_request_guard(),
  support_private.activation_actor(uuid,uuid),support_private.activation_check_keys(text) to service_role;
