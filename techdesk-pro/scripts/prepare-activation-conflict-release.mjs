// Emit one pinned correction transaction. This module never calls a database.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACTIVATION_RELEASE } from './prepare-customer-activation-release.mjs'

export const ACTIVATION_CONFLICT_RELEASE = Object.freeze({
  version: '20261203062353', name: 'activation_business_conflict_errors',
  file: '20261203062353_activation_business_conflict_errors.sql',
  sourceSha256: '04bf1280a05d44725b0ddd7fe00081e0da690a22213e72750caa03aac18fe90f',
  previous: Object.freeze([...ACTIVATION_RELEASE.previous, Object.freeze({ version: ACTIVATION_RELEASE.version, file: ACTIVATION_RELEASE.file, sha256: ACTIVATION_RELEASE.sourceSha256 })]),
  functions: Object.freeze([
    ['support_private.service_order_guard()', 1],
    ['public.service_order_publish(uuid,uuid,uuid,jsonb,jsonb,jsonb)', 1],
    ['public.service_order_action(uuid,uuid,uuid,uuid,integer,text,jsonb)', 2],
    ['public.support_action(uuid,uuid,jsonb)', 2],
    ['support_private.lock_job(uuid,text,bigint)', 1],
    ['public.support_checkpoint_job(uuid,text,bigint,text,jsonb,integer)', 2],
    ['support_private.begin_request(uuid,uuid,text,jsonb,uuid)', 1],
    ['public.support_record_operation(uuid,uuid,text,bigint,text,jsonb,jsonb)', 3],
    ['public.support_reconcile_operation(uuid,uuid,text,bigint,uuid,text,jsonb,jsonb)', 1],
  ].map(([signature, raises]) => Object.freeze({ signature, raises }))),
})
const root = fileURLToPath(new URL('..', import.meta.url))
const sha256 = value => createHash('sha256').update(value).digest('hex')
const fail = code => { throw Object.assign(new Error(code), { code }) }
const protectedTables = ['organizations', 'service_orders', 'service_order_requests', 'profiles', 'devices', 'support_device_bindings', 'computer_enrollments', 'technician_jobs', 'technician_operations', 'tickets', 'ticket_messages', 'support_conversations', 'support_requests']
const arraySql = values => 'array[' + values.map(value => "'" + value + "'").join(',') + ']::text[]'

