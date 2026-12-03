-- Persistent, organization-shared support with a single canonical message stream.
-- Baseline: SUPPORT_SCHEMA_OBSERVED/SUPPLEMENT_2026-12-02.json. No production data
-- is seeded. Worker/operation RPCs are service-only SECURITY INVOKER functions.
begin;

create schema if not exists support_private;
revoke all on schema support_private from public, anon, authenticated;
grant usage on schema support_private to service_role;

alter table public.tickets add constraint tickets_id_organization_unique unique (id, organization_id);
alter table public.devices add constraint devices_id_organization_unique unique (id, organization_id);

create table public.support_conversations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  created_by uuid not null references public.profiles(id),
  ticket_id uuid unique,
  title text not null check (length(btrim(title)) between 1 and 240),
  control_mode text not null default 'ai' check (control_mode in ('ai','human')),
  control_fence bigint not null default 1 check (control_fence > 0),
  revision bigint not null default 1 check (revision > 0),
  selected_device_id uuid,
  support_started_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (id, organization_id),
  foreign key (ticket_id, organization_id) references public.tickets(id, organization_id),
  foreign key (selected_device_id, organization_id) references public.devices(id, organization_id)
);
create index support_conversations_org_activity on public.support_conversations(organization_id, updated_at desc, id);
alter table public.tickets add column support_conversation_id uuid unique references public.support_conversations(id);

alter table public.ticket_messages alter column ticket_id drop not null;
alter table public.ticket_messages add column conversation_id uuid;
alter table public.ticket_messages add column organization_id uuid;
alter table public.ticket_messages add column client_request_id uuid;
alter table public.ticket_messages add column source_kind text not null default 'message';
update public.ticket_messages m set organization_id = t.organization_id from public.tickets t where t.id = m.ticket_id;
alter table public.ticket_messages alter column organization_id set not null;
alter table public.ticket_messages add constraint ticket_messages_parent_required check (ticket_id is not null or conversation_id is not null);
alter table public.ticket_messages add constraint ticket_messages_conversation_org_fk foreign key (conversation_id, organization_id) references public.support_conversations(id, organization_id);
alter table public.ticket_messages add constraint ticket_messages_ticket_org_fk foreign key (ticket_id, organization_id) references public.tickets(id, organization_id);
alter table public.ticket_messages add constraint ticket_messages_source_kind_check check (source_kind in ('message','ticket_opening','receipt','worker'));
create index ticket_messages_conversation_page on public.ticket_messages(conversation_id, created_at desc, id desc);
create unique index ticket_messages_client_request_unique on public.ticket_messages(sender_id, client_request_id) where client_request_id is not null;

create table public.support_requests (
  actor_id uuid not null references public.profiles(id),
  request_id uuid not null,
  organization_id uuid not null references public.organizations(id),
  kind text not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  response jsonb,
  created_at timestamptz not null default clock_timestamp(),
  primary key (actor_id, request_id)
);
create index support_requests_actor_recent on public.support_requests(actor_id, created_at desc);

create table public.technician_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  conversation_id uuid not null,
  ticket_id uuid references public.tickets(id),
  source_message_id uuid references public.ticket_messages(id),
  device_id uuid,
  device_binding_id uuid,
  trigger_key text not null unique,
  state text not null default 'queued' check (state in ('queued','running','waiting_customer','waiting_device','human_owned','succeeded','failed','cancelled')),
  phase text not null default 'intake',
  checkpoint jsonb not null default '{}'::jsonb check (jsonb_typeof(checkpoint) = 'object'),
  result jsonb not null default '{}'::jsonb check (jsonb_typeof(result) = 'object'),
  available_at timestamptz not null default clock_timestamp(),
  attempts integer not null default 0 check (attempts >= 0),
  lease_owner text,
  lease_expires_at timestamptz,
  lease_fence bigint not null default 0,
  control_fence bigint not null default 1,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  foreign key (conversation_id, organization_id) references public.support_conversations(id, organization_id),
  foreign key (ticket_id, organization_id) references public.tickets(id, organization_id),
  foreign key (device_id, organization_id) references public.devices(id, organization_id),
  check ((state = 'running') = (lease_owner is not null and lease_expires_at is not null))
);
create unique index technician_jobs_one_running on public.technician_jobs(conversation_id) where state = 'running';
create index technician_jobs_ready on public.technician_jobs(available_at, created_at, id) where state in ('queued','running');
create index technician_jobs_conversation on public.technician_jobs(conversation_id, created_at desc, id);

create table public.support_device_bindings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  device_id uuid not null,
  pc_device_id text not null check (length(btrim(pc_device_id)) between 1 and 256),
  approved_runbooks text[] not null check (cardinality(approved_runbooks) > 0),
  runbook_config jsonb not null default '{}'::jsonb check (jsonb_typeof(runbook_config) = 'object'),
  scope_kind text not null check (scope_kind in ('service_order','operator')),
  service_order_id uuid references public.service_orders(id),
  scope_evidence text not null check (length(btrim(scope_evidence)) >= 12),
  approved_by uuid not null references public.profiles(id),
  approved_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  unique (id, organization_id),
  foreign key (device_id, organization_id) references public.devices(id, organization_id),
  check (expires_at > approved_at),
  check ((scope_kind = 'service_order') = (service_order_id is not null))
);
create unique index support_binding_current_device on public.support_device_bindings(device_id) where revoked_at is null;
create unique index support_binding_current_provider on public.support_device_bindings(pc_device_id) where revoked_at is null;
alter table public.technician_jobs add constraint technician_jobs_binding_org_fk foreign key (device_binding_id,organization_id) references public.support_device_bindings(id,organization_id);

create table public.technician_operations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  job_id uuid not null references public.technician_jobs(id),
  step_key text not null check (length(step_key) between 1 and 200),
  device_binding_id uuid not null,
  pc_device_id text not null,
  pc_request_id uuid not null unique default gen_random_uuid(),
  runbook_id text not null,
  tool text not null,
  args jsonb not null check (jsonb_typeof(args) = 'object'),
  mutating boolean not null,
  state text not null default 'prepared' check (state in ('prepared','dispatched','pending','unknown','completed','failed')),
  receipt jsonb not null default '{}'::jsonb check (jsonb_typeof(receipt) = 'object'),
  evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object'),
  created_fence bigint not null,
  reconciled_by_job_id uuid references public.technician_jobs(id),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (job_id, step_key),
  foreign key (device_binding_id, organization_id) references public.support_device_bindings(id, organization_id)
);
-- A timed-out or superseded worker does not free an uncertain external effect.
create unique index technician_operations_target_lock on public.technician_operations(pc_device_id)
  where mutating and state in ('prepared','dispatched','pending','unknown');
create index technician_operations_job on public.technician_operations(job_id, created_at);

