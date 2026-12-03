// Reused by the disposable native PostgreSQL harness with --release-only.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ACTIVATION_RELEASE, buildCustomerActivationRelease } from './prepare-customer-activation-release.mjs'

export async function qualifyCustomerActivationRelease({ root, owner, as, test, denied, profile, ids }) {
  const source = await readFile(join(root, 'supabase/migrations', ACTIVATION_RELEASE.file), 'utf8'), previousSources = {}
  for (const previous of ACTIVATION_RELEASE.previous) previousSources[previous.version] = await readFile(join(root, 'supabase/migrations', previous.file), 'utf8')
  const release = buildCustomerActivationRelease(source, previousSources)
  const addedOrderColumns = ['activation_mode', 'terms_version', 'terms_text', 'terms_hash', 'offer_snapshot', 'offer_hash', 'is_internal_test', 'setup_completed_at', 'setup_completed_by']
  const protectedTables = ['organizations', 'service_orders', 'profiles', 'devices', 'support_device_bindings', 'computer_enrollments', 'technician_jobs', 'technician_operations', 'tickets', 'ticket_messages', 'support_conversations', 'support_requests']
  assert.deepEqual(new Set(release.metadata.protectedTables), new Set(protectedTables))
  await owner.query('create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key,statements text[],name text)')
  for (const previous of ACTIVATION_RELEASE.previous) {
    await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[$2]::text[],$3)', [previous.version, previousSources[previous.version], previous.file.slice(15, -4)])
  }

  // These rows genuinely predate the migration and its new columns. Existing
  // commercial state, old offers and support history must survive unchanged.
  await owner.query("insert into organizations(id,name,slug) values($1::uuid,'Fixture release staff',$1::text)", [ids.ops])
  await profile(ids.admin, ids.ops, 'admin')
  const fixture = { org: randomUUID(), lead: randomUUID(), client: randomUUID(), leadClient: randomUUID(), device: randomUUID() }
  await owner.query("insert into organizations(id,name,slug,plan,client_status,agreement_status,payment_status,onboarding_status,support_ready,support_activated_at,discovery_profile) values($1::uuid,'Fixture existing active customer',$1::text,'managed','active','signed','active','completed',true,'2026-01-01T12:00:00Z','{\"desired_goals\":\"Preserve this active fixture\"}'),($2::uuid,'Fixture existing lead',$2::text,'pending','lead','none','none','not_started',false,null,'{\"desired_goals\":\"Preserve this lead fixture\"}')", [fixture.org, fixture.lead])
  await profile(fixture.client, fixture.org)
  await profile(fixture.leadClient, fixture.lead)
  await owner.query("insert into service_orders(organization_id,service_key,supported_users,authorized_signer_user_id,price_version,monthly_cents,scope_summary,quote_valid_until,status,revision,accepted_at,accepted_by,accepted_name,activated_at,activated_by) values($1,'managed',2,$2,'fixture-existing',12500,'Fixture existing active service scope',now()+interval '1 day','active',4,'2026-01-01T12:00:00Z',$2,'Existing Fixture Signer','2026-01-01T12:00:00Z',$3),($4,'managed',2,$5,'fixture-offered',12500,'Fixture existing offered service scope',now()+interval '1 day','offered',0,null,null,null,null,null)", [fixture.org, fixture.client, ids.admin, fixture.lead, fixture.leadClient])
  await owner.query("insert into devices(id,organization_id,name,support_status) values($1,$2,'Fixture existing endpoint','enrolled')", [fixture.device, fixture.org])
  await as('service_role', null, "select public.computer_register(p_actor=>$1,p_request=>$2,p_organization=>$3,p_name=>'Fixture outstanding setup',p_platform=>'win32',p_basis=>'operator',p_service_order=>null,p_scope_evidence=>'Fixture explicit pre-release setup authority',p_existing_device=>null)", [ids.admin, randomUUID(), fixture.org])
  const submitted = (await as('service_role', null, 'select public.support_submit_message($1,$2,$3::jsonb) value', [fixture.client, randomUUID(), { message: 'Fixture release preservation support request', requestedAction: 'request_support', deviceId: fixture.device }])).rows[0].value
  const job = (await owner.query('select * from technician_jobs where conversation_id=$1', [submitted.conversation.id])).rows[0]
  await owner.query("update technician_jobs set state='human_owned' where id=$1", [job.id])
  const pc = randomUUID()
  const binding = (await as('service_role', null, "insert into support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,scope_kind,scope_evidence,approved_by,expires_at) values($1,$2,$3,array['health_diagnostics'],'operator','Fixture explicit release qualification authority',$4,clock_timestamp()+interval '1 hour') returning id", [fixture.org, fixture.device, pc, ids.admin])).rows[0]
  const operation = (await owner.query("insert into technician_operations(organization_id,job_id,step_key,device_binding_id,pc_device_id,runbook_id,tool,args,mutating,state,created_fence) values($1,$2,'fixture-release-operation',$3,$4,'health_diagnostics','fixture.mutation','{}',true,'completed',0) returning id", [fixture.org, job.id, binding.id, pc])).rows[0]

  const rowsSnapshot = async () => {
    const rows = {}
    for (const table of protectedTables) {
      const omitted = table === 'organizations' ? ['is_internal_test'] : table === 'service_orders' ? addedOrderColumns : []
      rows[table] = (await owner.query(`select coalesce(jsonb_agg(to_jsonb(t)-$1::text[] order by (to_jsonb(t)-$1::text[])::text),'[]'::jsonb) value from public.${table} t`, [omitted])).rows[0].value
    }
    return rows
  }
  const schemaSnapshot = async () => (await owner.query(`select jsonb_build_object(
    'columns',(select jsonb_agg(jsonb_build_object('table',table_name,'name',column_name,'type',data_type,'nullable',is_nullable,'default',column_default) order by table_name,ordinal_position) from information_schema.columns where table_schema='public' and table_name in ('organizations','service_orders')),
    'constraints',(select jsonb_agg(jsonb_build_object('name',conname,'definition',pg_get_constraintdef(oid)) order by conname) from pg_constraint where conrelid in ('public.organizations'::regclass,'public.service_orders'::regclass)),
    'organizationGuard',pg_get_functiondef('public.prevent_direct_commercial_activation()'::regprocedure),
    'organizationTrigger',(select pg_get_triggerdef(oid) from pg_trigger where tgrelid='public.organizations'::regclass and tgname='tr_prevent_direct_commercial_activation'),
    'orderAcl',(select relacl::text from pg_class where oid='public.service_orders'::regclass),
    'orderPolicies',(select jsonb_agg(jsonb_build_object('name',polname,'qual',pg_get_expr(polqual,polrelid),'roles',polroles::text) order by polname) from pg_policy where polrelid='public.service_orders'::regclass)
  ) value`)).rows[0].value
  const baselineSchema = await schemaSnapshot()
  const assertNotApplied = async () => {
    assert.deepEqual(await schemaSnapshot(), baselineSchema)
    const surface = (await owner.query("select to_regclass('public.service_order_requests') is null receipts_absent,(select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in ('service_order_publish','service_order_action') or n.nspname='support_private' and p.proname in ('offer_snapshot','service_order_guard','service_order_request_guard','activation_actor','activation_check_keys')) functions")).rows[0]
    assert.deepEqual(surface, { receipts_absent: true, functions: 0 })
    assert.equal((await owner.query('select count(*)::int n from supabase_migrations.schema_migrations where version=$1', [ACTIVATION_RELEASE.version])).rows[0].n, 0)
  }
  const rejectRelease = async message => {
    try { await denied(owner.query(release.sql), 'P0001', message) }
    finally { await owner.query('rollback') }
  }
  const historyHook = async body => {
    await owner.query(`create function supabase_migrations.activation_fixture_release_hook() returns trigger language plpgsql as $$ begin if new.version='${ACTIVATION_RELEASE.version}' then ${body} end if; return new; end $$; create trigger activation_fixture_release_hook before insert on supabase_migrations.schema_migrations for each row execute function supabase_migrations.activation_fixture_release_hook()`)
  }
  const removeHistoryHook = async () => owner.query('drop trigger activation_fixture_release_hook on supabase_migrations.schema_migrations; drop function supabase_migrations.activation_fixture_release_hook()')

  await test('guarded release generation pins the exact new and dependency sources deterministically', async () => {
    assert.deepEqual(buildCustomerActivationRelease(source, previousSources), release)
    assert.throws(() => buildCustomerActivationRelease(source + '\n', previousSources), /ACTIVATION_RELEASE_SOURCE_MISMATCH/)
    assert.throws(() => buildCustomerActivationRelease(source, {}), /ACTIVATION_RELEASE_PRIOR_SOURCE_MISMATCH/)
    for (const previous of ACTIVATION_RELEASE.previous) assert.throws(() => buildCustomerActivationRelease(source, { ...previousSources, [previous.version]: 'wrong' }), /ACTIVATION_RELEASE_PRIOR_SOURCE_MISMATCH/)
  })
  await test('missing, corrupted, or multistatement dependency history refuses release without schema or row changes', async () => {
    const before = await rowsSnapshot()
    for (const previous of ACTIVATION_RELEASE.previous) {
      await owner.query('delete from supabase_migrations.schema_migrations where version=$1', [previous.version])
      await rejectRelease(`activation_release_prior_history_mismatch_${previous.version}`)
      await assertNotApplied()
      await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[\'wrong source\'],\'fixture\')', [previous.version])
      await rejectRelease(`activation_release_prior_history_mismatch_${previous.version}`)
      await assertNotApplied()
      await owner.query("update supabase_migrations.schema_migrations set statements=array[$1,'extra statement']::text[] where version=$2", [previousSources[previous.version], previous.version])
      await rejectRelease(`activation_release_prior_history_mismatch_${previous.version}`)
      await assertNotApplied()
      await owner.query('update supabase_migrations.schema_migrations set statements=array[$1]::text[],name=$2 where version=$3', [previousSources[previous.version], previous.file.slice(15, -4), previous.version])
    }
    assert.deepEqual(await rowsSnapshot(), before)
  })
  await test('an existing new column, table, function overload, or recorded version refuses a partial release', async () => {
    await owner.query('alter table organizations add column is_internal_test boolean')
    await rejectRelease('activation_release_surface_already_exists')
    await owner.query('alter table organizations drop column is_internal_test')
    await owner.query('create table service_order_requests(id uuid)')
    await rejectRelease('activation_release_surface_already_exists')
    await owner.query('drop table service_order_requests')
    await owner.query('create function public.service_order_publish() returns boolean language sql as $$ select true $$')
    await rejectRelease('activation_release_surface_already_exists')
    await owner.query('drop function public.service_order_publish()')
    await owner.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array['already recorded'],'fixture')", [ACTIVATION_RELEASE.version])
    await rejectRelease('activation_release_already_recorded')
    await owner.query('delete from supabase_migrations.schema_migrations where version=$1', [ACTIVATION_RELEASE.version])
    await assertNotApplied()
  })
  await test('every active job or unresolved mutating operation requires an idle window without changing work', async () => {
    for (const state of ['queued', 'running', 'waiting_customer', 'waiting_device']) {
      await owner.query("update technician_jobs set state=$1,lease_owner=case when $1='running' then 'fixture-worker' else null end,lease_expires_at=case when $1='running' then now()+interval '1 hour' else null end where id=$2", [state, job.id])
      const before = await rowsSnapshot()
      await rejectRelease('activation_release_active_jobs')
      await assertNotApplied()
      assert.deepEqual(await rowsSnapshot(), before)
    }
    await owner.query("update technician_jobs set state='human_owned',lease_owner=null,lease_expires_at=null where id=$1", [job.id])
    for (const state of ['prepared', 'dispatched', 'pending', 'unknown']) {
      await owner.query('update technician_operations set state=$1 where id=$2', [state, operation.id])
      const before = await rowsSnapshot()
      await rejectRelease('activation_release_unresolved_mutations')
      await assertNotApplied()
      assert.deepEqual(await rowsSnapshot(), before)
    }
    await owner.query("update technician_operations set state='completed' where id=$1", [operation.id])
  })
  await test('a history insert failure rolls back all columns, replaced guards, policies, ACLs, and data', async () => {
    const before = await rowsSnapshot()
    await historyHook("raise exception 'activation_fixture_history_failure';")
    try {
      await rejectRelease('activation_fixture_history_failure')
      await assertNotApplied()
      assert.deepEqual(await rowsSnapshot(), before)
    } finally { await removeHistoryHook() }
  })
  await test('postflight detects altered source or protected rows and rolls back both DDL and history', async () => {
    const before = await rowsSnapshot()
    await historyHook("new.statements:=array['corrupted source'];")
    try {
      await rejectRelease('activation_release_history_verification_failed')
      await assertNotApplied()
      assert.deepEqual(await rowsSnapshot(), before)
    } finally { await removeHistoryHook() }
    await historyHook(`update public.organizations set notes='Fixture unexpected mutation' where id='${fixture.org}'::uuid;`)
    try {
      await rejectRelease('activation_release_protected_rows_changed: organizations')
      await assertNotApplied()
      assert.deepEqual(await rowsSnapshot(), before)
    } finally { await removeHistoryHook() }
  })
  await test('one successful transaction commits exact source history and schema while preserving every old row', async () => {
    const before = await rowsSnapshot()
    await owner.query(release.sql)
    assert.deepEqual(await rowsSnapshot(), before)
    const history = (await owner.query('select * from supabase_migrations.schema_migrations where version=$1', [ACTIVATION_RELEASE.version])).rows
    assert.equal(history.length, 1)
    assert.equal(history[0].name, ACTIVATION_RELEASE.name)
    assert.deepEqual(history[0].statements, [source])
    for (const previous of ACTIVATION_RELEASE.previous) assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1', [previous.version])).rows[0].statements, [previousSources[previous.version]])
    assert.equal((await owner.query("select count(*)::int n from service_orders where activation_mode<>'manual' or is_internal_test or terms_text is not null or setup_completed_at is not null")).rows[0].n, 0)
    assert.equal((await owner.query('select count(*)::int n from organizations where is_internal_test')).rows[0].n, 0)
    assert.equal((await owner.query('select count(*)::int n from service_order_requests')).rows[0].n, 0)
    assert.equal((await owner.query("select has_table_privilege('authenticated','public.service_orders','TRUNCATE') allowed")).rows[0].allowed, false)
  })
  await test('an already committed wrapper refuses replay and preserves its original exact history', async () => {
    const before = await rowsSnapshot()
    await rejectRelease('activation_release_already_recorded')
    assert.deepEqual(await rowsSnapshot(), before)
    assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1', [ACTIVATION_RELEASE.version])).rows.map(row => row.statements), [[source]])
  })
  return release.metadata
}
