// Generate one pinned release transaction. This script never connects to a DB.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACTIVATION_CONFLICT_RELEASE } from './prepare-activation-conflict-release.mjs'

export const AUTOMATIC_ENROLLMENT_RELEASE = Object.freeze({
  version: '20261203071025', name: 'automatic_computer_enrollment', file: '20261203071025_automatic_computer_enrollment.sql',
  sourceSha256: 'eae2cf9e51010acfc9e2664396413fc5aa3dbf4dbddf3b1da9e5e83d0921650e',
  previous: Object.freeze([...ACTIVATION_CONFLICT_RELEASE.previous,
    Object.freeze({ version: ACTIVATION_CONFLICT_RELEASE.version, file: ACTIVATION_CONFLICT_RELEASE.file, sha256: ACTIVATION_CONFLICT_RELEASE.sourceSha256 })]),
  modifiedFunctions: Object.freeze(['computer_private.enrollment_guard()', 'public.computer_disconnect(uuid,uuid)', 'public.support_assert_execution(uuid,text,bigint,uuid,text)']),
  newFunctions: Object.freeze([
    'computer_private.setup_proof(public.computer_setup_operations,public.computer_enrollments,jsonb)',
    'public.computer_setup_prepare(uuid,uuid,uuid,text,text)', 'public.computer_setup_record(uuid,uuid,jsonb)',
    'public.computer_diagnostics_prepare(uuid,uuid,uuid,text)', 'public.computer_diagnostics_confirm(uuid,uuid,jsonb)', 'public.computer_diagnostics_reconcile(uuid,uuid,jsonb)',
  ]),
})
const root = fileURLToPath(new URL('..', import.meta.url))
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = code => { throw Object.assign(new Error(code), { code }) }
const protectedTables = ['organizations', 'service_orders', 'service_order_requests', 'profiles', 'devices', 'support_device_bindings', 'computer_enrollments', 'technician_jobs', 'technician_operations', 'tickets', 'ticket_messages', 'support_conversations', 'support_requests']
const array = values => 'array[' + values.map(value => "'" + value + "'").join(',') + ']::text[]'
const literal = value => "'" + value.replaceAll("'", "''") + "'"
function body(source, signature) {
  const name = signature.slice(0, signature.indexOf('('))
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches = [...source.matchAll(new RegExp(`create(?: or replace)? function ${escaped}\\([\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$;`, 'g'))]
  if (matches.length !== 1) fail('AUTOMATIC_ENROLLMENT_RELEASE_FUNCTION_SOURCE_INVALID')
  return matches[0][1]
}
export function buildAutomaticEnrollmentRelease(source, previousSources) {
  const spec = AUTOMATIC_ENROLLMENT_RELEASE
  if (typeof source !== 'string' || hash(source) !== spec.sourceSha256) fail('AUTOMATIC_ENROLLMENT_RELEASE_SOURCE_MISMATCH')
  for (const prior of spec.previous) if (typeof previousSources?.[prior.version] !== 'string' || hash(previousSources[prior.version]) !== prior.sha256) fail('AUTOMATIC_ENROLLMENT_RELEASE_PRIOR_SOURCE_MISMATCH')
  if (!/^begin;$/m.test(source) || !/\ncommit;\s*$/.test(source)) fail('AUTOMATIC_ENROLLMENT_RELEASE_TRANSACTION_BOUNDARY_INVALID')
  const ddl = source.replace(/^begin;$/m, '-- Transaction is owned by the guarded wrapper.').replace(/\ncommit;\s*$/, '\n')
  const delimiter = '$kocre_auto_source_eae2cf9e5101$'
  if (source.includes(delimiter)) fail('AUTOMATIC_ENROLLMENT_RELEASE_SOURCE_DELIMITER_COLLISION')
  const modified = spec.modifiedFunctions.map(signature => ({ signature,
    priorHash: hash(body(previousSources[signature.startsWith('public.support_') ? '20261202230516' : '20261203043755'], signature)), afterHash: hash(body(source, signature)) }))
  const newHashes = spec.newFunctions.map(signature => ({ signature, afterHash: hash(body(source, signature)) }))
  const previousChecks = spec.previous.map(prior => `  if (select count(*) from supabase_migrations.schema_migrations where version='${prior.version}')<>1
    or not exists(select 1 from supabase_migrations.schema_migrations where version='${prior.version}' and cardinality(statements)=1
      and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${prior.sha256}') then
    raise exception 'automatic_enrollment_release_prior_history_mismatch_${prior.version}';
  end if;`).join('\n')
  const projection = table => table === 'computer_enrollments' ? "to_jsonb(t)-array['verification_source','verification_receipt']"
    : table === 'support_device_bindings' ? "to_jsonb(t)-array['provider_kind','provider_enrollment_id','provider_integration_id','provider_grant_revision']" : 'to_jsonb(t)'
  const fingerprints = protectedTables.map(table => {
    const expr = projection(table)
    return `('${table}',${literal(`select count(*),encode(sha256(convert_to(coalesce(jsonb_agg(${expr} order by (${expr})::text)::text,'[]'),'UTF8')),'hex') from public.${table} t`)})`
  }).join(',\n    ')
  const sql = `-- Guarded automatic enrollment release: ${spec.file}
-- Source SHA256: ${spec.sourceSha256}
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-automatic-enrollment-release-${spec.version}',0));
lock table supabase_migrations.schema_migrations in share row exclusive mode;
lock table ${protectedTables.map(name => 'public.' + name).join(', ')} in share mode;
create temporary table automatic_release_rows(table_name text primary key,query text not null,row_count bigint not null,row_hash text not null) on commit drop;
create temporary table automatic_release_functions(fn_oid oid primary key,signature text not null,metadata jsonb not null,source_hash text not null,expected_hash text not null) on commit drop;
create temporary table automatic_release_authority(table_name text primary key,owner oid,acl aclitem[],rls boolean not null) on commit drop;

do $kocre_automatic_preflight$
declare item record; routine record; observed_hash text; row_count bigint; row_hash text;
begin
  if exists(select 1 from supabase_migrations.schema_migrations where version='${spec.version}') then raise exception 'automatic_enrollment_release_already_recorded'; end if;
${previousChecks}
  if to_regclass('public.computer_setup_operations') is not null or to_regclass('public.computer_diagnostic_authorizations') is not null
    or exists(select 1 from information_schema.columns where table_schema='public' and
      (table_name='computer_enrollments' and column_name in ('verification_source','verification_receipt')
        or table_name='support_device_bindings' and column_name in ('provider_kind','provider_enrollment_id','provider_integration_id','provider_grant_revision')))
    or exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='computer_private' and p.proname='setup_proof') or (n.nspname='public' and p.proname in ('computer_setup_prepare','computer_setup_record','computer_diagnostics_prepare','computer_diagnostics_confirm','computer_diagnostics_reconcile'))) then
    raise exception 'automatic_enrollment_release_surface_already_exists';
  end if;
  if exists(select 1 from public.technician_jobs where state in ('queued','running','waiting_customer','waiting_device')) then raise exception 'automatic_enrollment_release_active_jobs'; end if;
  if exists(select 1 from public.technician_operations where mutating and state in ('prepared','dispatched','pending','unknown')) then raise exception 'automatic_enrollment_release_unresolved_mutations'; end if;
  for item in select * from (values ${modified.map(item => `('${item.signature}','${item.priorHash}','${item.afterHash}')`).join(',')}) expected(signature,prior_hash,after_hash) loop
    select encode(sha256(convert_to(prosrc,'UTF8')),'hex') into observed_hash from pg_catalog.pg_proc where oid=to_regprocedure(item.signature);
    if observed_hash is distinct from item.prior_hash then raise exception 'automatic_enrollment_release_function_state_mismatch: %',item.signature; end if;
  end loop;
  for routine in select p.* from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','support_private','computer_private') and p.prokind='f' loop
    observed_hash:=encode(sha256(convert_to(routine.prosrc,'UTF8')),'hex');
    insert into pg_temp.automatic_release_functions values(routine.oid,routine.oid::regprocedure::text,to_jsonb(routine)-'prosrc',observed_hash,
      coalesce((select after_hash from (values ${modified.map(item => `('${item.signature}'::regprocedure,'${item.afterHash}')`).join(',')}) allowed(oid,after_hash) where allowed.oid=routine.oid),observed_hash));
  end loop;
  for item in select * from (values
    ${fingerprints}
  ) entries(table_name,query) loop
    execute item.query into row_count,row_hash;
    insert into pg_temp.automatic_release_rows values(item.table_name,item.query,row_count,row_hash);
    insert into pg_temp.automatic_release_authority select item.table_name,relowner,relacl,relrowsecurity from pg_catalog.pg_class where oid=('public.'||item.table_name)::regclass;
  end loop;
end;
$kocre_automatic_preflight$;

${ddl}

insert into supabase_migrations.schema_migrations(version,statements,name)
values('${spec.version}',array[${delimiter}${source}${delimiter}]::text[],'${spec.name}');

do $kocre_automatic_postflight$
declare item record; routine record; row_count bigint; row_hash text; relation_name text; actor text; privilege text;
begin
  if not exists(select 1 from supabase_migrations.schema_migrations where version='${spec.version}' and name='${spec.name}'
    and cardinality(statements)=1 and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${spec.sourceSha256}') then
    raise exception 'automatic_enrollment_release_history_verification_failed'; end if;
  if exists(select 1 from pg_temp.automatic_release_functions before left join pg_catalog.pg_proc after on after.oid=before.fn_oid
    where after.oid is null or to_jsonb(after)-'prosrc' is distinct from before.metadata
      or encode(sha256(convert_to(after.prosrc,'UTF8')),'hex')<>before.expected_hash) then
    raise exception 'automatic_enrollment_release_function_preservation_failed'; end if;
  for item in select * from (values ${newHashes.map(item => `('${item.signature}','${item.afterHash}')`).join(',')}) expected(signature,source_hash) loop
    select * into routine from pg_catalog.pg_proc where oid=to_regprocedure(item.signature);
    if not found or routine.prosecdef or routine.proconfig is distinct from array['search_path=""']::text[]
      or encode(sha256(convert_to(routine.prosrc,'UTF8')),'hex')<>item.source_hash
      or has_function_privilege('anon',routine.oid,'EXECUTE') or has_function_privilege('authenticated',routine.oid,'EXECUTE')
      or not has_function_privilege('service_role',routine.oid,'EXECUTE') then raise exception 'automatic_enrollment_release_rpc_authority_invalid: %',item.signature; end if;
  end loop;
  if exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','support_private','computer_private') and p.prokind='f'
      and not exists(select 1 from pg_temp.automatic_release_functions before where before.fn_oid=p.oid)
      and not p.oid=any(array[${spec.newFunctions.map(signature => `'${signature}'::regprocedure`).join(',')}])) then
    raise exception 'automatic_enrollment_release_unexpected_function'; end if;
  for item in select * from pg_temp.automatic_release_rows loop
    execute item.query into row_count,row_hash;
    if row_count<>item.row_count or row_hash<>item.row_hash then raise exception 'automatic_enrollment_release_protected_rows_changed: %',item.table_name; end if;
  end loop;
  if exists(select 1 from pg_temp.automatic_release_authority before join pg_catalog.pg_class after on after.oid=('public.'||before.table_name)::regclass
    where before.owner<>after.relowner or before.acl is distinct from after.relacl or before.rls<>after.relrowsecurity) then
    raise exception 'automatic_enrollment_release_existing_authority_changed'; end if;
  if exists(select 1 from public.computer_enrollments where verification_source<>'staff' or verification_receipt is not null)
    or exists(select 1 from public.support_device_bindings where provider_kind<>'legacy' or provider_enrollment_id is not null or provider_integration_id is not null or provider_grant_revision is not null)
    or exists(select 1 from public.computer_setup_operations) or exists(select 1 from public.computer_diagnostic_authorizations) then
    raise exception 'automatic_enrollment_release_invented_enrollment_or_scope'; end if;
  foreach relation_name in array array['computer_setup_operations','computer_diagnostic_authorizations']::text[] loop
    if not exists(select 1 from pg_catalog.pg_class where oid=('public.'||relation_name)::regclass and relrowsecurity) then raise exception 'automatic_enrollment_release_rls_missing'; end if;
    foreach actor in array array['anon','authenticated']::text[] loop
      foreach privilege in array array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']::text[] loop
        if has_table_privilege(actor,'public.'||relation_name,privilege) then raise exception 'automatic_enrollment_release_browser_access'; end if;
      end loop;
    end loop;
    foreach privilege in array array['SELECT','INSERT','UPDATE']::text[] loop
      if not has_table_privilege('service_role','public.'||relation_name,privilege) then raise exception 'automatic_enrollment_release_service_access_missing'; end if;
    end loop;
    foreach privilege in array array['DELETE','TRUNCATE','TRIGGER','REFERENCES']::text[] loop
      if has_table_privilege('service_role','public.'||relation_name,privilege) then raise exception 'automatic_enrollment_release_excess_service_access'; end if;
    end loop;
  end loop;
end;
$kocre_automatic_postflight$;
notify pgrst,'reload schema';
commit;
select jsonb_build_object('version','${spec.version}','name','${spec.name}',
  'sourceSha256',encode(sha256(convert_to(statements[1],'UTF8')),'hex'),'statementCount',cardinality(statements),
  'newPrivateTables',2,'newPrivilegedFunctions',6,'modifiedFunctions',3,'protectedTables',13) automatic_enrollment_release
from supabase_migrations.schema_migrations where version='${spec.version}';
`
  return { sql, metadata: { version: spec.version, name: spec.name, sourceSha256: spec.sourceSha256, sourceBytes: Buffer.byteLength(source),
    wrapperSha256: hash(sql), wrapperBytes: Buffer.byteLength(sql), previous: spec.previous.map(({ version, sha256 }) => ({ version, sourceSha256: sha256 })),
    modifiedFunctions: spec.modifiedFunctions, newFunctions: spec.newFunctions, protectedTables, execution: 'not_executed' } }
}
export async function prepareAutomaticEnrollmentRelease(outputPath, { sourceRoot = root } = {}) {
  if (typeof outputPath !== 'string' || !isAbsolute(outputPath) || !outputPath.endsWith('.sql')) fail('AUTOMATIC_ENROLLMENT_RELEASE_ABSOLUTE_SQL_PATH_REQUIRED')
  const directory = join(sourceRoot, 'supabase/migrations'), priorSources = {}
  const source = await readFile(join(directory, AUTOMATIC_ENROLLMENT_RELEASE.file), 'utf8')
  for (const prior of AUTOMATIC_ENROLLMENT_RELEASE.previous) priorSources[prior.version] = await readFile(join(directory, prior.file), 'utf8')
  const result = buildAutomaticEnrollmentRelease(source, priorSources)
  try { await writeFile(outputPath, result.sql, { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error; if (await readFile(outputPath, 'utf8') !== result.sql) fail('AUTOMATIC_ENROLLMENT_RELEASE_OUTPUT_EXISTS_DIFFERENT') }
  return { ...result.metadata, outputPath }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--output') fail('Usage: node scripts/prepare-automatic-enrollment-release.mjs --output /absolute/path/release.sql')
    console.log(JSON.stringify(await prepareAutomaticEnrollmentRelease(process.argv[3]), null, 2))
  } catch (error) { console.error(error.code || error.message); process.exitCode = 1 }
}