alter table public.support_conversations enable row level security;
alter table public.support_requests enable row level security;
alter table public.technician_jobs enable row level security;
alter table public.support_device_bindings enable row level security;
alter table public.technician_operations enable row level security;
revoke all on public.support_conversations, public.support_requests, public.technician_jobs, public.support_device_bindings, public.technician_operations from public, anon, authenticated;
grant all on public.support_conversations, public.support_requests, public.technician_jobs, public.support_device_bindings, public.technician_operations to service_role;
grant select on public.support_conversations to authenticated;
create policy support_conversations_read on public.support_conversations for select to authenticated
  using (organization_id = (select public.get_user_org_id()) or (select public.is_admin()));

-- Verified signup provisions membership. Browser self-insert must not join an arbitrary tenant.
drop policy if exists profiles_self_insert_client on public.profiles;
drop policy if exists clients_update_own_tickets on public.tickets;
drop policy if exists clients_create_tickets on public.tickets;
create policy clients_create_tickets on public.tickets for insert to authenticated
  with check (organization_id = (select public.get_user_org_id()) and created_by = (select auth.uid()));
drop policy if exists clients_create_messages on public.ticket_messages;
create policy clients_create_messages on public.ticket_messages for insert to authenticated
  with check (organization_id = (select public.get_user_org_id()) and sender_id = (select auth.uid())
    and sender_type = 'client' and is_internal_note = false and ai_generated = false and source_kind = 'message');
drop policy if exists clients_read_non_internal_messages on public.ticket_messages;
create policy clients_read_non_internal_messages on public.ticket_messages for select to authenticated
  using (organization_id = (select public.get_user_org_id()) and is_internal_note = false);

