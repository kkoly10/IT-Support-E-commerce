-- Intentional business conflicts must not masquerade as engine serialization
-- failures: affected PostgREST versions can retry SQLSTATE 40001 indefinitely.
-- Primary source: https://supabase.com/kb/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions-77326b
-- PT409 is a terminal HTTP 409. Preserve all error messages, checks, locks,
-- function identities, owners, security modes, settings, and grants.
-- Historical migrations remain unchanged. This bounded allowlist patches only
-- the exact nine previously reviewed function bodies and fourteen raise sites.
-- Actual serialization failures raised by PostgreSQL are not intercepted.
-- No customer rows, support grants, endpoints, receipts, or jobs are mutated.

do $kocre_business_conflicts$
declare
  expected record;
  target regprocedure;
  before_body text;
  after_body text;
  before_metadata jsonb;
  after_metadata jsonb;
  definition text;
  replacements integer;
  patched_functions integer := 0;
  patched_raises integer := 0;
  old_code constant text := 'errcode=''40001''';
  new_code constant text := 'errcode=''PT409''';
begin
  for expected in select * from (values
    ('support_private.service_order_guard()','5a0076beaf744daf9afb29c9b07958756a1d2c9271283c9a1224133de81550e5',1),
    ('public.service_order_publish(uuid,uuid,uuid,jsonb,jsonb,jsonb)','fa85323796786247da9afb89f1d572e521ef26a1b7e00e696c54207476cf7bd0',1),
    ('public.service_order_action(uuid,uuid,uuid,uuid,integer,text,jsonb)','7ff659bb7eb5cfe8315a7dffe836914e15ae6dc55589f132d1ea6d63689919a9',2),
    ('public.support_action(uuid,uuid,jsonb)','925dbfaa3f1b115b646bab161d70ee237f0f3c4619e24887a1efbe61d7fb7c61',2),
    ('support_private.lock_job(uuid,text,bigint)','70721969e68db61c096d9317d21da645d2c0ff94903cc8464daf76b305e157e7',1),
    ('public.support_checkpoint_job(uuid,text,bigint,text,jsonb,integer)','53ac614c75265443686ef3f29f81734be8fa378b665696e0873051c6fb34dc6f',2),
    ('support_private.begin_request(uuid,uuid,text,jsonb,uuid)','44ae8171170ea1b5cf9e72b64227124e66634b90c19a52fb34c7bc389736545f',1),
    ('public.support_record_operation(uuid,uuid,text,bigint,text,jsonb,jsonb)','2981d4c63516abb94b4b56cbf7b2f879ae73a5343583f3e2678f3adff885bd09',3),
    ('public.support_reconcile_operation(uuid,uuid,text,bigint,uuid,text,jsonb,jsonb)','848179aa02fd6e9af05fc77c20fd27f72f02fe5c99690166165d6506de7b2177',1)
  ) as approved(signature,source_sha256,raise_count) loop
    target := pg_catalog.to_regprocedure(expected.signature);
    if target is null then
      raise exception 'business_conflict_function_missing: %',expected.signature;
    end if;
    select p.prosrc,pg_catalog.to_jsonb(p)-'prosrc' into before_body,before_metadata
      from pg_catalog.pg_proc p where p.oid=target;
    if pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(before_body,'UTF8')),'hex')<>expected.source_sha256
      or not exists(select 1 from pg_catalog.pg_proc p where p.oid=target
        and not p.prosecdef and p.proconfig @> array['search_path=""']) then
      raise exception 'business_conflict_source_mismatch: %',expected.signature;
    end if;
    replacements := (pg_catalog.length(before_body)-pg_catalog.length(pg_catalog.replace(before_body,old_code,''))) / pg_catalog.length(old_code);
    if replacements<>expected.raise_count then
      raise exception 'business_conflict_raise_count_mismatch: %',expected.signature;
    end if;
    definition := pg_catalog.pg_get_functiondef(target);
    execute pg_catalog.replace(definition,old_code,new_code);
    select p.prosrc,pg_catalog.to_jsonb(p)-'prosrc' into after_body,after_metadata
      from pg_catalog.pg_proc p where p.oid=target;
    if after_body is distinct from pg_catalog.replace(before_body,old_code,new_code)
      or after_metadata is distinct from before_metadata then
      raise exception 'business_conflict_preservation_failed: %',expected.signature;
    end if;
    patched_functions := patched_functions+1;
    patched_raises := patched_raises+replacements;
  end loop;
  if patched_functions<>9 or patched_raises<>14 then
    raise exception 'business_conflict_patch_incomplete';
  end if;
end;
$kocre_business_conflicts$;
