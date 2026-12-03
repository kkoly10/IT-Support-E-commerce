-- Reconcile a terminal job's exact managed-file receipt without reviving its
-- execution authority. A new authorized worker may release an old target lock,
-- but must independently reread the device before deciding any new effect.
begin;

create function public.support_reconcile_operation(
  p_operation_id uuid,p_job_id uuid,p_worker_id text,p_fence bigint,
  p_binding_id uuid,p_runbook_id text,p_receipt jsonb,p_evidence jsonb default '{}'::jsonb
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  j public.technician_jobs; source_job public.technician_jobs;
  b public.support_device_bindings; source_binding public.support_device_bindings;
  o public.technician_operations; expected jsonb; native_result jsonb;
  outcome text; basis text; no_effect boolean := false;
begin
  -- This checks the caller's current lease, human control, exact target, active
  -- scope and service entitlement. It does not grant the old job a new lease.
  perform public.support_assert_execution(p_job_id,p_worker_id,p_fence,p_binding_id,p_runbook_id);
  select * into j from public.technician_jobs where id=p_job_id;
  select * into b from public.support_device_bindings where id=p_binding_id;
  -- Refuse an active source before locking its operation. Dispatch locks the
  -- operation before the binding; we already hold the current binding, so
  -- waiting for an active writer's operation would invert that lock order.
  select * into o from public.technician_operations where id=p_operation_id;
  if not found or o.job_id=j.id or o.organization_id<>j.organization_id
    or o.pc_device_id<>b.pc_device_id or o.runbook_id<>'managed_file_restore'
    or p_runbook_id is distinct from 'managed_file_restore' or o.tool<>'filesystem.write'
    or not o.mutating or o.step_key<>'managed_file_restore:restore:v1' then
    raise exception 'support_reconciliation_target_denied' using errcode='42501';
  end if;
  select * into source_job from public.technician_jobs where id=o.job_id;
  if source_job.id is null or source_job.organization_id<>j.organization_id
    or source_job.state not in ('cancelled','human_owned','succeeded','failed')
    or source_job.lease_owner is not null or source_job.lease_expires_at is not null then
    raise exception 'support_reconciliation_source_not_terminal' using errcode='42501';
  end if;
  -- Terminal jobs cannot be claimed or revived by the public workflow. Lock
  -- the operation only after that check, then revalidate its immutable identity
  -- and source authority under the row lock before releasing any target lock.
  select * into o from public.technician_operations where id=p_operation_id for update;
  if not found or o.job_id=j.id or o.organization_id<>j.organization_id
    or o.pc_device_id<>b.pc_device_id or o.runbook_id<>'managed_file_restore'
    or p_runbook_id is distinct from 'managed_file_restore' or o.tool<>'filesystem.write'
    or not o.mutating or o.step_key<>'managed_file_restore:restore:v1' then
    raise exception 'support_reconciliation_target_denied' using errcode='42501';
  end if;
  select * into source_job from public.technician_jobs where id=o.job_id;
  select * into source_binding from public.support_device_bindings where id=o.device_binding_id;
  if source_job.id is null or source_job.organization_id<>j.organization_id
    or source_job.state not in ('cancelled','human_owned','succeeded','failed')
    or source_job.lease_owner is not null or source_job.lease_expires_at is not null
    or source_job.device_binding_id is distinct from source_binding.id
    or source_binding.id is null or source_binding.organization_id<>j.organization_id
    or source_binding.pc_device_id<>o.pc_device_id
    or source_job.device_id is distinct from source_binding.device_id then
    raise exception 'support_reconciliation_source_not_terminal' using errcode='42501';
  end if;
  -- A revoked/replaced original binding remains immutable historical evidence.
  -- The NEW binding supplies current authority; the OLD binding defines what
  -- the original request actually asked the endpoint to do.
  expected:=jsonb_build_object(
    'path',source_binding.runbook_config#>>'{managed_file_restore,path}',
    'content',source_binding.runbook_config#>>'{managed_file_restore,expectedContent}',
    'overwrite',true,'operationId','kocre-'||source_job.id||'-managed-file-restore-v1'
  );
  if o.args<>expected or source_binding.runbook_config#>>'{managed_file_restore,expectedContent}' is null then
    raise exception 'support_reconciliation_operation_invalid' using errcode='23514';
  end if;
  if jsonb_typeof(p_receipt) is distinct from 'object'
    or jsonb_typeof(p_evidence) is distinct from 'object'
    or octet_length(p_receipt::text)>1048576 or octet_length(p_evidence::text)>20000
    or p_evidence->>'verified'='true' then
    raise exception 'support_reconciliation_evidence_invalid' using errcode='22023';
  end if;

  if (o.state='prepared' or (o.state='failed' and o.reconciled_by_job_id is not null
      and o.evidence->>'reconciliation'='never_dispatched'))
    and p_receipt='{}'::jsonb and p_evidence->>'reconciliation'='never_dispatched' then
    -- Dispatch is committed before every external call. Under this locked row,
    -- a terminal source job with a still-prepared operation cannot have called
    -- the provider through the execution protocol.
    outcome:='failed'; no_effect:=true; basis:='never_dispatched';
  else
    if p_receipt->>'deviceId' is distinct from o.pc_device_id
      or p_receipt->>'requestId' is distinct from o.pc_request_id::text
      or p_receipt->'pending' is distinct from 'false'::jsonb then
      raise exception 'support_reconciliation_receipt_identity' using errcode='22023';
    end if;
    native_result:=p_receipt->'result';
    if p_receipt->>'state'='completed'
      and jsonb_typeof(native_result)='object'
      and (native_result->'error' is null or native_result->'error'='null'::jsonb)
      and native_result->'success' is distinct from 'false'::jsonb
      and native_result->'executionVerified' is distinct from 'false'::jsonb
      and coalesce(native_result->>'effectOutcome','') not in ('unknown','not_started')
      and native_result->>'path'=o.args->>'path'
      and native_result->'bytes'=to_jsonb(octet_length(o.args->>'content'))
      and native_result->'atomic'='true'::jsonb
      and native_result->'overwritten'='true'::jsonb then
      outcome:='completed'; basis:='original_receipt';
    elsif (
      p_receipt->>'state'='not_started'
      or (
        p_receipt->>'state'='completed' and jsonb_typeof(native_result)='object'
        and (native_result->>'effectOutcome'='not_started' or native_result#>>'{error,outcome}'='not_started')
        and ((native_result->'error' is not null and native_result->'error'<>'null'::jsonb) or native_result->'success'='false'::jsonb)
      )
    ) and (native_result is null or native_result='null'::jsonb or jsonb_typeof(native_result)='object')
      and (native_result->>'effectOutcome' is null or native_result->>'effectOutcome'='not_started')
      and (native_result#>>'{error,outcome}' is null or native_result#>>'{error,outcome}'='not_started')
      and coalesce(native_result->'success','false'::jsonb)<>'true'::jsonb
      and coalesce(native_result->'atomic','false'::jsonb)<>'true'::jsonb
      and coalesce(native_result->'overwritten','false'::jsonb)<>'true'::jsonb
      and (native_result->'bytes' is null or native_result->'bytes'='null'::jsonb or native_result->'bytes'='0'::jsonb) then
      outcome:='failed'; no_effect:=true; basis:='original_no_effect_receipt';
    else
      -- Pending, unknown, missing and merely asserted noEffect outcomes retain
      -- the existing lock. This RPC never converts uncertainty into failure.
      raise exception 'support_reconciliation_outcome_unconfirmed' using errcode='22023';
    end if;
  end if;

  if o.state in ('completed','failed') then
    if o.reconciled_by_job_id is not null and o.state=outcome then return to_jsonb(o); end if;
    raise exception 'support_reconciliation_terminal_conflict' using errcode='40001';
  end if;
  update public.technician_operations set
    state=outcome,receipt=receipt||p_receipt,
    evidence=evidence||p_evidence||jsonb_build_object(
      'verified',false,'noEffect',no_effect,'reconciliation',basis,
      'reconciledAt',clock_timestamp(),'sourceJobId',source_job.id
    ),
    reconciled_by_job_id=j.id,updated_at=clock_timestamp()
    where id=o.id returning * into o;
  return to_jsonb(o);
end; $$;

revoke all on function public.support_reconcile_operation(uuid,uuid,text,bigint,uuid,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.support_reconcile_operation(uuid,uuid,text,bigint,uuid,text,jsonb,jsonb) to service_role;

commit;
