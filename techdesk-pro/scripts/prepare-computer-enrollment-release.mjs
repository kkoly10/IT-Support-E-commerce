// Prepare one reviewed migration transaction. This script never connects to a
// database and never repairs/replays unrelated migration history.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const COMPUTER_RELEASE = Object.freeze({
  version:'20261203043755',
  name:'customer_computer_enrollment',
  file:'20261203043755_customer_computer_enrollment.sql',
  sourceSha256:'0818b1ff7d9c92edc5a07a4262c8490d0100284260d0f54e0a5cb45652171bf8',
  previous:Object.freeze([
    Object.freeze({version:'20261202230516',file:'20261202230516_support_technician_loop.sql',sha256:'f98cd090713ad9199b24d51740f38a6a209bccd95adb9b2ba583f37a89700cd6'}),
    Object.freeze({version:'20261203003751',file:'20261203003751_support_operation_reconciliation.sql',sha256:'62ef03bd79a5285c1b1f793577dabcba1fe996f98de3b531685a66a5626827e5'}),
  ]),
})
const sha256=value=>createHash('sha256').update(value).digest('hex')
const root=fileURLToPath(new URL('..',import.meta.url))
const fail=code=>{throw Object.assign(new Error(code),{code})}

function removeOuterTransaction(source) {
  const start=source.indexOf('\nbegin;\n'),end=source.lastIndexOf('\ncommit;\n')
  if(start<0 || end<start || end+'\ncommit;\n'.length!==source.length
    || !source.slice(0,start).split('\n').every(line=>!line.trim() || line.trim().startsWith('--'))) fail('COMPUTER_RELEASE_TRANSACTION_SHAPE_INVALID')
  // Preserve every other byte, including comments and function bodies.
  return source.slice(0,start+1)+source.slice(start+'\nbegin;\n'.length,end+1)
}

