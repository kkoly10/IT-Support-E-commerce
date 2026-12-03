// Prepare one exact, reviewed schema transaction. No database call is made here.
// Existing customer rows and unrelated remote migration history are preserved.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ACTIVATION_RELEASE = Object.freeze({
  version: '20261203053854',
  name: 'acceptance_driven_customer_activation',
  file: '20261203053854_acceptance_driven_customer_activation.sql',
  sourceSha256: 'dcb1ee2c1ec3b59feb56a9eb53aeeb2578929693500a91119fe4d44fc6c2ee88',
  previous: Object.freeze([
    Object.freeze({ version: '20261202230516', file: '20261202230516_support_technician_loop.sql', sha256: 'f98cd090713ad9199b24d51740f38a6a209bccd95adb9b2ba583f37a89700cd6' }),
    Object.freeze({ version: '20261203003751', file: '20261203003751_support_operation_reconciliation.sql', sha256: '62ef03bd79a5285c1b1f793577dabcba1fe996f98de3b531685a66a5626827e5' }),
    Object.freeze({ version: '20261203043755', file: '20261203043755_customer_computer_enrollment.sql', sha256: '0818b1ff7d9c92edc5a07a4262c8490d0100284260d0f54e0a5cb45652171bf8' }),
  ]),
})
const sha256 = value => createHash('sha256').update(value).digest('hex')
const root = fileURLToPath(new URL('..', import.meta.url))
const fail = code => { throw Object.assign(new Error(code), { code }) }
const orderColumns = ['activation_mode', 'terms_version', 'terms_text', 'terms_hash', 'offer_snapshot', 'offer_hash', 'is_internal_test', 'setup_completed_at', 'setup_completed_by']
const protectedTables = ['organizations', 'service_orders', 'profiles', 'devices', 'support_device_bindings', 'computer_enrollments', 'technician_jobs', 'technician_operations', 'tickets', 'ticket_messages', 'support_conversations', 'support_requests']
const sqlArray = values => 'array[' + values.map(value => "'" + value + "'").join(',') + ']::text[]'