export function buildActivationConflictRelease(source, previousSources) {
  const spec = ACTIVATION_CONFLICT_RELEASE
  if (typeof source !== 'string' || sha256(source) !== spec.sourceSha256) fail('ACTIVATION_CONFLICT_RELEASE_SOURCE_MISMATCH')
  for (const previous of spec.previous) if (typeof previousSources?.[previous.version] !== 'string' || sha256(previousSources[previous.version]) !== previous.sha256) fail('ACTIVATION_CONFLICT_RELEASE_PRIOR_SOURCE_MISMATCH')
  const delimiter = '$kocre_conflict_source_04bf1280a05d$'
  if (source.includes(delimiter)) fail('ACTIVATION_CONFLICT_RELEASE_SOURCE_DELIMITER_COLLISION')
  const previousChecks = spec.previous.map(previous => `  if (select count(*) from supabase_migrations.schema_migrations where version='${previous.version}')<>1
    or not exists(select 1 from supabase_migrations.schema_migrations where version='${previous.version}' and cardinality(statements)=1
      and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${previous.sha256}') then
    raise exception 'activation_conflict_release_prior_history_mismatch_${previous.version}';
  end if;`).join('\n')
  const targets = spec.functions.map(({ signature, raises }) => `('${signature}',${raises})`).join(',\n    ')
  const fingerprint = "select count(*),encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text,'[]'),'UTF8')),'hex') from public.%I t"
  const sql = `-- Reviewed additive correction: ${spec.file}
-- Source SHA256: ${spec.sourceSha256}
-- Preserve historical source, every customer row, and all function authority.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-activation-conflict-release-${spec.version}',0));
lock table supabase_migrations.schema_migrations in share row exclusive mode;
lock table ${protectedTables.map(name => 'public.' + name).join(', ')} in share mode;
create temporary table conflict_release_rows(table_name text primary key,row_count bigint not null,row_hash text not null) on commit drop;
create temporary table conflict_release_functions(fn_oid oid primary key,signature text not null,definition text not null,expected_definition text not null,metadata jsonb not null) on commit drop;

do $kocre_conflict_preflight$
declare relation_name text; rows bigint; hash text; approved record; routine record;
  target regprocedure; definition text; occurrences integer;
  old_code constant text := 'errcode=''40001'''; new_code constant text := 'errcode=''PT409''';
begin
  if exists(select 1 from supabase_migrations.schema_migrations where version='${spec.version}') then
    raise exception 'activation_conflict_release_already_recorded';
  end if;
${previousChecks}
  if exists(select 1 from public.technician_jobs where state in ('queued','running','waiting_customer','waiting_device')) then
    raise exception 'activation_conflict_release_active_jobs';
  end if;
  if exists(select 1 from public.technician_operations where mutating and state in ('prepared','dispatched','pending','unknown')) then
    raise exception 'activation_conflict_release_unresolved_mutations';
  end if;
  for approved in select * from (values
    ${targets}
  ) as allowlist(signature,raises) loop
    target:=to_regprocedure(approved.signature);
    if target is null then raise exception 'activation_conflict_release_function_missing: %',approved.signature; end if;
    select (length(prosrc)-length(replace(prosrc,old_code,'')))/length(old_code) into occurrences from pg_catalog.pg_proc where oid=target;
    if occurrences<>approved.raises then raise exception 'activation_conflict_release_function_state_mismatch: %',approved.signature; end if;
  end loop;
  for routine in select p.* from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','support_private','computer_private') and p.prokind='f' loop
    definition:=pg_catalog.pg_get_functiondef(routine.oid);
    insert into pg_temp.conflict_release_functions values(routine.oid,routine.oid::regprocedure::text,definition,
      case when routine.oid=any(array[${spec.functions.map(f => "'" + f.signature + "'::regprocedure").join(',')}]) then replace(definition,old_code,new_code) else definition end,
      to_jsonb(routine)-'prosrc');
  end loop;
  foreach relation_name in array ${arraySql(protectedTables)} loop
    execute format('${fingerprint.replaceAll("'", "''")}',relation_name) into rows,hash;
    insert into pg_temp.conflict_release_rows values(relation_name,rows,hash);
  end loop;
end;
$kocre_conflict_preflight$;

${source}

insert into supabase_migrations.schema_migrations(version,statements,name)
values('${spec.version}',array[${delimiter}${source}${delimiter}]::text[],'${spec.name}');

do $kocre_conflict_postflight$
declare relation_name text; rows bigint; hash text;
begin
  if not exists(select 1 from supabase_migrations.schema_migrations where version='${spec.version}' and name='${spec.name}'
    and cardinality(statements)=1 and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${spec.sourceSha256}') then
    raise exception 'activation_conflict_release_history_verification_failed';
  end if;
  if exists(select 1 from pg_temp.conflict_release_functions before left join pg_catalog.pg_proc after on after.oid=before.fn_oid
      where after.oid is null or pg_catalog.pg_get_functiondef(after.oid) is distinct from before.expected_definition
        or (to_jsonb(after)-'prosrc') is distinct from before.metadata)
    or exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
      where n.nspname in ('public','support_private','computer_private') and p.prokind='f'
        and not exists(select 1 from pg_temp.conflict_release_functions before where before.fn_oid=p.oid)) then
    raise exception 'activation_conflict_release_function_preservation_failed';
  end if;
  if (select count(*) from pg_temp.conflict_release_functions where definition<>expected_definition)<>9
    or exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
      where n.nspname in ('public','support_private','computer_private') and p.prosrc ~* 'errcode[[:space:]]*=[[:space:]]*''40001''') then
    raise exception 'activation_conflict_release_patch_incomplete';
  end if;
  foreach relation_name in array ${arraySql(protectedTables)} loop
    execute format('${fingerprint.replaceAll("'", "''")}',relation_name) into rows,hash;
    if not exists(select 1 from pg_temp.conflict_release_rows r where r.table_name=relation_name and r.row_count=rows and r.row_hash=hash) then
      raise exception 'activation_conflict_release_protected_rows_changed: %',relation_name;
    end if;
  end loop;
end;
$kocre_conflict_postflight$;
notify pgrst,'reload schema';
commit;

select jsonb_build_object('version','${spec.version}','name','${spec.name}',
  'sourceSha256',encode(sha256(convert_to(statements[1],'UTF8')),'hex'),'statementCount',cardinality(statements),
  'functionsPatched',9,'businessRaisesPatched',14,'businessConflictCode','PT409') as activation_conflict_release
from supabase_migrations.schema_migrations where version='${spec.version}';
`
  return { sql, metadata: { version: spec.version, name: spec.name, sourceSha256: spec.sourceSha256,
    sourceBytes: Buffer.byteLength(source), wrapperSha256: sha256(sql), wrapperBytes: Buffer.byteLength(sql),
    previous: spec.previous.map(({ version, sha256 }) => ({ version, sourceSha256: sha256 })),
    functions: spec.functions, protectedTables, execution: 'not_executed' } }
}

export async function prepareActivationConflictRelease(outputPath, { sourceRoot = root } = {}) {
  if (typeof outputPath !== 'string' || !isAbsolute(outputPath) || !outputPath.endsWith('.sql')) fail('ACTIVATION_CONFLICT_RELEASE_ABSOLUTE_SQL_PATH_REQUIRED')
  const directory = join(sourceRoot, 'supabase/migrations'), previousSources = {}
  const source = await readFile(join(directory, ACTIVATION_CONFLICT_RELEASE.file), 'utf8')
  for (const previous of ACTIVATION_CONFLICT_RELEASE.previous) previousSources[previous.version] = await readFile(join(directory, previous.file), 'utf8')
  const result = buildActivationConflictRelease(source, previousSources)
  try { await writeFile(outputPath, result.sql, { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (await readFile(outputPath, 'utf8') !== result.sql) fail('ACTIVATION_CONFLICT_RELEASE_OUTPUT_EXISTS_DIFFERENT')
  }
  return { ...result.metadata, outputPath }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--output') fail('Usage: node scripts/prepare-activation-conflict-release.mjs --output /absolute/path/release.sql')
    console.log(JSON.stringify(await prepareActivationConflictRelease(process.argv[3]), null, 2))
  } catch (error) { console.error(error.code || error.message); process.exitCode = 1 }
}