export function buildComputerEnrollmentRelease(source,previousSources) {
  if(typeof source!=='string' || sha256(source)!==COMPUTER_RELEASE.sourceSha256) fail('COMPUTER_RELEASE_SOURCE_MISMATCH')
  for(const previous of COMPUTER_RELEASE.previous) {
    if(typeof previousSources?.[previous.version]!=='string' || sha256(previousSources[previous.version])!==previous.sha256) fail('COMPUTER_RELEASE_PRIOR_SOURCE_MISMATCH')
  }
  const body=removeOuterTransaction(source)
  const delimiter='$kocre_computer_source_0818b1ff7d9c$'
  if(source.includes(delimiter)) fail('COMPUTER_RELEASE_SOURCE_DELIMITER_COLLISION')
  const priorChecks=COMPUTER_RELEASE.previous.map(previous=>`  if (select count(*) from supabase_migrations.schema_migrations where version='${previous.version}')<>1
    or not exists(select 1 from supabase_migrations.schema_migrations where version='${previous.version}'
      and cardinality(statements)=1
      and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${previous.sha256}') then
    raise exception 'computer_release_prior_history_mismatch_${previous.version}';
  end if;`).join('\n')
  const sql=`-- Reviewed source: ${COMPUTER_RELEASE.file}
-- Source SHA256: ${COMPUTER_RELEASE.sourceSha256}
-- No history repair, source rewrite, endpoint call, or customer-row mutation.
-- If the result is uncertain, read back this exact history version before retry.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kocre-computer-enrollment-release-${COMPUTER_RELEASE.version}',0));
lock table supabase_migrations.schema_migrations in share row exclusive mode;
-- Hold the idle decision through commit: incoming work may wait briefly, but
-- the schema transaction never cancels or resolves an existing support job.
lock table public.technician_jobs, public.technician_operations in share mode;

do $kocre_computer_preflight$
begin
  if exists(select 1 from supabase_migrations.schema_migrations where version='${COMPUTER_RELEASE.version}') then
    raise exception 'computer_release_already_recorded';
  end if;
${priorChecks}
  if to_regnamespace('computer_private') is not null
    or to_regclass('public.computer_enrollments') is not null
    or exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in ('computer_register','computer_verify','computer_disconnect'))
    or exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.support_device_bindings'::regclass
      and tgname='support_binding_computer_guard' and not tgisinternal) then
    raise exception 'computer_release_surface_already_exists';
  end if;
  if exists(select 1 from public.technician_jobs where state in ('queued','running','waiting_customer','waiting_device')) then
    raise exception 'computer_release_active_jobs';
  end if;
  if exists(select 1 from public.technician_operations where mutating and state in ('prepared','dispatched','pending','unknown')) then
    raise exception 'computer_release_unresolved_mutations';
  end if;
end;
$kocre_computer_preflight$;

${body}

-- Retain the full original source, including its original transaction markers.
-- This record and every DDL/ACL change above commit together or not at all.
insert into supabase_migrations.schema_migrations(version,statements,name)
values('${COMPUTER_RELEASE.version}',array[${delimiter}${source}${delimiter}]::text[],'${COMPUTER_RELEASE.name}');

do $kocre_computer_postflight$
declare signature text; target regprocedure;
begin
  if not exists(select 1 from supabase_migrations.schema_migrations where version='${COMPUTER_RELEASE.version}'
    and name='${COMPUTER_RELEASE.name}' and cardinality(statements)=1
    and encode(sha256(convert_to(statements[1],'UTF8')),'hex')='${COMPUTER_RELEASE.sourceSha256}') then
    raise exception 'computer_release_history_verification_failed';
  end if;
  if not exists(select 1 from pg_catalog.pg_class where oid='public.computer_enrollments'::regclass and relrowsecurity) then
    raise exception 'computer_release_rls_verification_failed';
  end if;
  foreach signature in array array[
    'public.computer_register(uuid,uuid,uuid,text,text,text,uuid,text,uuid)',
    'public.computer_verify(uuid,uuid,text,text,text,timestamp with time zone)',
    'public.computer_disconnect(uuid,uuid)'
  ] loop
    target:=to_regprocedure(signature);
    if target is null or not exists(select 1 from pg_catalog.pg_proc where oid=target
      and not prosecdef and proconfig @> array['search_path=""'])
      or has_function_privilege('anon',target,'execute')
      or has_function_privilege('authenticated',target,'execute')
      or not has_function_privilege('service_role',target,'execute') then
      raise exception 'computer_release_rpc_verification_failed';
    end if;
  end loop;
end;
$kocre_computer_postflight$;
notify pgrst, 'reload schema';
commit;

select jsonb_build_object(
  'version','${COMPUTER_RELEASE.version}',
  'name','${COMPUTER_RELEASE.name}',
  'sourceSha256',encode(sha256(convert_to(statements[1],'UTF8')),'hex'),
  'statementCount',cardinality(statements),
  'schemaApplied',to_regclass('public.computer_enrollments') is not null
) as computer_release from supabase_migrations.schema_migrations where version='${COMPUTER_RELEASE.version}';
`
  return {sql,metadata:{version:COMPUTER_RELEASE.version,name:COMPUTER_RELEASE.name,sourceSha256:COMPUTER_RELEASE.sourceSha256,
    sourceBytes:Buffer.byteLength(source),wrapperSha256:sha256(sql),wrapperBytes:Buffer.byteLength(sql),
    previous:COMPUTER_RELEASE.previous.map(({version,sha256})=>({version,sourceSha256:sha256})),
    execution:'not_executed',requiresIdle:{jobStates:['queued','running','waiting_customer','waiting_device'],mutatingOperationStates:['prepared','dispatched','pending','unknown']}}}
}

export async function prepareComputerEnrollmentRelease(outputPath,{sourceRoot=root}={}) {
  if(typeof outputPath!=='string' || !isAbsolute(outputPath) || !outputPath.endsWith('.sql')) fail('COMPUTER_RELEASE_ABSOLUTE_SQL_PATH_REQUIRED')
  const directory=join(sourceRoot,'supabase/migrations')
  const source=await readFile(join(directory,COMPUTER_RELEASE.file),'utf8')
  const previousSources={}
  for(const previous of COMPUTER_RELEASE.previous) previousSources[previous.version]=await readFile(join(directory,previous.file),'utf8')
  const result=buildComputerEnrollmentRelease(source,previousSources)
  try { await writeFile(outputPath,result.sql,{flag:'wx',mode:0o600}) }
  catch(error) {
    if(error.code!=='EEXIST') throw error
    if(await readFile(outputPath,'utf8')!==result.sql) fail('COMPUTER_RELEASE_OUTPUT_EXISTS_DIFFERENT')
  }
  return {...result.metadata,outputPath}
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    if(process.argv.length!==4 || process.argv[2]!=='--output') fail('Usage: node scripts/prepare-computer-enrollment-release.mjs --output /absolute/path/release.sql')
    console.log(JSON.stringify(await prepareComputerEnrollmentRelease(process.argv[3]),null,2))
  } catch(error) { console.error(error.code || error.message); process.exitCode=1 }
}
