// Run only inside the native disposable cluster after the original activation
// release fixture has installed and recorded the exact prerequisite history.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ACTIVATION_CONFLICT_RELEASE, buildActivationConflictRelease } from './prepare-activation-conflict-release.mjs'

export async function qualifyActivationConflictRelease({ root, owner, as, test, denied, workspace, publish, act }) {
  const spec = ACTIVATION_CONFLICT_RELEASE
  const source = await readFile(join(root, 'supabase/migrations', spec.file), 'utf8'), previousSources = {}
  for (const previous of spec.previous) previousSources[previous.version] = await readFile(join(root, 'supabase/migrations', previous.file), 'utf8')
  const release = buildActivationConflictRelease(source, previousSources)
  // Preserve genuine new-mode offered/accepted fixture rows and their receipts,
  // in addition to the legacy rows and support history seeded by the prior gate.
  const offeredFixture = await workspace({ internal: true })
  await publish(offeredFixture)
  const activeFixture = await workspace({ internal: true }), offered = await publish(activeFixture)
  await act(activeFixture, offered.order, 'accept')
  const job = (await owner.query('select id from technician_jobs order by created_at limit 1')).rows[0]
  const operation = (await owner.query('select id from technician_operations order by created_at limit 1')).rows[0]
  assert.ok(job && operation)
  const protectedTables = ['organizations', 'service_orders', 'service_order_requests', 'profiles', 'devices', 'support_device_bindings', 'computer_enrollments', 'technician_jobs', 'technician_operations', 'tickets', 'ticket_messages', 'support_conversations', 'support_requests']
  assert.deepEqual(new Set(release.metadata.protectedTables), new Set(protectedTables))
  const rowsSnapshot = async () => {
    const result = {}
    for (const table of protectedTables) result[table] = (await owner.query(`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb) value from public.${table} t`)).rows[0].value
    return result
  }
  const functionSnapshot = async () => (await owner.query("select p.oid::text oid,p.oid::regprocedure::text signature,p.prosrc source,pg_get_functiondef(p.oid) definition,to_jsonb(p)-'prosrc' metadata from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','support_private','computer_private') and p.prokind='f' order by p.oid")).rows
  const originalFunctions = await functionSnapshot()
  const targetOids = new Map()
  for (const target of spec.functions) targetOids.set((await owner.query('select to_regprocedure($1)::oid::text oid', [target.signature])).rows[0].oid, target)
  const assertUnapplied = async () => {
    assert.deepEqual(await functionSnapshot(), originalFunctions)
    assert.equal((await owner.query('select count(*)::int n from supabase_migrations.schema_migrations where version=$1', [spec.version])).rows[0].n, 0)
  }
  const rejectRelease = async message => {
    try { await denied(owner.query(release.sql), 'P0001', message) }
    finally { await owner.query('rollback') }
  }
  const historyHook = async body => owner.query(`create function supabase_migrations.conflict_fixture_release_hook() returns trigger language plpgsql as $$ begin if new.version='${spec.version}' then ${body} end if; return new; end $$; create trigger conflict_fixture_release_hook before insert on supabase_migrations.schema_migrations for each row execute function supabase_migrations.conflict_fixture_release_hook()`)
  const removeHook = async () => owner.query('drop trigger conflict_fixture_release_hook on supabase_migrations.schema_migrations; drop function supabase_migrations.conflict_fixture_release_hook()')

  await test('conflict release pins the additive source and every prerequisite exactly', async () => {
    assert.deepEqual(buildActivationConflictRelease(source, previousSources), release)
    assert.throws(() => buildActivationConflictRelease(source + '\n', previousSources), /ACTIVATION_CONFLICT_RELEASE_SOURCE_MISMATCH/)
    assert.throws(() => buildActivationConflictRelease(source, {}), /ACTIVATION_CONFLICT_RELEASE_PRIOR_SOURCE_MISMATCH/)
    assert.equal(spec.functions.length, 9)
    assert.equal(spec.functions.reduce((total, entry) => total + entry.raises, 0), 14)
  })
  await test('conflict release refuses missing, changed, or multistatement prior history with no function or row changes', async () => {
    const before = await rowsSnapshot()
    for (const previous of spec.previous) {
      await owner.query('delete from supabase_migrations.schema_migrations where version=$1', [previous.version])
      await rejectRelease(`activation_conflict_release_prior_history_mismatch_${previous.version}`)
      await assertUnapplied()
      await owner.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array['corrupt'],'fixture')", [previous.version])
      await rejectRelease(`activation_conflict_release_prior_history_mismatch_${previous.version}`)
      await owner.query("update supabase_migrations.schema_migrations set statements=array[$1,'extra']::text[] where version=$2", [previousSources[previous.version], previous.version])
      await rejectRelease(`activation_conflict_release_prior_history_mismatch_${previous.version}`)
      await assertUnapplied()
      await owner.query('update supabase_migrations.schema_migrations set statements=array[$1]::text[],name=$2 where version=$3', [previousSources[previous.version], previous.file.slice(15, -4), previous.version])
    }
    assert.deepEqual(await rowsSnapshot(), before)
  })
  await test('unrecorded partial patches, unexpected source drift, or an existing version cannot be released', async () => {
    const target = originalFunctions.find(row => targetOids.get(row.oid)?.signature === 'public.support_action(uuid,uuid,jsonb)')
    assert.ok(target)
    await owner.query(target.definition.replaceAll("errcode='40001'", "errcode='PT409'"))
    await rejectRelease('activation_conflict_release_function_state_mismatch: public.support_action(uuid,uuid,jsonb)')
    await owner.query(target.definition)
    assert.ok(target.definition.includes('AS $function$'))
    await owner.query(target.definition.replace('AS $function$', 'AS $function$\n-- Fixture prior-source drift\n'))
    const drifted = await functionSnapshot()
    await rejectRelease('business_conflict_source_mismatch: public.support_action(uuid,uuid,jsonb)')
    assert.deepEqual(await functionSnapshot(), drifted, 'A later source mismatch must roll back earlier function replacements')
    await owner.query(target.definition)
    await owner.query("insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array['existing'],'fixture')", [spec.version])
    await rejectRelease('activation_conflict_release_already_recorded')
    await owner.query('delete from supabase_migrations.schema_migrations where version=$1', [spec.version])
    await assertUnapplied()
  })
  await test('conflict release refuses active work and unresolved mutations without cancelling or rewriting anything', async () => {
    for (const state of ['queued', 'running', 'waiting_customer', 'waiting_device']) {
      await owner.query("update technician_jobs set state=$1,lease_owner=case when $1='running' then 'fixture-worker' else null end,lease_expires_at=case when $1='running' then now()+interval '1 hour' else null end where id=$2", [state, job.id])
      const before = await rowsSnapshot()
      await rejectRelease('activation_conflict_release_active_jobs')
      await assertUnapplied()
      assert.deepEqual(await rowsSnapshot(), before)
    }
    await owner.query("update technician_jobs set state='human_owned',lease_owner=null,lease_expires_at=null where id=$1", [job.id])
    for (const state of ['prepared', 'dispatched', 'pending', 'unknown']) {
      await owner.query('update technician_operations set state=$1 where id=$2', [state, operation.id])
      const before = await rowsSnapshot()
      await rejectRelease('activation_conflict_release_unresolved_mutations')
      await assertUnapplied()
      assert.deepEqual(await rowsSnapshot(), before)
    }
    await owner.query("update technician_operations set state='completed' where id=$1", [operation.id])
  })
  await test('history, postflight, ACL, extra-function, and row failures roll back every correction atomically', async () => {
    const before = await rowsSnapshot()
    const cases = [
      ["raise exception 'conflict_fixture_history_failure';", 'conflict_fixture_history_failure'],
      ["new.statements:=array['corrupted source'];", 'activation_conflict_release_history_verification_failed'],
      ["execute 'grant execute on function public.service_order_action(uuid,uuid,uuid,uuid,integer,text,jsonb) to authenticated';", 'activation_conflict_release_function_preservation_failed'],
      ["execute 'create function public.activation_conflict_fixture_extra() returns boolean language sql as ''select true''';", 'activation_conflict_release_function_preservation_failed'],
      [`update public.organizations set notes='Fixture unexpected correction mutation' where id='${offeredFixture.org}'::uuid;`, 'activation_conflict_release_protected_rows_changed: organizations'],
    ]
    for (const [body, error] of cases) {
      await historyHook(body)
      try {
        await rejectRelease(error)
        await assertUnapplied()
        assert.deepEqual(await rowsSnapshot(), before)
      } finally { await removeHook() }
    }
  })
  await test('correction commits exact source history and only fourteen PT409 raises while all rows and authority survive', async () => {
    const beforeRows = await rowsSnapshot()
    await owner.query(release.sql)
    assert.deepEqual(await rowsSnapshot(), beforeRows)
    const afterFunctions = await functionSnapshot()
    assert.equal(afterFunctions.length, originalFunctions.length)
    let changedFunctions = 0, changedRaises = 0
    for (let index = 0; index < originalFunctions.length; index++) {
      const before = originalFunctions[index], after = afterFunctions[index], target = targetOids.get(before.oid)
      assert.equal(after.oid, before.oid)
      assert.equal(after.signature, before.signature)
      assert.deepEqual(after.metadata, before.metadata)
      assert.equal(after.definition, target ? before.definition.replaceAll("errcode='40001'", "errcode='PT409'") : before.definition)
      assert.equal(after.source, target ? before.source.replaceAll("errcode='40001'", "errcode='PT409'") : before.source)
      assert.doesNotMatch(after.source, /errcode\s*=\s*'40001'/i)
      if (target) { changedFunctions++; changedRaises += before.source.split("errcode='40001'").length - 1 }
    }
    assert.equal(changedFunctions, 9)
    assert.equal(changedRaises, 14)
    const history = (await owner.query('select * from supabase_migrations.schema_migrations where version=$1', [spec.version])).rows
    assert.equal(history.length, 1)
    assert.equal(history[0].name, spec.name)
    assert.deepEqual(history[0].statements, [source])
    for (const previous of spec.previous) assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1', [previous.version])).rows[0].statements, [previousSources[previous.version]])
    await denied(as('service_role', null, "select public.support_checkpoint_job($1,'fixture-no-lease',0,'intake','{}',120)", [randomUUID()]), 'PT409', 'support_stale_lease')
    assert.deepEqual(await rowsSnapshot(), beforeRows)
  })
  await test('a committed correction cannot be reapplied or replace its recorded history', async () => {
    const rows = await rowsSnapshot(), functions = await functionSnapshot()
    await rejectRelease('activation_conflict_release_already_recorded')
    assert.deepEqual(await rowsSnapshot(), rows)
    assert.deepEqual(await functionSnapshot(), functions)
    assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1', [spec.version])).rows.map(row => row.statements), [[source]])
  })
  return release.metadata
}