create or replace function public.is_visible_message_sender(sender_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (
    select 1 from public.ticket_messages tm
    where tm.sender_id = is_visible_message_sender.sender_id
      and tm.is_internal_note = false
      and tm.organization_id = (select public.get_user_org_id())
  );
$$;
revoke all on function public.is_visible_message_sender(uuid) from public, anon;
grant execute on function public.is_visible_message_sender(uuid) to authenticated, service_role;

create function support_private.is_service_writer()
returns boolean language sql stable security invoker set search_path = '' as $$
  select current_setting('role', true) in ('service_role','postgres')
    or (coalesce(current_setting('role', true), 'none') = 'none'
      and exists(select 1 from pg_catalog.pg_roles where rolname = session_user and rolsuper));
$$;

create function support_private.actor(p_actor_id uuid, p_organization_id uuid default null)
returns public.profiles language plpgsql security invoker set search_path = '' as $$
declare p public.profiles;
begin
  select * into p from public.profiles where id = p_actor_id;
  if not found or p.organization_id is null then raise exception 'support_actor_invalid' using errcode = '42501'; end if;
  if p_organization_id is not null and p.organization_id <> p_organization_id and p.role::text not in ('admin','super_admin') then
    raise exception 'support_forbidden' using errcode = '42501';
  end if;
  return p;
end; $$;

create function public.support_ensure_conversation(p_actor_id uuid,p_ticket_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare t public.tickets; c public.support_conversations;
begin
  select * into t from public.tickets where id=p_ticket_id;
  if not found then raise exception 'support_not_found' using errcode='P0002'; end if;
  perform support_private.actor(p_actor_id,t.organization_id);
  c := support_private.ensure_conversation(t.id);
  return support_private.snapshot(c.id);
end; $$;

create function public.support_enqueue_ticket(p_actor_id uuid,p_ticket_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare t public.tickets; c public.support_conversations; mid uuid;
begin
  select * into t from public.tickets where id=p_ticket_id;
  if not found then raise exception 'support_not_found' using errcode='P0002'; end if;
  perform support_private.actor(p_actor_id,t.organization_id);
  c:=support_private.ensure_conversation(t.id);
  select id into mid from public.ticket_messages where conversation_id=c.id and sender_type='client' and not is_internal_note order by created_at desc,id desc limit 1;
  perform support_private.queue(c.id,'ticket:'||t.id,mid,'request_support');
  return support_private.snapshot(c.id);
end; $$;

create function public.support_submit_message(p_actor_id uuid,p_request_id uuid,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare p public.profiles; c public.support_conversations; t public.tickets; previous jsonb; v_response jsonb;
  org uuid; cid uuid; tid uuid; mid uuid; body text; requested text; internal_note boolean; staff boolean;
begin
  p := support_private.actor(p_actor_id);
  staff := p.role::text in ('admin','super_admin');
  body := btrim(p_payload->>'message'); requested := p_payload->>'requestedAction';
  internal_note := coalesce((p_payload->>'internalNote')::boolean,false);
  if body is null or length(body) not between 1 and 20000 then raise exception 'support_message_invalid' using errcode='22023'; end if;
  if internal_note and not staff then raise exception 'support_forbidden' using errcode='42501'; end if;
  if requested is not null and requested not in ('request_support','request_human') then raise exception 'support_action_invalid' using errcode='22023'; end if;
  cid := nullif(p_payload->>'conversationId','')::uuid; tid := nullif(p_payload->>'ticketId','')::uuid; org := p.organization_id;
  if cid is not null then
    select * into c from public.support_conversations where id=cid;
    if not found then raise exception 'support_not_found' using errcode='P0002'; end if;
    org:=c.organization_id;
    if tid is not null and tid is distinct from c.ticket_id then raise exception 'support_parent_mismatch' using errcode='22023'; end if;
  elsif tid is not null then
    select * into t from public.tickets where id=tid;
    if not found then raise exception 'support_not_found' using errcode='P0002'; end if;
    org:=t.organization_id;
  end if;
  perform support_private.actor(p_actor_id,org);
  previous:=support_private.begin_request(p_actor_id,p_request_id,'message',p_payload,org);
  if previous is not null then return previous; end if;
  if cid is null and tid is not null then c:=support_private.ensure_conversation(tid); cid:=c.id; end if;
  if cid is null then
    insert into public.support_conversations(organization_id,created_by,title,selected_device_id)
      values(org,p_actor_id,left(body,240),nullif(p_payload->>'deviceId','')::uuid) returning * into c;
    cid:=c.id;
  else
    select * into c from public.support_conversations where id=cid for update;
    if p_payload ? 'deviceId' and nullif(p_payload->>'deviceId','')::uuid is distinct from c.selected_device_id then
      update public.technician_jobs set state='cancelled',lease_owner=null,lease_expires_at=null,lease_fence=lease_fence+1,finished_at=clock_timestamp(),updated_at=clock_timestamp()
        where conversation_id=cid and state in ('queued','running','waiting_customer','waiting_device');
      update public.support_conversations set selected_device_id=nullif(p_payload->>'deviceId','')::uuid,control_fence=control_fence+1,revision=revision+1,updated_at=clock_timestamp() where id=cid returning * into c;
    end if;
  end if;
  if requested in ('request_support','request_human') then
    perform support_private.promote(cid,p_actor_id,c.title,body);
  end if;
  if requested='request_human' then perform support_private.handoff(cid); end if;
  insert into public.ticket_messages(conversation_id,sender_id,sender_type,body,is_internal_note,client_request_id)
    values(cid,p_actor_id,case when staff then 'agent'::public.sender_type else 'client'::public.sender_type end,body,internal_note,p_request_id) returning id into mid;
  if not internal_note and not staff then
    insert into public.ticket_messages(conversation_id,sender_type,body,source_kind)
      values(cid,'system',case when requested='request_human' then 'Your request is saved for Kocre support.' else 'Your message is saved.' end,'receipt');
  end if;
  v_response:=support_private.snapshot(cid,mid);
  update public.support_requests r set response=v_response where r.actor_id=p_actor_id and r.request_id=p_request_id;
  return v_response;
end; $$;

create function public.support_create_ticket(p_actor_id uuid,p_request_id uuid,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare p public.profiles; t public.tickets; c public.support_conversations; previous jsonb; v_response jsonb; title text; description text;
begin
  p:=support_private.actor(p_actor_id);
  title:=btrim(p_payload->>'title'); description:=btrim(p_payload->>'description');
  if title is null or length(title) not between 1 and 240 or description is null or length(description) not between 1 and 20000 then raise exception 'support_ticket_invalid' using errcode='22023'; end if;
  previous:=support_private.begin_request(p_actor_id,p_request_id,'ticket',p_payload,p.organization_id);
  if previous is not null then return previous; end if;
  insert into public.tickets(organization_id,created_by,title,description,category,priority,platform)
    values(p.organization_id,p.id,title,description,coalesce(p_payload->>'category','helpdesk')::public.ticket_category,
      coalesce(p_payload->>'priority','medium')::public.ticket_priority,nullif(p_payload->>'platform','')) returning * into t;
  select * into c from public.support_conversations where ticket_id=t.id for update;
  if p_payload->>'deviceId' is not null then update public.support_conversations set selected_device_id=(p_payload->>'deviceId')::uuid where id=c.id; end if;
  v_response:=support_private.snapshot(c.id);
  update public.support_requests r set response=v_response where r.actor_id=p_actor_id and r.request_id=p_request_id;
  return v_response;
end; $$;

create function public.support_action(p_actor_id uuid,p_request_id uuid,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare p public.profiles; c public.support_conversations; previous jsonb; v_response jsonb; action text; tid uuid; note text; staff boolean; desired text;
begin
  select * into c from public.support_conversations where id=(p_payload->>'conversationId')::uuid;
  if not found then raise exception 'support_not_found' using errcode='P0002'; end if;
  p:=support_private.actor(p_actor_id,c.organization_id); staff:=p.role::text in ('admin','super_admin');
  previous:=support_private.begin_request(p_actor_id,p_request_id,'action',p_payload,c.organization_id);
  if previous is not null then return previous; end if;
  select * into c from public.support_conversations where id=c.id for update;
  if (p_payload->>'expectedRevision')::bigint is distinct from c.revision then raise exception 'support_revision_conflict' using errcode='40001'; end if;
  action:=p_payload->>'action';
  if action not in ('request_support','request_human','still_broken','confirm_working','retry_assistant','takeover','return_to_ai','set_status','set_priority') or action is null then raise exception 'support_action_invalid' using errcode='22023'; end if;
  if action in ('takeover','return_to_ai','set_status','set_priority') and not staff then raise exception 'support_forbidden' using errcode='42501'; end if;
  if action='confirm_working' and p.role::text<>'client' then raise exception 'support_customer_confirmation_required' using errcode='42501'; end if;
  tid:=c.ticket_id;
  if action in ('request_support','request_human','still_broken','takeover') then
    tid:=support_private.promote(c.id,p_actor_id,c.title,(select body from public.ticket_messages where conversation_id=c.id and sender_type='client' order by created_at,id limit 1));
  end if;
  if action in ('request_human','takeover') then
    perform support_private.handoff(c.id,case when staff then p_actor_id else null end);
    note:='Kocre support has been requested. AI actions are paused for this issue.';
  elsif action='return_to_ai' then
    update public.support_conversations set control_mode='ai',control_fence=control_fence+1 where id=c.id;
    perform support_private.queue(c.id,'action:'||p_request_id,null,action);
    note:='This issue has been returned to the AI technician.';
  elsif action='still_broken' then
    update public.tickets set status='open',resolved_at=null,closed_at=null where id=tid;
    -- Existing human ownership is preserved; a client cannot take work away from staff.
    if c.control_mode='ai' then
      update public.technician_jobs set state='cancelled',lease_owner=null,lease_expires_at=null,lease_fence=lease_fence+1,finished_at=clock_timestamp() where conversation_id=c.id and state in ('queued','running','waiting_customer','waiting_device');
      update public.support_conversations set control_fence=control_fence+1 where id=c.id;
      perform support_private.queue(c.id,'action:'||p_request_id,null,action);
    end if;
    note:='The issue is still occurring. The same support request has been reopened.';
  elsif action='confirm_working' then
    if tid is null then raise exception 'support_ticket_required' using errcode='22023'; end if;
    update public.tickets set status='resolved',resolved_at=clock_timestamp(),closed_at=null where id=tid;
    update public.support_conversations set control_fence=control_fence+1 where id=c.id;
    update public.technician_jobs set state='cancelled',lease_owner=null,lease_expires_at=null,lease_fence=lease_fence+1,finished_at=clock_timestamp(),result=result||jsonb_build_object('resolutionSource','customer','confirmedBy',p_actor_id)
      where conversation_id=c.id and state in ('queued','running','waiting_customer','waiting_device');
    note:='The customer confirmed this issue is working. The support request is resolved.';
  elsif action='set_priority' then
    if tid is null then raise exception 'support_ticket_required' using errcode='22023'; end if;
    perform support_private.handoff(c.id,p_actor_id);
    update public.tickets set priority=(p_payload->>'priority')::public.ticket_priority where id=tid;
    note:='Kocre updated the support request priority.';
  elsif action='set_status' then
    if tid is null then raise exception 'support_ticket_required' using errcode='22023'; end if;
    desired:=p_payload->>'status';
    if desired in ('resolved','closed') and length(btrim(coalesce(p_payload->>'resolutionNote',''))) < 12
      and not exists(select 1 from public.technician_operations o join public.technician_jobs j on j.id=o.job_id where j.conversation_id=c.id and o.state='completed' and o.evidence->>'verified'='true')
      then raise exception 'support_resolution_evidence_required' using errcode='22023'; end if;
    perform support_private.handoff(c.id,p_actor_id);
    update public.tickets set status=desired::public.ticket_status,
      resolved_at=case when desired in ('resolved','closed') then coalesce(resolved_at,clock_timestamp()) else null end,
      closed_at=case when desired='closed' then clock_timestamp() else null end where id=tid;
    note:=case when desired in ('resolved','closed') then 'Kocre marked this request '||desired||': '||coalesce(nullif(btrim(p_payload->>'resolutionNote'),''),'A verified device result was reviewed.') else 'Kocre updated the support request status.' end;
  else
    if c.control_mode <> 'ai' and action='retry_assistant' then raise exception 'support_human_owned' using errcode='40001'; end if;
    perform support_private.queue(c.id,'action:'||p_request_id,null,action);
    note:=case when c.control_mode='human' then 'Your request is with Kocre support.' when action='retry_assistant' then 'Assistant processing has been queued again.' else 'Your support request is queued.' end;
  end if;
  insert into public.ticket_messages(conversation_id,sender_type,body,source_kind) values(c.id,'system',note,'receipt');
  v_response:=support_private.snapshot(c.id);
  update public.support_requests r set response=v_response where r.actor_id=p_actor_id and r.request_id=p_request_id;
  return v_response;
end; $$;

create function support_private.lock_job(p_job_id uuid,p_worker_id text,p_fence bigint)
returns public.technician_jobs language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; c public.support_conversations;
begin
  select c0.* into c from public.support_conversations c0 join public.technician_jobs j0 on j0.conversation_id=c0.id where j0.id=p_job_id for update of c0;
  select * into j from public.technician_jobs where id=p_job_id for update;
  if j.id is null or j.state <> 'running' or j.lease_owner is distinct from p_worker_id or j.lease_fence is distinct from p_fence
    or j.lease_expires_at <= clock_timestamp() or c.control_mode <> 'ai' or c.control_fence <> j.control_fence then
    raise exception 'support_stale_lease' using errcode='40001';
  end if;
  return j;
end; $$;

create function public.support_claim_job(p_worker_id text,p_lease_seconds integer default 120,p_conversation_id uuid default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare c public.support_conversations; j public.technician_jobs;
begin
  if length(btrim(coalesce(p_worker_id,''))) not between 1 and 200 or p_lease_seconds not between 15 and 300 then raise exception 'support_lease_invalid' using errcode='22023'; end if;
  select c0.* into c from public.support_conversations c0
    where c0.control_mode='ai' and (p_conversation_id is null or c0.id=p_conversation_id)
      and exists(select 1 from public.technician_jobs j0 where j0.conversation_id=c0.id and (
        (j0.state='queued' and j0.available_at<=clock_timestamp() and not exists(select 1 from public.technician_jobs older where older.conversation_id=c0.id and older.state='queued' and (older.created_at,older.id)<(j0.created_at,j0.id)))
        or (j0.state='running' and j0.lease_expires_at<=clock_timestamp())))
      and not exists(select 1 from public.technician_jobs active where active.conversation_id=c0.id and active.state='running' and active.lease_expires_at>clock_timestamp())
    order by c0.updated_at,c0.id for update of c0 skip locked limit 1;
  if not found then return jsonb_build_object('job',null); end if;
  -- A contender can reach the conversation row after the previous claimant
  -- committed, while its original query snapshot predates that claim. Recheck
  -- dependent job state after acquiring the conversation lock.
  if exists(select 1 from public.technician_jobs where conversation_id=c.id and state='running' and lease_expires_at>clock_timestamp()) then
    return jsonb_build_object('job',null);
  end if;
  select * into j from public.technician_jobs where conversation_id=c.id and ((state='queued' and available_at<=clock_timestamp()) or (state='running' and lease_expires_at<=clock_timestamp()))
    order by (state='running') desc,created_at,id for update limit 1;
  if not found then return jsonb_build_object('job',null); end if;
  if j.attempts >= 5 then
    perform support_private.handoff(c.id);
    update public.technician_jobs set state='human_owned',phase='retry_limit',result=jsonb_build_object('customerSummary','Kocre support is reviewing a processing problem.'),lease_owner=null,lease_expires_at=null,finished_at=clock_timestamp() where id=j.id;
    return jsonb_build_object('job',null);
  end if;
  update public.technician_jobs set state='running',attempts=attempts+1,lease_owner=p_worker_id,
    lease_expires_at=clock_timestamp()+make_interval(secs=>p_lease_seconds),lease_fence=lease_fence+1,control_fence=c.control_fence,
    device_id=coalesce(device_id,c.selected_device_id),updated_at=clock_timestamp(),finished_at=null where id=j.id returning * into j;
  return jsonb_build_object('job',to_jsonb(j));
end; $$;

create function public.support_checkpoint_job(p_job_id uuid,p_worker_id text,p_fence bigint,p_phase text,p_checkpoint jsonb,p_lease_seconds integer default 120)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; b public.support_device_bindings; selected uuid;
begin
  j:=support_private.lock_job(p_job_id,p_worker_id,p_fence);
  if jsonb_typeof(p_checkpoint) <> 'object' or p_checkpoint is null or length(coalesce(p_phase,'')) not between 1 and 80 or p_lease_seconds not between 15 and 300 then raise exception 'support_checkpoint_invalid' using errcode='22023'; end if;
  selected:=coalesce(nullif(p_checkpoint->>'selectedDeviceId','')::uuid,j.device_id);
  if p_checkpoint->>'bindingId' is not null then
    select * into b from public.support_device_bindings where id=(p_checkpoint->>'bindingId')::uuid;
    if not found or b.organization_id<>j.organization_id or selected is null or b.device_id<>selected or b.revoked_at is not null or b.expires_at<=clock_timestamp() then raise exception 'support_binding_invalid' using errcode='42501'; end if;
    if exists(select 1 from public.technician_operations where job_id=j.id and device_binding_id<>b.id) then raise exception 'support_target_immutable' using errcode='40001'; end if;
  elsif selected is distinct from j.device_id and exists(select 1 from public.technician_operations where job_id=j.id) then raise exception 'support_target_immutable' using errcode='40001'; end if;
  update public.technician_jobs set phase=p_phase,checkpoint=checkpoint||p_checkpoint,device_id=selected,device_binding_id=coalesce(b.id,device_binding_id),
    lease_expires_at=clock_timestamp()+make_interval(secs=>p_lease_seconds),updated_at=clock_timestamp() where id=j.id returning * into j;
  return to_jsonb(j);
end; $$;

create function public.support_promote_job(p_job_id uuid,p_worker_id text,p_fence bigint,p_title text,p_category text default 'helpdesk',p_priority text default 'medium')
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; c public.support_conversations; tid uuid;
begin
  j:=support_private.lock_job(p_job_id,p_worker_id,p_fence);
  select * into c from public.support_conversations where id=j.conversation_id;
  tid:=support_private.promote(c.id,c.created_by,p_title,coalesce((select body from public.ticket_messages where id=j.source_message_id),c.title),p_category,p_priority);
  select * into j from public.technician_jobs where id=j.id;
  return jsonb_build_object('job',to_jsonb(j),'snapshot',support_private.snapshot(c.id));
end; $$;

create function public.support_finish_job(p_job_id uuid,p_worker_id text,p_fence bigint,p_state text,p_result jsonb,p_public_message text default null,p_ticket_status text default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; retry_seconds integer; effective_state text;
begin
  j:=support_private.lock_job(p_job_id,p_worker_id,p_fence);
  if p_state not in ('queued','waiting_customer','waiting_device','human_owned','succeeded','failed','cancelled') or p_state is null or p_result is null or jsonb_typeof(p_result)<>'object' then raise exception 'support_result_invalid' using errcode='22023'; end if;
  if p_public_message is not null and length(btrim(p_public_message)) not between 1 and 20000 then raise exception 'support_message_invalid' using errcode='22023'; end if;
  if p_ticket_status in ('resolved','closed') and not coalesce((
      (p_result->>'resolutionSource'='customer' and j.checkpoint->>'triggerAction' is null and exists(
        select 1 from public.ticket_messages m where m.id=j.source_message_id and m.sender_type='client' and not m.is_internal_note
          and regexp_replace(lower(btrim(m.body)), '[.!]+$', '', 'g') ~ '^(?:(?:yes|great|thanks|thank you)[, -]+)?(?:it|that|everything|the issue|the problem|my email|the app) (?:works(?: now)?|is working(?: now)?|is fixed|is resolved)$|^(?:working now|it works now,? thanks|fixed now|resolved,? thanks)$'
      )) or
      (p_result->>'verified'='true' and exists(select 1 from public.technician_operations o where o.job_id=j.id and o.state='completed' and o.evidence->>'verified'='true'))
    ),false) then raise exception 'support_verification_required' using errcode='22023'; end if;
  if p_ticket_status in ('resolved','closed') and p_result->>'verified'='true' then
    perform public.support_assert_execution(p_job_id,p_worker_id,p_fence,j.device_binding_id,
      (select runbook_id from public.technician_operations where job_id=j.id and state='completed' and evidence->>'verified'='true' order by updated_at desc,id desc limit 1));
  end if;
  effective_state:=case when p_state='queued' and j.attempts>=5 then 'human_owned' else p_state end;
  if effective_state='human_owned' then perform support_private.handoff(j.conversation_id); end if;
  retry_seconds:=least(3600,greatest(1,coalesce((p_result->>'retryAfterSeconds')::integer,30)));
  update public.technician_jobs set state=effective_state,result=p_result,lease_owner=null,lease_expires_at=null,
    available_at=case when effective_state='queued' then clock_timestamp()+make_interval(secs=>retry_seconds) else available_at end,
    updated_at=clock_timestamp(),finished_at=case when effective_state='queued' then null else clock_timestamp() end where id=j.id returning * into j;
  if p_public_message is not null then
    insert into public.ticket_messages(conversation_id,sender_type,body,ai_generated,source_kind)
      values(j.conversation_id,case when p_result->>'publicSender'='system' then 'system'::public.sender_type else 'ai'::public.sender_type end,p_public_message,coalesce(p_result->>'publicSender','ai')<>'system','worker');
  end if;
  if p_ticket_status is not null and j.ticket_id is not null then
    update public.tickets set status=p_ticket_status::public.ticket_status,
      resolved_at=case when p_ticket_status in ('resolved','closed') then coalesce(resolved_at,clock_timestamp()) else null end,
      closed_at=case when p_ticket_status='closed' then clock_timestamp() else null end where id=j.ticket_id;
  end if;
  return to_jsonb(j);
end; $$;

create function support_private.snapshot(p_conversation_id uuid, p_message_id uuid default null)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('accepted',true,'conversation',to_jsonb(c),
    'ticket',case when t.id is null then null else jsonb_build_object('id',t.id,'ticket_number',t.ticket_number,'status',t.status,'title',t.title,'priority',t.priority) end,
    'work',(select jsonb_build_object('id',j.id,'state',j.state,'phase',j.phase,'customer_summary',coalesce(j.result->>'customerSummary','Your message is saved.'))
      from public.technician_jobs j where j.conversation_id = c.id order by j.created_at desc,j.id desc limit 1),
    'acceptedMessage',(select jsonb_build_object('id',m.id,'client_request_id',m.client_request_id,'sender_type',m.sender_type,'body',m.body,'created_at',m.created_at,'is_internal_note',m.is_internal_note)
      from public.ticket_messages m where m.id = p_message_id))
  from public.support_conversations c left join public.tickets t on t.id = c.ticket_id where c.id = p_conversation_id;
$$;

-- Serializes actor request keys and the rate window. Exact retries never consume quota.
create function support_private.begin_request(p_actor_id uuid,p_request_id uuid,p_kind text,p_payload jsonb,p_org_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare r public.support_requests;
begin
  if p_request_id is null or p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'support_invalid_request' using errcode='22023'; end if;
  perform 1 from public.profiles where id=p_actor_id for no key update;
  perform support_private.actor(p_actor_id,p_org_id);
  select * into r from public.support_requests where actor_id=p_actor_id and request_id=p_request_id;
  if found then
    if r.kind <> p_kind or r.payload <> p_payload or r.organization_id <> p_org_id then raise exception 'support_request_conflict' using errcode='23505'; end if;
    if r.response is null then raise exception 'support_request_incomplete' using errcode='40001'; end if;
    return r.response;
  end if;
  if (select count(*) from public.support_requests where actor_id=p_actor_id and created_at > clock_timestamp()-interval '1 minute') >= 20 then
    raise exception 'support_rate_limited' using errcode='P0001';
  end if;
  insert into public.support_requests(actor_id,request_id,organization_id,kind,payload) values(p_actor_id,p_request_id,p_org_id,p_kind,p_payload);
  return null;
end; $$;

create function support_private.queue(p_conversation_id uuid,p_trigger_key text,p_source_message_id uuid default null,p_trigger_action text default null)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare c public.support_conversations; j uuid;
begin
  select * into c from public.support_conversations where id=p_conversation_id for update;
  if c.control_mode <> 'ai' then return null; end if;
  insert into public.technician_jobs(organization_id,conversation_id,ticket_id,source_message_id,trigger_key,control_fence,checkpoint)
    values(c.organization_id,c.id,c.ticket_id,p_source_message_id,p_trigger_key,c.control_fence,case when p_trigger_action is null then '{}'::jsonb else jsonb_build_object('triggerAction',p_trigger_action) end)
    on conflict(trigger_key) do nothing returning id into j;
  return j;
end; $$;

create function support_private.handoff(p_conversation_id uuid,p_actor_id uuid default null)
returns void language plpgsql security invoker set search_path = '' as $$
declare c public.support_conversations;
begin
  select * into c from public.support_conversations where id=p_conversation_id for update;
  update public.support_conversations set control_mode='human',control_fence=control_fence+1,revision=revision+1,updated_at=clock_timestamp() where id=c.id;
  update public.technician_jobs set state='cancelled',lease_owner=null,lease_expires_at=null,lease_fence=lease_fence+1,finished_at=clock_timestamp(),updated_at=clock_timestamp()
    where conversation_id=c.id and state in ('queued','running','waiting_customer','waiting_device');
  if c.ticket_id is not null and p_actor_id is not null then
    update public.tickets set assigned_to=p_actor_id,status=case when status='open' then 'in_progress'::public.ticket_status else status end
      where id=c.ticket_id and (assigned_to is distinct from p_actor_id or status='open');
  end if;
end; $$;

create function support_private.ensure_conversation(p_ticket_id uuid)
returns public.support_conversations language plpgsql security invoker set search_path = '' as $$
declare t public.tickets; c public.support_conversations;
begin
  select * into c from public.support_conversations where ticket_id=p_ticket_id;
  if found then return c; end if;
  select * into t from public.tickets where id=p_ticket_id for update;
  if not found then raise exception 'support_ticket_not_found' using errcode='P0002'; end if;
  select * into c from public.support_conversations where ticket_id=t.id;
  if not found then
    insert into public.support_conversations(organization_id,created_by,ticket_id,title,support_started_at,created_at,updated_at)
      values(t.organization_id,t.created_by,t.id,left(t.title,240),coalesce(t.created_at,clock_timestamp()),coalesce(t.created_at,clock_timestamp()),clock_timestamp()) returning * into c;
    update public.tickets set support_conversation_id=c.id where id=t.id;
    update public.ticket_messages set conversation_id=c.id where ticket_id=t.id and conversation_id is null;
  end if;
  return c;
end; $$;

create function support_private.message_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare c public.support_conversations; t public.tickets; actor_role text;
begin
  if not support_private.is_service_writer() and pg_trigger_depth() <= 1 then
    select role::text into actor_role from public.profiles where id=auth.uid();
    if actor_role not in ('admin','super_admin') or actor_role is null then
      if tg_op <> 'INSERT' or new.sender_id is distinct from auth.uid() or auth.uid() is null
        or new.sender_type::text <> 'client' or coalesce(new.is_internal_note,false) or coalesce(new.ai_generated,false)
        or new.source_kind <> 'message' then raise exception 'support_message_author_invalid' using errcode='42501'; end if;
      if (select count(*) from public.ticket_messages where sender_id=auth.uid() and sender_type='client' and created_at>clock_timestamp()-interval '1 minute') >= 20 then raise exception 'support_rate_limited' using errcode='P0001'; end if;
      new.created_at:=clock_timestamp();
    elsif new.sender_type::text = 'agent' and new.sender_id is distinct from auth.uid() then
      raise exception 'support_message_author_invalid' using errcode='42501';
    end if;
  end if;
  if new.conversation_id is null then
    if new.ticket_id is null then raise exception 'support_message_parent_required' using errcode='23514'; end if;
    c := support_private.ensure_conversation(new.ticket_id);
    new.conversation_id := c.id;
  else
    select * into c from public.support_conversations where id=new.conversation_id for update;
    if not found then raise exception 'support_conversation_not_found' using errcode='23503'; end if;
  end if;
  if new.ticket_id is not null and new.ticket_id is distinct from c.ticket_id then raise exception 'support_message_ticket_mismatch' using errcode='23514'; end if;
  if new.organization_id is not null and new.organization_id <> c.organization_id then raise exception 'support_message_org_mismatch' using errcode='23514'; end if;
  new.ticket_id := c.ticket_id; new.organization_id := c.organization_id;
  new.is_internal_note := coalesce(new.is_internal_note,false); new.ai_generated := coalesce(new.ai_generated,false);
  if tg_op='UPDATE' and (new.sender_id is distinct from old.sender_id or new.sender_type is distinct from old.sender_type or new.organization_id is distinct from old.organization_id or new.conversation_id is distinct from old.conversation_id and old.conversation_id is not null) then
    raise exception 'support_message_identity_immutable' using errcode='23514';
  end if;
  return new;
end; $$;
create trigger support_message_guard before insert or update on public.ticket_messages for each row execute function support_private.message_guard();

create function support_private.message_event()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.support_conversations set updated_at=clock_timestamp(),revision=revision+1 where id=new.conversation_id;
  if new.source_kind='message' and not new.is_internal_note then
    if new.sender_type::text='client' then perform support_private.queue(new.conversation_id,'message:'||new.id,new.id);
    elsif new.sender_type::text='agent' then perform support_private.handoff(new.conversation_id,new.sender_id); end if;
  end if;
  -- System receipts and pre-ticket AI answers are not a ticket first response.
  if new.ticket_id is not null and not new.is_internal_note and new.sender_type::text in ('agent','ai') and new.source_kind <> 'receipt' then
    update public.tickets set first_response_at=coalesce(first_response_at,new.created_at,clock_timestamp()) where id=new.ticket_id;
  end if;
  return new;
end; $$;
create trigger support_message_event after insert on public.ticket_messages for each row execute function support_private.message_event();

create function support_private.ticket_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare p public.profiles;
begin
  if not support_private.is_service_writer() and pg_trigger_depth() <= 1 then
    select * into p from public.profiles where id=auth.uid();
    if p.role::text not in ('admin','super_admin') or p.id is null then
      if tg_op <> 'INSERT' or new.created_by is distinct from auth.uid() or new.organization_id is distinct from p.organization_id or new.support_conversation_id is not null then
        raise exception 'support_ticket_author_invalid' using errcode='42501';
      end if;
      new.status:='open'; new.assigned_to:=null; new.first_response_at:=null; new.resolved_at:=null; new.closed_at:=null;
      if (select count(*) from public.tickets where created_by=auth.uid() and created_at>clock_timestamp()-interval '1 minute') >= 20 then raise exception 'support_rate_limited' using errcode='P0001'; end if;
      new.created_at:=clock_timestamp(); new.sla_response_hours:=null; new.sla_breached:=false;
      new.ai_summary:=null; new.ai_suggested_priority:=null; new.ai_category:=null; new.ai_priority_recommendation:=null;
      new.ai_difficulty:=null; new.ai_estimated_time:=null; new.ai_access_needed:=null; new.ai_can_auto_resolve:=null;
      new.ai_confidence:=null; new.ai_project_flag:=false; new.ai_escalation_needed:=false;
    end if;
  end if;
  if tg_op='UPDATE' and (new.organization_id is distinct from old.organization_id or new.created_by is distinct from old.created_by) then raise exception 'support_ticket_identity_immutable' using errcode='23514'; end if;
  if tg_op='UPDATE' and old.support_conversation_id is not null and new.support_conversation_id is distinct from old.support_conversation_id then raise exception 'support_ticket_conversation_immutable' using errcode='23514'; end if;
  return new;
end; $$;
create trigger support_ticket_guard before insert or update on public.tickets for each row execute function support_private.ticket_guard();

create function support_private.ticket_event()
returns trigger language plpgsql security definer set search_path = '' as $$
declare c public.support_conversations; m uuid;
begin
  if new.support_conversation_id is null then
    c := support_private.ensure_conversation(new.id);
    insert into public.ticket_messages(conversation_id,ticket_id,sender_id,sender_type,body,source_kind)
      values(c.id,new.id,new.created_by,'client',new.description,'ticket_opening') returning id into m;
    perform support_private.queue(c.id,'ticket:'||new.id,m,'request_support');
  else
    select * into c from public.support_conversations where id=new.support_conversation_id for update;
    if not found or c.organization_id <> new.organization_id or c.ticket_id is not null then raise exception 'support_ticket_conversation_mismatch' using errcode='23514'; end if;
    update public.support_conversations set ticket_id=new.id,support_started_at=clock_timestamp(),revision=revision+1,updated_at=clock_timestamp() where id=c.id;
    update public.ticket_messages set ticket_id=new.id where conversation_id=c.id;
    update public.technician_jobs set ticket_id=new.id where conversation_id=c.id;
  end if;
  insert into public.ticket_messages(conversation_id,ticket_id,sender_type,body,source_kind)
    values(c.id,new.id,'system','Support request KIT-'||new.ticket_number||' has been created.','receipt');
  return new;
end; $$;
create trigger support_ticket_event after insert on public.tickets for each row execute function support_private.ticket_event();

create function support_private.promote(p_conversation_id uuid,p_actor_id uuid,p_title text,p_description text,p_category text default 'helpdesk',p_priority text default 'medium')
returns uuid language plpgsql security invoker set search_path = '' as $$
declare c public.support_conversations; tid uuid;
begin
  select * into c from public.support_conversations where id=p_conversation_id for update;
  if c.ticket_id is not null then return c.ticket_id; end if;
  insert into public.tickets(organization_id,created_by,title,description,category,priority,support_conversation_id)
    values(c.organization_id,p_actor_id,left(coalesce(nullif(btrim(p_title),''),c.title),240),coalesce(nullif(btrim(p_description),''),c.title),p_category::public.ticket_category,p_priority::public.ticket_priority,c.id)
    returning id into tid;
  return tid;
end; $$;

create function support_private.legacy_staff_update()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if pg_trigger_depth()=1 and not support_private.is_service_writer()
    and exists(select 1 from public.profiles where id=auth.uid() and role::text in ('admin','super_admin'))
    and (new.status is distinct from old.status or new.assigned_to is distinct from old.assigned_to or new.priority is distinct from old.priority) then
    perform support_private.handoff((support_private.ensure_conversation(new.id)).id,auth.uid());
  end if;
  return new;
end; $$;
create trigger support_legacy_staff_update after update on public.tickets for each row execute function support_private.legacy_staff_update();

create function support_private.binding_guard()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op='UPDATE' then
    if (to_jsonb(new)-'revoked_at') is distinct from (to_jsonb(old)-'revoked_at') or old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
      raise exception 'support_binding_immutable_revoke_and_replace' using errcode='23514';
    end if;
  else
    if not exists(select 1 from public.profiles where id=new.approved_by and role::text in ('admin','super_admin')) then raise exception 'support_approver_required' using errcode='42501'; end if;
    if not new.approved_runbooks <@ array['health_diagnostics','managed_file_restore']::text[] then raise exception 'support_runbook_invalid' using errcode='22023'; end if;
    if new.scope_kind='service_order' and not exists(select 1 from public.service_orders where id=new.service_order_id and organization_id=new.organization_id and status='active') then
      raise exception 'support_scope_invalid' using errcode='42501';
    end if;
    if 'managed_file_restore'=any(new.approved_runbooks) and (
      jsonb_typeof(new.runbook_config->'managed_file_restore') is distinct from 'object'
      or coalesce(new.runbook_config#>>'{managed_file_restore,path}','')=''
      or new.runbook_config#>>'{managed_file_restore,expectedContent}' is null
      or not coalesce(new.runbook_config#>>'{managed_file_restore,expectedSha256}','') ~ '^[a-f0-9]{64}$'
      or new.runbook_config#>>'{managed_file_restore,expectedSha256}' <> encode(sha256(convert_to(new.runbook_config#>>'{managed_file_restore,expectedContent}','UTF8')),'hex')
      or octet_length(coalesce(new.runbook_config#>>'{managed_file_restore,expectedContent}',''))>8192
      or coalesce((new.runbook_config#>>'{managed_file_restore,expectedBytes}')::integer,-1) <> octet_length(coalesce(new.runbook_config#>>'{managed_file_restore,expectedContent}',''))
    ) then raise exception 'support_runbook_config_invalid' using errcode='22023'; end if;
  end if;
  return new;
end; $$;
create trigger support_binding_guard before insert or update on public.support_device_bindings for each row execute function support_private.binding_guard();

create function public.support_assert_execution(p_job_id uuid,p_worker_id text,p_fence bigint,p_binding_id uuid,p_runbook_id text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; b public.support_device_bindings;
begin
  j:=support_private.lock_job(p_job_id,p_worker_id,p_fence);
  select * into b from public.support_device_bindings where id=p_binding_id for update;
  if not found or b.organization_id <> j.organization_id or b.device_id is distinct from j.device_id or b.id is distinct from j.device_binding_id
    or b.revoked_at is not null or b.expires_at<=clock_timestamp() or not p_runbook_id=any(b.approved_runbooks)
    or not exists(select 1 from public.profiles where id=b.approved_by and role::text in ('admin','super_admin'))
    or exists(select 1 from public.organizations where id=j.organization_id and client_status in ('paused','former')) then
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

create function public.support_begin_operation(p_job_id uuid,p_worker_id text,p_fence bigint,p_step_key text,p_binding_id uuid,p_runbook_id text,p_tool text,p_args jsonb,p_mutating boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; b public.support_device_bindings; o public.technician_operations; blocking public.technician_operations; scoped jsonb; expected jsonb;
begin
  scoped:=public.support_assert_execution(p_job_id,p_worker_id,p_fence,p_binding_id,p_runbook_id);
  select * into j from public.technician_jobs where id=p_job_id;
  -- Serialize starts on the binding as well as the job; the unique provider lock
  -- also covers any later replacement binding for the same physical PC target.
  select * into b from public.support_device_bindings where id=p_binding_id for update;
  if p_args is null or jsonb_typeof(p_args)<>'object' or p_mutating is null or length(coalesce(p_step_key,'')) not between 1 and 200 then raise exception 'support_operation_invalid' using errcode='22023'; end if;
  if p_runbook_id='health_diagnostics' then
    if p_tool not in ('system.health','system.info') or p_args<>'{}'::jsonb or p_mutating then raise exception 'support_tool_not_allowed' using errcode='42501'; end if;
  elsif p_runbook_id='managed_file_restore' then
    if p_tool='system.health' then expected:='{}'::jsonb;
    elsif p_tool='filesystem.info' then expected:=jsonb_build_object('path',b.runbook_config#>>'{managed_file_restore,path}');
    elsif p_tool='filesystem.read' then expected:=jsonb_build_object('path',b.runbook_config#>>'{managed_file_restore,path}','encoding','base64');
    elsif p_tool='filesystem.write' then expected:=jsonb_build_object('path',b.runbook_config#>>'{managed_file_restore,path}','content',b.runbook_config#>>'{managed_file_restore,expectedContent}','overwrite',true,'operationId','kocre-'||j.id||'-managed-file-restore-v1');
    else raise exception 'support_tool_not_allowed' using errcode='42501'; end if;
    if p_args<>expected or p_mutating is distinct from (p_tool='filesystem.write') or (p_mutating and p_step_key<>'managed_file_restore:restore:v1') then raise exception 'support_tool_not_allowed' using errcode='42501'; end if;
  else raise exception 'support_runbook_invalid' using errcode='42501'; end if;
  select * into o from public.technician_operations where job_id=j.id and step_key=p_step_key for update;
  if found then
    if o.device_binding_id<>b.id or o.pc_device_id<>b.pc_device_id or o.runbook_id<>p_runbook_id or o.tool<>p_tool or o.args<>p_args or o.mutating<>p_mutating then
      raise exception 'support_operation_conflict' using errcode='23505';
    end if;
    return jsonb_build_object('operation',to_jsonb(o),'created',false,'blockedOperation',null);
  end if;
  if p_mutating then
    select * into blocking from public.technician_operations where pc_device_id=b.pc_device_id and mutating and state in ('prepared','dispatched','pending','unknown') for update;
    if found then return jsonb_build_object('operation',null,'created',false,'blockedOperation',to_jsonb(blocking)); end if;
  end if;
  insert into public.technician_operations(organization_id,job_id,step_key,device_binding_id,pc_device_id,runbook_id,tool,args,mutating,created_fence)
    values(j.organization_id,j.id,p_step_key,b.id,b.pc_device_id,p_runbook_id,p_tool,p_args,p_mutating,p_fence) returning * into o;
  return jsonb_build_object('operation',to_jsonb(o),'created',true,'blockedOperation',null);
end; $$;

create function public.support_record_operation(p_operation_id uuid,p_job_id uuid,p_worker_id text,p_fence bigint,p_state text,p_receipt jsonb default '{}'::jsonb,p_evidence jsonb default '{}'::jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare j public.technician_jobs; o public.technician_operations;
begin
  j:=support_private.lock_job(p_job_id,p_worker_id,p_fence);
  select * into o from public.technician_operations where id=p_operation_id for update;
  if not found or o.job_id<>j.id or o.organization_id<>j.organization_id or o.device_binding_id is distinct from j.device_binding_id then raise exception 'support_operation_forbidden' using errcode='42501'; end if;
  if p_state not in ('dispatched','pending','unknown','completed','failed') or p_state is null or jsonb_typeof(p_receipt) is distinct from 'object' or jsonb_typeof(p_evidence) is distinct from 'object' then raise exception 'support_operation_result_invalid' using errcode='22023'; end if;
  if o.state in ('completed','failed') and p_state<>o.state then raise exception 'support_operation_terminal' using errcode='40001'; end if;
  if p_state='dispatched' then
    perform public.support_assert_execution(p_job_id,p_worker_id,p_fence,o.device_binding_id,o.runbook_id);
    if o.state<>'prepared' then raise exception 'support_operation_already_dispatched' using errcode='40001'; end if;
  end if;
  if p_evidence->>'verified'='true' and (p_state<>'completed' or o.tool<>'filesystem.read' or o.mutating) then
    raise exception 'support_independent_verification_required' using errcode='22023';
  end if;
  -- Only a known pre-effect/native failure can release a mutation lock. Unknown
  -- dispatch outcomes must use pending/unknown until the original UUID reconciles.
  if o.mutating and p_state='failed' and o.state<>'prepared' and coalesce(p_evidence->>'noEffect',p_receipt->>'noEffect','false')<>'true' then
    raise exception 'support_uncertain_effect_requires_reconciliation' using errcode='40001';
  end if;
  update public.technician_operations set state=p_state,receipt=receipt||p_receipt,evidence=evidence||p_evidence,updated_at=clock_timestamp() where id=o.id returning * into o;
  return to_jsonb(o);
end; $$;

create function support_private.parent_consistency()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare c public.support_conversations; t public.tickets; m public.ticket_messages;
begin
  if tg_table_name='support_conversations' then
    select * into c from public.support_conversations where id=new.id;
    if c.ticket_id is not null then
      select * into t from public.tickets where id=c.ticket_id;
      if t.support_conversation_id is distinct from c.id or t.organization_id<>c.organization_id then raise exception 'support_parent_inconsistent' using errcode='23514'; end if;
    end if;
    if exists(select 1 from public.ticket_messages where conversation_id=c.id and (ticket_id is distinct from c.ticket_id or organization_id<>c.organization_id)) then raise exception 'support_message_parent_inconsistent' using errcode='23514'; end if;
  elsif tg_table_name='tickets' then
    select * into t from public.tickets where id=new.id;
    if t.support_conversation_id is not null then
      select * into c from public.support_conversations where id=t.support_conversation_id;
      if c.ticket_id is distinct from t.id or c.organization_id<>t.organization_id then raise exception 'support_parent_inconsistent' using errcode='23514'; end if;
    end if;
  else
    select * into m from public.ticket_messages where id=new.id;
    if m.conversation_id is not null then
      select * into c from public.support_conversations where id=m.conversation_id;
      if m.ticket_id is distinct from c.ticket_id or m.organization_id<>c.organization_id then raise exception 'support_message_parent_inconsistent' using errcode='23514'; end if;
    end if;
  end if;
  return null;
end; $$;
create constraint trigger support_conversation_consistency after insert or update on public.support_conversations deferrable initially deferred for each row execute function support_private.parent_consistency();
create constraint trigger support_ticket_consistency after insert or update on public.tickets deferrable initially deferred for each row execute function support_private.parent_consistency();
create constraint trigger support_message_consistency after insert or update on public.ticket_messages deferrable initially deferred for each row execute function support_private.parent_consistency();

-- New Postgres functions have PUBLIC EXECUTE by default. Every public support
-- RPC and private helper is intentionally unavailable to browser roles.
revoke all on all functions in schema support_private from public,anon,authenticated;
grant execute on all functions in schema support_private to service_role;
do $$ declare f record; begin
  for f in select p.oid::regprocedure signature from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in ('support_ensure_conversation','support_enqueue_ticket','support_submit_message','support_create_ticket','support_action','support_claim_job','support_checkpoint_job','support_promote_job','support_finish_job','support_assert_execution','support_begin_operation','support_record_operation')
  loop
    execute format('revoke all on function %s from public, anon, authenticated',f.signature);
    execute format('grant execute on function %s to service_role',f.signature);
  end loop;
end $$;

commit;