export function buildCustomerActivationRelease(source, previousSources) {
  if (typeof source !== 'string' || sha256(source) !== ACTIVATION_RELEASE.sourceSha256) fail('ACTIVATION_RELEASE_SOURCE_MISMATCH')
  for (const previous of ACTIVATION_RELEASE.previous) {
    if (typeof previousSources?.[previous.version] !== 'string' || sha256(previousSources[previous.version]) !== previous.sha256) fail('ACTIVATION_RELEASE_PRIOR_SOURCE_MISMATCH')
  }
  // The hash-pinned source has no outer transaction markers. Do not rewrite it.
  const delimiter = '$kocre_activation_source_dcb1ee2c1ec3$'
  if (source.includes(delimiter)) fail('ACTIVATION_RELEASE_SOURCE_DELIMITER_COLLISION')
  const priorChecks = ACTIVATION_RELEASE.previous.map(previous => `  if (select count(*) from supabase_migrations.schema_migrations where version='${previous.version}')<>1
    or not exists(select 1 from supabase_migrations.schema_migrations where version='${previous.version}'
      and cardinality(statements)=1
      and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${previous.sha256}') then
    raise exception 'activation_release_prior_history_mismatch_${previous.version}';
  end if;`).join('\n')
  const fingerprintQuery = `select count(*),encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(t)-$1 order by (to_jsonb(t)-$1)::text)::text,'[]'),'UTF8')),'hex') from public.%I t`
  const sql = `-- Reviewed source: ${ACTIVATION_RELEASE.file}
-- SHA256: ${ACTIVATION_RELEASE.sourceSha256}
-- On an uncertain result, read back this exact version before retrying.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-customer-activation-release-${ACTIVATION_RELEASE.version}',0));
lock table supabase_migrations.schema_migrations in share row exclusive mode;
-- Keep the idle decision and protected-row fingerprints stable through commit.
lock table ${protectedTables.map(name => 'public.' + name).join(', ')} in share mode;
create temporary table activation_release_rows(table_name text primary key,row_count bigint not null,row_hash text not null) on commit drop;

do $kocre_activation_preflight$
declare relation_name text; omitted text[]; rows bigint; hash text;
begin
  if exists(select 1 from supabase_migrations.schema_migrations where version='${ACTIVATION_RELEASE.version}') then
    raise exception 'activation_release_already_recorded';
  end if;
${priorChecks}
  if to_regclass('public.service_order_requests') is not null
    or exists(select 1 from pg_catalog.pg_attribute where not attisdropped and
      ((attrelid='public.organizations'::regclass and attname='is_internal_test')
      or (attrelid='public.service_orders'::regclass and attname=any(${sqlArray(orderColumns)}))))
    or exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='public' and p.proname in ('service_order_publish','service_order_action'))
        or (n.nspname='support_private' and p.proname in ('offer_snapshot','service_order_guard','service_order_request_guard','activation_actor','activation_check_keys'))) then
    raise exception 'activation_release_surface_already_exists';
  end if;
  if exists(select 1 from public.technician_jobs where state in ('queued','running','waiting_customer','waiting_device')) then
    raise exception 'activation_release_active_jobs';
  end if;
  if exists(select 1 from public.technician_operations where mutating and state in ('prepared','dispatched','pending','unknown')) then
    raise exception 'activation_release_unresolved_mutations';
  end if;
  if has_table_privilege('service_role','auth.users','select') then
    raise exception 'activation_release_unexpected_auth_privilege';
  end if;
  foreach relation_name in array ${sqlArray(protectedTables)} loop
    omitted:=case when relation_name='organizations' then array['is_internal_test']::text[]
      when relation_name='service_orders' then ${sqlArray(orderColumns)} else array[]::text[] end;
    execute format('${fingerprintQuery.replaceAll("'", "''")}',relation_name) into rows,hash using omitted;
    insert into pg_temp.activation_release_rows values(relation_name,rows,hash);
  end loop;
end;
$kocre_activation_preflight$;

${source}

-- This exact source record and all DDL/ACL changes commit together.
insert into supabase_migrations.schema_migrations(version,statements,name)
values('${ACTIVATION_RELEASE.version}',array[${delimiter}${source}${delimiter}]::text[],'${ACTIVATION_RELEASE.name}');

do $kocre_activation_postflight$
declare signature text; target regprocedure; role_name text; privilege_name text;
  relation_name text; omitted text[]; rows bigint; hash text;
begin
  if not exists(select 1 from supabase_migrations.schema_migrations where version='${ACTIVATION_RELEASE.version}'
    and name='${ACTIVATION_RELEASE.name}' and cardinality(statements)=1
    and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${ACTIVATION_RELEASE.sourceSha256}') then
    raise exception 'activation_release_history_verification_failed';
  end if;
  if not exists(select 1 from pg_catalog.pg_class where oid='public.service_order_requests'::regclass and relrowsecurity)
    or not exists(select 1 from pg_catalog.pg_class where oid='public.service_orders'::regclass and relrowsecurity) then
    raise exception 'activation_release_rls_verification_failed';
  end if;
  foreach signature in array array[
    'public.service_order_publish(uuid,uuid,uuid,jsonb,jsonb,jsonb)',
    'public.service_order_action(uuid,uuid,uuid,uuid,integer,text,jsonb)',
    'support_private.offer_snapshot(public.service_orders)',
    'support_private.service_order_guard()',
    'support_private.service_order_request_guard()',
    'support_private.activation_actor(uuid,uuid)',
    'support_private.activation_check_keys(text)'
  ] loop
    target:=to_regprocedure(signature);
    if target is null or not exists(select 1 from pg_catalog.pg_proc where oid=target
      and not prosecdef and proconfig @> array['search_path=""'])
      or has_function_privilege('anon',target,'execute')
      or has_function_privilege('authenticated',target,'execute')
      or not has_function_privilege('service_role',target,'execute') then
      raise exception 'activation_release_rpc_verification_failed: %',signature;
    end if;
  end loop;
  if not exists(select 1 from pg_catalog.pg_proc where oid='public.prevent_direct_commercial_activation()'::regprocedure
    and not prosecdef and proconfig @> array['search_path=""']) then
    raise exception 'activation_release_org_guard_verification_failed';
  end if;
  if not exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.organizations'::regclass
      and tgname='tr_prevent_direct_commercial_activation' and tgfoid='public.prevent_direct_commercial_activation()'::regprocedure
      and tgtype=23 and tgenabled='O' and not tgisinternal)
    or not exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.service_orders'::regclass
      and tgname='service_order_guard' and tgfoid='support_private.service_order_guard()'::regprocedure
      and tgtype=23 and tgenabled='O' and not tgisinternal)
    or not exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.service_order_requests'::regclass
      and tgname='service_order_request_guard' and tgfoid='support_private.service_order_request_guard()'::regprocedure
      and tgtype=27 and tgenabled='O' and not tgisinternal) then
    raise exception 'activation_release_trigger_verification_failed';
  end if;
  foreach role_name in array array['anon','authenticated'] loop
    foreach privilege_name in array array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
      if has_table_privilege(role_name,'public.service_order_requests',privilege_name)
        or ((role_name='anon' or privilege_name<>'SELECT') and has_table_privilege(role_name,'public.service_orders',privilege_name)) then
        raise exception 'activation_release_browser_acl_verification_failed';
      end if;
    end loop;
  end loop;
  foreach privilege_name in array array['UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
    if has_table_privilege('service_role','public.service_order_requests',privilege_name) then
      raise exception 'activation_release_receipt_acl_verification_failed';
    end if;
  end loop;
  if not has_table_privilege('service_role','public.service_order_requests','SELECT')
    or not has_table_privilege('service_role','public.service_order_requests','INSERT')
    or not has_table_privilege('authenticated','public.service_orders','SELECT')
    or has_table_privilege('service_role','auth.users','SELECT') then
    raise exception 'activation_release_required_acl_verification_failed';
  end if;
  if exists(select 1 from public.service_order_requests)
    or exists(select 1 from public.organizations where is_internal_test)
    or exists(select 1 from public.service_orders where activation_mode<>'manual' or is_internal_test
      or terms_version is not null or terms_text is not null or terms_hash is not null
      or offer_snapshot is not null or offer_hash is not null
      or setup_completed_at is not null or setup_completed_by is not null) then
    raise exception 'activation_release_initial_state_verification_failed';
  end if;
  foreach relation_name in array ${sqlArray(protectedTables)} loop
    omitted:=case when relation_name='organizations' then array['is_internal_test']::text[]
      when relation_name='service_orders' then ${sqlArray(orderColumns)} else array[]::text[] end;
    execute format('${fingerprintQuery.replaceAll("'", "''")}',relation_name) into rows,hash using omitted;
    if not exists(select 1 from pg_temp.activation_release_rows r where r.table_name=relation_name and r.row_count=rows and r.row_hash=hash) then
      raise exception 'activation_release_protected_rows_changed: %',relation_name;
    end if;
  end loop;
end;
$kocre_activation_postflight$;
notify pgrst,'reload schema';
commit;

select jsonb_build_object('version','${ACTIVATION_RELEASE.version}',
  'name','${ACTIVATION_RELEASE.name}',
  'sourceSha256',encode(sha256(convert_to(statements[1],'UTF8')),'hex'),
  'statementCount',cardinality(statements),'schemaApplied',to_regclass('public.service_order_requests') is not null)
  as activation_release from supabase_migrations.schema_migrations where version='${ACTIVATION_RELEASE.version}';
`
  return { sql, metadata: { version: ACTIVATION_RELEASE.version, name: ACTIVATION_RELEASE.name,
    sourceSha256: ACTIVATION_RELEASE.sourceSha256, sourceBytes: Buffer.byteLength(source),
    wrapperSha256: sha256(sql), wrapperBytes: Buffer.byteLength(sql),
    previous: ACTIVATION_RELEASE.previous.map(({ version, sha256 }) => ({ version, sourceSha256: sha256 })),
    protectedTables, execution: 'not_executed' } }
}

export async function prepareCustomerActivationRelease(outputPath, { sourceRoot = root } = {}) {
  if (typeof outputPath !== 'string' || !isAbsolute(outputPath) || !outputPath.endsWith('.sql')) fail('ACTIVATION_RELEASE_ABSOLUTE_SQL_PATH_REQUIRED')
  const directory = join(sourceRoot, 'supabase/migrations')
  const source = await readFile(join(directory, ACTIVATION_RELEASE.file), 'utf8')
  const previousSources = {}
  for (const previous of ACTIVATION_RELEASE.previous) previousSources[previous.version] = await readFile(join(directory, previous.file), 'utf8')
  const result = buildCustomerActivationRelease(source, previousSources)
  try { await writeFile(outputPath, result.sql, { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (await readFile(outputPath, 'utf8') !== result.sql) fail('ACTIVATION_RELEASE_OUTPUT_EXISTS_DIFFERENT')
  }
  return { ...result.metadata, outputPath }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--output') fail('Usage: node scripts/prepare-customer-activation-release.mjs --output /absolute/path/release.sql')
    console.log(JSON.stringify(await prepareCustomerActivationRelease(process.argv[3]), null, 2))
  } catch (error) { console.error(error.code || error.message); process.exitCode = 1 }
}
