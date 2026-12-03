import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AUTOMATIC_ENROLLMENT_RELEASE, buildAutomaticEnrollmentRelease } from './prepare-automatic-enrollment-release.mjs'

export async function qualifyAutomaticEnrollmentRelease({ root, owner, as, test, ids, legacy }) {
  const spec = AUTOMATIC_ENROLLMENT_RELEASE, priorSources = {}
  const source = await readFile(join(root, 'supabase/migrations', spec.file), 'utf8')
  for (const prior of spec.previous) priorSources[prior.version] = await readFile(join(root, 'supabase/migrations', prior.file), 'utf8')
  const release = buildAutomaticEnrollmentRelease(source, priorSources)
  await owner.query('create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, statements text[],name text)')
  for (const prior of spec.previous) await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[$2]::text[],$3)', [prior.version, priorSources[prior.version], prior.file.slice(15, -4)])
  const functionsBefore = (await owner.query("select p.oid,to_jsonb(p) value from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','support_private','computer_private') order by p.oid")).rows
  const snapshots = async () => {
    const result = {}
    for (const table of release.metadata.protectedTables) {
      const subtract = table === 'computer_enrollments' ? "-array['verification_source','verification_receipt']" : table === 'support_device_bindings' ? "-array['provider_kind','provider_enrollment_id','provider_integration_id','provider_grant_revision']" : ''
      result[table] = (await owner.query(`select coalesce(jsonb_agg(to_jsonb(t)${subtract} order by (to_jsonb(t)${subtract})::text),'[]'::jsonb) value from public.${table} t`)).rows[0].value
    }
    return result
  }
  async function notApplied() {
    const surface = (await owner.query("select to_regclass('public.computer_setup_operations') is null setup_absent,to_regclass('public.computer_diagnostic_authorizations') is null approvals_absent,(select count(*)::int from information_schema.columns where table_schema='public' and (table_name='computer_enrollments' and column_name in ('verification_source','verification_receipt') or table_name='support_device_bindings' and column_name in ('provider_kind','provider_enrollment_id','provider_integration_id','provider_grant_revision'))) new_columns")).rows[0]
    assert.deepEqual(surface, { setup_absent: true, approvals_absent: true, new_columns: 0 })
    assert.deepEqual((await owner.query("select p.oid,to_jsonb(p) value from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','support_private','computer_private') order by p.oid")).rows, functionsBefore)
  }
  async function rejected(message) {
    await assert.rejects(owner.query(release.sql), error => { assert.equal(error.message, message); return true })
    await owner.query('rollback')
  }
  await test('guarded release pins every new and previous source and generates deterministically', async () => {
    assert.deepEqual(buildAutomaticEnrollmentRelease(source, priorSources), release)
    assert.throws(() => buildAutomaticEnrollmentRelease(source + '\n', priorSources), /SOURCE_MISMATCH/)
    assert.throws(() => buildAutomaticEnrollmentRelease(source, {}), /PRIOR_SOURCE_MISMATCH/)
    const broken = { ...priorSources, [spec.previous[0].version]: 'different historical source' }
    assert.throws(() => buildAutomaticEnrollmentRelease(source, broken), /PRIOR_SOURCE_MISMATCH/)
  })
  await test('missing or changed migration history refuses before DDL or customer data change', async () => {
    for (const prior of spec.previous) {
      await owner.query('delete from supabase_migrations.schema_migrations where version=$1', [prior.version])
      await rejected(`automatic_enrollment_release_prior_history_mismatch_${prior.version}`); await notApplied()
      await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[\'wrong source\'],\'fixture\')', [prior.version])
      await rejected(`automatic_enrollment_release_prior_history_mismatch_${prior.version}`); await notApplied()
      await owner.query('update supabase_migrations.schema_migrations set statements=array[$1]::text[],name=$2 where version=$3', [priorSources[prior.version], prior.file.slice(15, -4), prior.version])
    }
  })
  await test('partial surfaces and a recorded version cannot be overwritten', async () => {
    await owner.query('create table public.computer_setup_operations(id uuid)')
    await rejected('automatic_enrollment_release_surface_already_exists')
    await owner.query('drop table public.computer_setup_operations')
    await owner.query("create function public.computer_setup_prepare() returns boolean language sql as $$select true$$")
    await rejected('automatic_enrollment_release_surface_already_exists')
    await owner.query('drop function public.computer_setup_prepare()')
    await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[\'existing\'],\'fixture\')', [spec.version])
    await rejected('automatic_enrollment_release_already_recorded')
    await owner.query('delete from supabase_migrations.schema_migrations where version=$1', [spec.version])
    await notApplied()
  })
  await test('changed existing function bodies fail the exact prior-state check', async () => {
    const before = (await owner.query("select pg_get_functiondef('public.computer_disconnect(uuid,uuid)'::regprocedure) value")).rows[0].value
    await owner.query(before.replace("computer_not_found", "fixture_changed_not_found"))
    await rejected('automatic_enrollment_release_function_state_mismatch: public.computer_disconnect(uuid,uuid)')
    await owner.query(before)
    await notApplied()
  })
  await test('active jobs and unresolved mutations require an idle release window', async () => {
    const submitted = await as('service_role', 'select support_submit_message($1,$2,$3) value', [ids.client, randomUUID(), { message: 'Automatic enrollment release fixture', requestedAction: 'request_support', deviceId: legacy.device_id }])
    const conversation = submitted.rows[0].value.conversation.id
    await rejected('automatic_enrollment_release_active_jobs'); await notApplied()
    const job = (await owner.query('select id from technician_jobs where conversation_id=$1', [conversation])).rows[0].id
    await owner.query("update technician_jobs set state='human_owned' where id=$1", [job])
    const pc = (await owner.query('select pc_device_id from computer_enrollments where id=$1', [legacy.id])).rows[0].pc_device_id
    const b = (await as('service_role', "insert into support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,scope_kind,scope_evidence,approved_by,expires_at) values($1,$2,$3,array['health_diagnostics'],'operator','Explicit isolated release fixture',$4,clock_timestamp()+interval '1 hour') returning id", [ids.org, legacy.device_id, pc, ids.admin])).rows[0].id
    const operation = (await owner.query("insert into technician_operations(organization_id,job_id,step_key,device_binding_id,pc_device_id,runbook_id,tool,args,mutating,state,created_fence) values($1,$2,'automatic-release-idle',$3,$4,'health_diagnostics','fixture.mutation','{}',true,'unknown',0) returning id", [ids.org, job, b, pc])).rows[0].id
    await rejected('automatic_enrollment_release_unresolved_mutations'); await notApplied()
    await owner.query('delete from technician_operations where id=$1', [operation])
  })
  await test('history insertion failure rolls back all new tables, columns and function replacements', async () => {
    const before = await snapshots()
    await owner.query(`create function supabase_migrations.automatic_fixture_fail_history() returns trigger language plpgsql as $$begin if new.version='${spec.version}' then raise exception 'automatic_fixture_history_failure'; end if; return new; end$$;create trigger automatic_fixture_fail_history before insert on supabase_migrations.schema_migrations for each row execute function supabase_migrations.automatic_fixture_fail_history()`)
    await rejected('automatic_fixture_history_failure'); await notApplied()
    assert.deepEqual(await snapshots(), before)
    await owner.query('drop trigger automatic_fixture_fail_history on supabase_migrations.schema_migrations;drop function supabase_migrations.automatic_fixture_fail_history()')
  })
  await test('postflight detects unexpected protected-row mutation and rolls it back with the schema', async () => {
    const before = await snapshots()
    await owner.query(`create function supabase_migrations.automatic_fixture_touch_row() returns trigger language plpgsql as $$begin if new.version='${spec.version}' then update public.organizations set name='Wrong release mutation' where id='${ids.org}'; end if; return new; end$$;create trigger automatic_fixture_touch_row before insert on supabase_migrations.schema_migrations for each row execute function supabase_migrations.automatic_fixture_touch_row()`)
    await rejected('automatic_enrollment_release_protected_rows_changed: organizations'); await notApplied()
    assert.deepEqual(await snapshots(), before)
    await owner.query('drop trigger automatic_fixture_touch_row on supabase_migrations.schema_migrations;drop function supabase_migrations.automatic_fixture_touch_row()')
  })
  await test('exact schema, private RPCs and source history commit together without inventing installation or grants', async () => {
    const before = await snapshots()
    await owner.query(release.sql)
    assert.deepEqual(await snapshots(), before)
    assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1', [spec.version])).rows[0].statements, [source])
    for (const prior of spec.previous) assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1', [prior.version])).rows[0].statements, [priorSources[prior.version]])
    assert.equal((await owner.query('select count(*)::int n from computer_setup_operations')).rows[0].n, 0)
    assert.equal((await owner.query('select count(*)::int n from computer_diagnostic_authorizations')).rows[0].n, 0)
  })
  await test('a completed release cannot replay or rewrite its source history', async () => {
    await rejected('automatic_enrollment_release_already_recorded')
    assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1', [spec.version])).rows[0].statements, [source])
  })
  return release.metadata
}
