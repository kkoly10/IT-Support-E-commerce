// Native PostgreSQL in a disposable localhost cluster. No hosted database,
// application credentials, real customer, payment, or endpoint is used.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createServer } from 'node:net'

if (!process.env.SUPPORT_PG_RUNTIME) throw new Error('Set SUPPORT_PG_RUNTIME to an isolated embedded-postgres runtime. No remote database URL is accepted.')
const { default: EmbeddedPostgres } = await import(pathToFileURL(join(resolve(process.env.SUPPORT_PG_RUNTIME), 'node_modules/embedded-postgres/dist/index.js')))
const root = fileURLToPath(new URL('..', import.meta.url))
const dataDir = await mkdtemp(join(tmpdir(), 'kocre-activation-sql-'))
const listener = createServer()
await new Promise(done => listener.listen(0, '127.0.0.1', done))
const port = listener.address().port
await new Promise(done => listener.close(done))
const cluster = new EmbeddedPostgres({ databaseDir: join(dataDir, 'data'), user: 'postgres', password: 'local-activation-fixture', port, persistent: false,
  initdbFlags: ['--encoding=UTF8'], postgresFlags: ['-h', '127.0.0.1', '-k', ''],
  onLog(value) { if (process.env.SUPPORT_SQL_VERBOSE) console.log(value.trim()) },
  onError(error) { console.error('Local PostgreSQL:', error?.message || error) },
})
const migrationPath = 'supabase/migrations/20261203053854_acceptance_driven_customer_activation.sql'
const conflictMigrationPath = 'supabase/migrations/20261203062353_activation_business_conflict_errors.sql'
const ids = Object.fromEntries(['ops', 'admin', 'super', 'unlinked', 'unknown'].map(key => [key, randomUUID()]))
const checks = []
let owner, version, migrationSha256, conflictMigrationSha256
const hash = value => createHash('sha256').update(value).digest('hex')

async function as(role, actor, sql, values = []) {
  assert.ok(['postgres', 'anon', 'authenticated', 'service_role'].includes(role))
  const client = cluster.getPgClient('postgres', '127.0.0.1')
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`set local role ${role}`)
    await client.query("set local statement_timeout='10s'; set local application_name='kocre-activation-fixture-call'")
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [actor || ''])
    const result = await client.query(sql, values)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally { await client.end() }
}
async function rpc(name, args, role = 'service_role', actor = null) {
  assert.ok(['service_order_publish', 'service_order_action'].includes(name))
  const entries = Object.entries(args)
  const result = await as(role, actor, `select public.${name}(${entries.map(([key], index) => `${key} => $${index + 1}`).join(',')}) value`, entries.map(([, value]) => value))
  return result.rows[0].value
}
async function test(name, fn) { await fn(); checks.push(name); console.log(`ok ${checks.length} - ${name}`) }
async function denied(promise, code, message) {
  await assert.rejects(promise, error => {
    if (code) assert.equal(error.code, code)
    if (message) assert.equal(error.message, message)
    return true
  })
}
async function profile(id, org, role = 'client', primary = false) {
  await owner.query('insert into auth.users(id,email) values($1,$2)', [id, `${id}@example.test`])
  await owner.query('insert into profiles(id,organization_id,email,full_name,role,is_primary_contact) values($1,$2,$3,$4,$5,$6)', [id, org, `${id}@example.test`, `Fixture ${role}`, role, primary])
}
async function workspace({ service = 'managed', internal = false, status = 'lead' } = {}) {
  const fixture = { org: randomUUID(), client: randomUUID(), member: randomUUID(), service, internal,
    discovery: { desired_goals: 'Fixture request: reliable computers and recoverable work', service_selection: { service, users: 2, status: 'requested' }, retained_context: { systems: ['Fixture system'], note: 'Do not lose discovery context' } } }
  await owner.query('insert into organizations(id,name,slug,plan,client_status,is_internal_test,discovery_profile) values($1::uuid,$2,$1::text,\'pending\',$3,$4,$5)', [fixture.org, 'SQL activation fixture', status, internal, fixture.discovery])
  await profile(fixture.client, fixture.org)
  // An editable primary-contact flag is deliberately held by the non-signer.
  await profile(fixture.member, fixture.org, 'client', true)
  return fixture
}
function offer(fixture, extra = {}) {
  return { activation_mode: 'acceptance', terms_version: 'offer-terms-v1',
    terms_text: 'Fixture terms: the customer accepts the exact written scope and prices. Account activation does not assert payment, an executed agreement, or endpoint readiness.',
    service_key: fixture.service, supported_users: 2, authorized_signer_user_id: fixture.client,
    price_version: 'fixture-v1', monthly_cents: fixture.service === 'one_time' ? null : 12500, setup_cents: 2500,
    one_time_cents: fixture.service === 'one_time' ? 9900 : null,
    scope_summary: 'Fixture support scope for two named users and their agreed computers.', exclusions: 'Excluded fixture work', external_costs: 'Fixture vendor fees separate',
    support_window: 'Fixture staffed hours only', pricing_explanation: 'Fixture price; no real charge', ...extra }
}
function publishArgs(fixture, extra = {}) {
  const request = randomUUID(), published = offer(fixture)
  return { p_actor: ids.admin, p_request: request, p_organization: fixture.org,
    p_expected_discovery: fixture.discovery, p_offer: published,
    p_client_payload: { action: 'offer', requestId: request, organizationId: fixture.org, scopeSummary: published.scope_summary, termsVersion: 'offer-terms-v1' }, ...extra }
}
const publish = (fixture, extra) => rpc('service_order_publish', publishArgs(fixture, extra))
const acceptance = order => ({ acknowledged: true, acceptedName: 'Fixture Customer', termsVersion: order.terms_version, termsHash: order.terms_hash, offerHash: order.offer_hash })
function actionArgs(fixture, order, action = 'accept', payload = action === 'accept' ? acceptance(order) : {}, extra = {}) {
  return { p_actor: ['accept', 'decline'].includes(action) ? fixture.client : ids.admin,
    p_request: randomUUID(), p_organization: fixture.org, p_order: order.id, p_expected_revision: order.revision,
    p_action: action, p_payload: payload, ...extra }
}
const act = (fixture, order, action, payload, extra) => rpc('service_order_action', actionArgs(fixture, order, action, payload, extra))
async function readOrg(id) { return (await owner.query('select to_jsonb(o) value from organizations o where id=$1', [id])).rows[0].value }
async function readOrder(id) { return (await owner.query('select to_jsonb(o) value from service_orders o where id=$1', [id])).rows[0].value }
async function receiptCount(id) { return (await owner.query('select count(*)::int n from service_order_requests where id=$1', [id])).rows[0].n }
async function orderCount(org) { return (await owner.query('select count(*)::int n from service_orders where organization_id=$1', [org])).rows[0].n }
async function rawOffer(fixture, extra = {}) {
  const row = { ...offer(fixture), organization_id: fixture.org, offered_by: ids.admin,
    quote_valid_until: new Date(Date.now() + 86400000).toISOString(), is_internal_test: fixture.internal, ...extra }
  const entries = Object.entries(row)
  const result = await as('service_role', null, `insert into service_orders(${entries.map(([key]) => key).join(',')}) values(${entries.map((_, i) => `$${i + 1}`).join(',')}) returning to_jsonb(service_orders) value`, entries.map(([, value]) => value))
  return result.rows[0].value
}
// Actual independent transactions are held behind a common database lock.
// pg_stat_activity must show both waiting before the gate is released.
async function contended(gateSql, gateValues, first, second) {
  const holder = cluster.getPgClient('postgres', '127.0.0.1')
  await holder.connect()
  let pending
  try {
    await holder.query('begin')
    await holder.query(gateSql, gateValues)
    pending = Promise.allSettled([first(), second()])
    const deadline = Date.now() + 5000
    let waiting = 0
    while (Date.now() < deadline) {
      waiting = (await owner.query("select count(*)::int n from pg_stat_activity where application_name='kocre-activation-fixture-call' and wait_event_type='Lock'")).rows[0].n
      if (waiting >= 2) break
      await new Promise(done => setTimeout(done, 10))
    }
    assert.ok(waiting >= 2, 'Both independent requests must reach a real PostgreSQL lock wait')
    await holder.query('commit')
    return await pending
  } finally {
    await holder.query('rollback').catch(() => {})
    await holder.end()
    if (pending) await pending
  }
}

try {
  console.log('Starting isolated customer activation PostgreSQL qualification...')
  await cluster.initialise()
  await cluster.start()
  owner = cluster.getPgClient('postgres', '127.0.0.1')
  await owner.connect()
  version = (await owner.query('select version() value')).rows[0].value
  console.log(version)
  await owner.query(await readFile(join(root, 'tests/sql/support-baseline.sql'), 'utf8'))
  // Hosted defaults can pregrant every table privilege. A GRANT of the intended
  // subset alone does not remove inherited/default TRUNCATE or write authority.
  await owner.query('alter default privileges for role postgres in schema public grant all on tables to service_role')
  for (const file of ['20261202230516_support_technician_loop.sql', '20261203003751_support_operation_reconciliation.sql', '20261203043755_customer_computer_enrollment.sql']) {
    await owner.query(await readFile(join(root, 'supabase/migrations', file), 'utf8'))
  }
  if (process.argv.includes('--release-only') || process.argv.includes('--conflict-release-only')) {
    const { qualifyCustomerActivationRelease } = await import('./test-customer-activation-release-fixture.mjs')
    let metadata = await qualifyCustomerActivationRelease({ root, owner, as, test, denied, profile, ids })
    if (process.argv.includes('--conflict-release-only')) {
      const { qualifyActivationConflictRelease } = await import('./test-activation-conflict-release-fixture.mjs')
      metadata = await qualifyActivationConflictRelease({ root, owner, as, test, denied, workspace, publish, act })
    }
    console.log(JSON.stringify({ result: 'passed', mode: process.argv.includes('--conflict-release-only') ? 'guarded_conflict_release' : 'guarded_release', checks: checks.length, postgresVersion: version, ...metadata,
      execution: 'isolated_fixture_only', scope: 'Native transaction, history, schema/ACL rollback and protected-row tests; wrapper never sent to a hosted database.' }, null, 2))
  } else {
  await test('activation migration applies on native PostgreSQL with existing support and enrollment schema', async () => {
    const source = await readFile(join(root, migrationPath), 'utf8')
    migrationSha256 = hash(source)
    await owner.query(source)
    const conflictSource = await readFile(join(root, conflictMigrationPath), 'utf8')
    conflictMigrationSha256 = hash(conflictSource)
    await owner.query(conflictSource)
    assert.equal((await owner.query("select relrowsecurity from pg_class where oid='public.service_order_requests'::regclass")).rows[0].relrowsecurity, true)
    const functions = (await owner.query("select proname,prosecdef,proconfig from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname in ('service_order_publish','service_order_action','prevent_direct_commercial_activation') or n.nspname='support_private' and proname in ('offer_snapshot','service_order_guard','service_order_request_guard','activation_actor','activation_check_keys')")).rows
    assert.equal(functions.length, 8)
    assert.ok(functions.every(f => !f.prosecdef && f.proconfig.includes('search_path=""')))
    assert.equal((await owner.query("select has_table_privilege('service_role','auth.users','select') allowed")).rows[0].allowed, false)
  })
  await owner.query("insert into organizations(id,name,slug) values($1::uuid,'Fixture staff organization',$1::text)", [ids.ops])
  await profile(ids.admin, ids.ops, 'admin')
  await profile(ids.super, ids.ops, 'super_admin')
  await profile(ids.unlinked, null, 'admin')

  await test('browser roles cannot write orders, receipts, or invoke privileged activation RPCs', async () => {
    const fixture = await workspace(), args = publishArgs(fixture)
    for (const role of ['anon', 'authenticated']) {
      for (const privilege of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        assert.equal((await owner.query('select has_table_privilege($1,\'public.service_orders\',$2) allowed', [role, privilege])).rows[0].allowed, false)
      }
      await denied(rpc('service_order_publish', args, role, fixture.client), '42501')
      await denied(rpc('service_order_action', actionArgs(fixture, { id: randomUUID(), revision: 0 }, 'decline'), role, fixture.client), '42501')
      await denied(as(role, fixture.client, 'select * from service_order_requests'), '42501')
    }
    assert.equal(await orderCount(fixture.org), 0)
  })
  await test('durable request receipts retain only service SELECT and INSERT despite inherited grants', async () => {
    for (const privilege of ['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
      assert.equal((await owner.query('select has_table_privilege(\'service_role\',\'public.service_order_requests\',$1) allowed', [privilege])).rows[0].allowed, false)
    }
    for (const privilege of ['SELECT', 'INSERT']) {
      assert.equal((await owner.query('select has_table_privilege(\'service_role\',\'public.service_order_requests\',$1) allowed', [privilege])).rows[0].allowed, true)
    }
    const fixture = await workspace(), receipt = await publish(fixture)
    await denied(as('service_role', null, 'truncate service_order_requests'), '42501')
    await denied(owner.query("update service_order_requests set result='{}' where id=$1", [receipt.requestId]), '23514', 'activation_receipt_immutable')
    await denied(owner.query('delete from service_order_requests where id=$1', [receipt.requestId]), '23514', 'activation_receipt_immutable')
  })
  await test('publishing requires current staff and a real same-organization client signer', async () => {
    const fixture = await workspace(), other = await workspace()
    for (const actor of [fixture.client, fixture.member]) await denied(publish(fixture, { p_actor: actor }), '42501', 'activation_forbidden')
    for (const actor of [ids.unknown, ids.unlinked, null]) await denied(publish(fixture, { p_actor: actor }), '42501', 'activation_actor_invalid')
    for (const signer of [ids.unknown, ids.admin, other.client]) await denied(publish(fixture, { p_offer: offer(fixture, { authorized_signer_user_id: signer }) }), '42501', 'activation_signer_invalid')
    assert.equal(await orderCount(fixture.org), 0)
    assert.equal((await publish(fixture, { p_actor: ids.super })).order.authorized_signer_user_id, fixture.client)
  })
  await test('stale discovery and ineligible organization lifecycle cannot publish a current offer', async () => {
    const fixture = await workspace()
    const args = publishArgs(fixture)
    await owner.query("update organizations set discovery_profile=discovery_profile || '{\"changed\":true}'::jsonb where id=$1", [fixture.org])
    await denied(rpc('service_order_publish', args), 'PT409', 'activation_request_changed')
    assert.equal(await orderCount(fixture.org), 0)
    for (const status of ['paused', 'former', 'active']) {
      const blocked = await workspace({ status })
      await denied(publish(blocked), '55000', status === 'active' ? 'activation_already_active' : 'activation_organization_ineligible')
      assert.equal(await orderCount(blocked.org), 0)
    }
    const current = await workspace()
    await publish(current)
    await denied(publish(current), '23505', 'activation_current_order_exists')
  })
  await test('invalid terms, negative prices, and caller-supplied internal-test provenance cannot become offers', async () => {
    const fixture = await workspace()
    for (const changes of [{ terms_text: null }, { terms_text: 'short' }, { terms_version: null }, { is_internal_test: true }, { supported_users: 0 }]) {
      await denied(publish(fixture, { p_offer: offer(fixture, changes) }), '22023', 'activation_invalid_offer')
    }
    await denied(publish(fixture, { p_offer: offer(fixture, { monthly_cents: -1 }) }), '23514')
    await denied(rawOffer(fixture, { terms_text: null }), '23514')
    await denied(rawOffer(fixture, { terms_version: null }), '23514')
    assert.equal(await orderCount(fixture.org), 0)
  })
  await test('published hashes bind the entire written offer and preserve the exact discovery snapshot', async () => {
    const fixture = await workspace(), { order } = await publish(fixture)
    assert.equal(order.terms_hash, hash(order.terms_text))
    const snapshotText = (await owner.query('select offer_snapshot::text value from service_orders where id=$1', [order.id])).rows[0].value
    assert.equal(order.offer_hash, hash(snapshotText))
    assert.deepEqual(order.source_selection.request_context, fixture.discovery)
    assert.deepEqual(order.offer_snapshot.source_selection.request_context, fixture.discovery)
    assert.equal(order.offer_snapshot.authorized_signer_user_id, fixture.client)
    assert.equal(order.offer_snapshot.monthly_cents, 12500)
    assert.equal(order.offer_snapshot.is_internal_test, false)
    for (const assignment of ["monthly_cents=monthly_cents+1", "scope_summary='Changed written fixture scope'", "terms_text=terms_text||' changed'", "terms_hash=repeat('0',64)", "offer_hash=repeat('0',64)", "offer_snapshot='{}'::jsonb", "is_internal_test=true", "activation_mode='manual'"]) {
      await denied(as('service_role', null, `update service_orders set ${assignment},revision=revision+1 where id=$1`, [order.id]), '23514', 'activation_offer_immutable')
    }
    assert.deepEqual(await readOrder(order.id), order)
  })
  await test('concurrent publication retries share one durable receipt and changed browser payload conflicts', async () => {
    const fixture = await workspace(), args = publishArgs(fixture)
    const result = await contended('select pg_advisory_xact_lock(hashtextextended($1,0))', [`service-order-request:${args.p_request}`],
      () => rpc('service_order_publish', args), () => rpc('service_order_publish', args))
    assert.ok(result.every(r => r.status === 'fulfilled'))
    assert.deepEqual(result[0].value, result[1].value)
    assert.equal(await orderCount(fixture.org), 1)
    assert.equal(await receiptCount(args.p_request), 1)
    const replay = await rpc('service_order_publish', { ...args, p_expected_discovery: { newer: true }, p_offer: offer(fixture, { monthly_cents: 99999 }) })
    assert.deepEqual(replay, result[0].value)
    await denied(rpc('service_order_publish', { ...args, p_client_payload: { ...args.p_client_payload, scopeSummary: 'Changed browser request' } }), '23505', 'activation_request_conflict')
    await denied(rpc('service_order_publish', { ...args, p_actor: ids.super }), '23505', 'activation_request_conflict')
  })
  await test('tenant reads and acceptance authority require the exact designated current client', async () => {
    const fixture = await workspace(), other = await workspace(), { order } = await publish(fixture)
    assert.equal((await as('authenticated', fixture.client, 'select id from service_orders where id=$1', [order.id])).rows.length, 1)
    assert.equal((await as('authenticated', other.client, 'select id from service_orders where id=$1', [order.id])).rows.length, 0)
    assert.equal((await as('authenticated', ids.super, 'select id from service_orders where id=$1', [order.id])).rows.length, 1)
    await denied(act(fixture, order, 'accept', acceptance(order), { p_actor: fixture.member }), '42501', 'activation_signer_invalid')
    await denied(act(fixture, order, 'accept', acceptance(order), { p_actor: other.client }), '42501', 'activation_forbidden')
    await denied(act(fixture, order, 'accept', acceptance(order), { p_actor: ids.admin }), '42501', 'activation_forbidden')
    await owner.query('update profiles set organization_id=$1 where id=$2', [other.org, fixture.client])
    await denied(act(fixture, order, 'accept'), '42501', 'activation_forbidden')
    await owner.query('update profiles set organization_id=$1 where id=$2', [fixture.org, fixture.client])
    assert.equal((await readOrder(order.id)).status, 'offered')
  })
  await test('acceptance binds explicit acknowledgement, name, terms, offer hash, and revision', async () => {
    const fixture = await workspace(), { order } = await publish(fixture)
    for (const changes of [{ acknowledged: false }, { acknowledged: 'true' }, { acceptedName: null }, { acceptedName: ' ' }]) {
      await denied(act(fixture, order, 'accept', { ...acceptance(order), ...changes }), '22023', 'activation_acknowledgement_required')
    }
    for (const changes of [{ termsVersion: 'other' }, { termsHash: '0'.repeat(64) }, { offerHash: '0'.repeat(64) }]) {
      await denied(act(fixture, order, 'accept', { ...acceptance(order), ...changes }), 'PT409', 'activation_terms_changed')
    }
    await denied(act(fixture, order, 'accept', { ...acceptance(order), is_internal_test: true }), '22023', 'activation_invalid_request')
    await denied(act(fixture, order, 'accept', acceptance(order), { p_expected_revision: 1 }), 'PT409', 'activation_revision_conflict')
    assert.deepEqual(await readOrder(order.id), order)
    assert.equal((await readOrg(fixture.org)).client_status, 'lead')
  })
  await test('acceptance activates the account atomically without fabricating billing, agreement, or support readiness', async () => {
    const fixture = await workspace(), { order } = await publish(fixture), before = await readOrg(fixture.org)
    const { order: active } = await act(fixture, order, 'accept')
    const org = await readOrg(fixture.org)
    assert.equal(active.status, 'active')
    assert.equal(active.revision, 1)
    assert.equal(active.accepted_by, fixture.client)
    assert.equal(active.activated_by, fixture.client)
    assert.equal(active.accepted_at, active.activated_at)
    assert.equal(active.onboarding_started_at, active.accepted_at)
    assert.equal(org.client_status, 'active')
    assert.equal(org.plan, fixture.service)
    assert.equal(org.team_size, 2)
    assert.equal(org.onboarding_status, 'in_progress')
    assert.equal(org.support_ready, false)
    for (const key of ['agreement_status', 'payment_status', 'support_activated_at', 'discovery_profile']) assert.deepEqual(org[key], before[key])
    for (const key of ['agreement_reference', 'agreement_verified_at', 'payment_reference', 'payment_verified_at', 'setup_completed_at']) assert.equal(active[key], null)
    assert.deepEqual(active.check_evidence, {})
  })
  await test('concurrent identical acceptance returns one receipt and replay after pause cannot reactivate', async () => {
    const fixture = await workspace(), { order } = await publish(fixture), args = actionArgs(fixture, order)
    const results = await contended('select pg_advisory_xact_lock(hashtextextended($1,0))', [`service-order-request:${args.p_request}`],
      () => rpc('service_order_action', args), () => rpc('service_order_action', args))
    assert.ok(results.every(result => result.status === 'fulfilled'))
    assert.deepEqual(results[0].value, results[1].value)
    const first = results[0].value
    await owner.query("update organizations set client_status='paused',support_ready=false where id=$1", [fixture.org])
    const paused = await readOrg(fixture.org)
    assert.deepEqual(await rpc('service_order_action', args), first)
    assert.deepEqual(await readOrg(fixture.org), paused)
    assert.equal(await receiptCount(args.p_request), 1)
    assert.equal((await readOrder(order.id)).revision, 1)
    for (const changes of [{ p_payload: { ...args.p_payload, acceptedName: 'Different Fixture Signer' } }, { p_actor: fixture.member }, { p_expected_revision: 1 }, { p_action: 'decline', p_payload: {} }]) {
      await denied(rpc('service_order_action', { ...args, ...changes }), '23505', 'activation_request_conflict')
    }
  })
  await test('different concurrent acceptance requests serialize to exactly one account transition', async () => {
    const fixture = await workspace(), { order } = await publish(fixture)
    const left = actionArgs(fixture, order), right = actionArgs(fixture, order)
    const results = await contended('select id from organizations where id=$1 for update', [fixture.org],
      () => rpc('service_order_action', left), () => rpc('service_order_action', right))
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    const failure = results.find(r => r.status === 'rejected').reason
    assert.equal(failure.code, 'PT409')
    assert.equal(failure.message, 'activation_revision_conflict')
    assert.equal((await readOrder(order.id)).revision, 1)
    assert.equal((await receiptCount(left.p_request)) + (await receiptCount(right.p_request)), 1)
    assert.equal((await readOrg(fixture.org)).client_status, 'active')
  })
  await test('organization write failure rolls back acceptance, organization state, and durable receipt together', async () => {
    const fixture = await workspace(), { order } = await publish(fixture), before = await readOrg(fixture.org), args = actionArgs(fixture, order)
    await owner.query(`create function public.activation_fixture_org_failure() returns trigger language plpgsql as $$ begin if new.id='${fixture.org}'::uuid and new.client_status='active' then raise exception 'activation_fixture_org_failure'; end if; return new; end $$; create trigger activation_fixture_org_failure before update on organizations for each row execute function public.activation_fixture_org_failure()`)
    try {
      await denied(rpc('service_order_action', args), 'P0001', 'activation_fixture_org_failure')
      assert.deepEqual(await readOrder(order.id), order)
      assert.deepEqual(await readOrg(fixture.org), before)
      assert.equal(await receiptCount(args.p_request), 0)
    } finally { await owner.query('drop trigger activation_fixture_org_failure on organizations; drop function public.activation_fixture_org_failure()') }
    assert.equal((await rpc('service_order_action', args)).order.status, 'active')
    assert.equal(await receiptCount(args.p_request), 1)
  })
  await test('paused and former accounts cannot accept a previously published offer', async () => {
    for (const status of ['paused', 'former']) {
      const fixture = await workspace(), { order } = await publish(fixture)
      await owner.query('update organizations set client_status=$1 where id=$2', [status, fixture.org])
      const before = await readOrg(fixture.org), args = actionArgs(fixture, order)
      await denied(rpc('service_order_action', args), '55000', 'activation_organization_ineligible')
      assert.deepEqual(await readOrg(fixture.org), before)
      assert.deepEqual(await readOrder(order.id), order)
      assert.equal(await receiptCount(args.p_request), 0)
    }
  })
  await test('acceptance evidence is immutable and a raw service write cannot activate with a null signer name', async () => {
    const fixture = await workspace(), { order } = await publish(fixture)
    await denied(as('service_role', null, "update service_orders set status='active',accepted_at=statement_timestamp(),accepted_by=$2,accepted_name=null,activated_at=statement_timestamp(),activated_by=$2,revision=revision+1 where id=$1", [order.id, fixture.client]), '23514', 'activation_invalid_acceptance')
    const { order: active } = await act(fixture, order, 'accept')
    for (const assignment of ["accepted_name='Changed signer name'", 'accepted_at=accepted_at+interval \'1 second\'', 'activated_by=null', 'onboarding_started_by=null']) {
      await denied(as('service_role', null, `update service_orders set ${assignment},revision=revision+1 where id=$1`, [order.id]), '23514', 'activation_acceptance_immutable')
    }
    assert.deepEqual(await readOrder(order.id), active)
  })
  await test('internal-test provenance is server-owned and never grants billing or readiness', async () => {
    const fixture = await workspace({ internal: true }), { order } = await publish(fixture)
    assert.equal(order.is_internal_test, true)
    assert.equal(order.offer_snapshot.is_internal_test, true)
    for (const assignment of ['is_internal_test=false', "client_status='active'", 'support_ready=true', "payment_status='active'"]) {
      await denied(as('authenticated', ids.admin, `update organizations set ${assignment} where id=$1`, [fixture.org]), '42501', 'activation_commercial_write_forbidden')
    }
    const forgedOrg = randomUUID()
    await denied(as('authenticated', ids.admin, "insert into organizations(id,name,slug,is_internal_test) values($1::uuid,'Forged fixture',$1::text,true)", [forgedOrg]), '42501', 'activation_commercial_write_forbidden')
    assert.equal((await owner.query('select count(*)::int n from organizations where id=$1', [forgedOrg])).rows[0].n, 0)
    const { order: active } = await act(fixture, order, 'accept')
    await denied(act(fixture, active, 'record_payment', { attested: true, reference: 'Fixture test-only payment claim' }), '55000', 'activation_internal_test_billing_disabled')
    await denied(as('service_role', null, "update service_orders set payment_reference='Fixture forged payment',payment_verified_at=now(),revision=revision+1 where id=$1", [order.id]), '55000', 'activation_internal_test_billing_disabled')
    await denied(act(fixture, active, 'complete_setup'), '55000', 'activation_setup_incomplete')
    const org = await readOrg(fixture.org)
    assert.equal(org.client_status, 'active')
    assert.equal(org.support_ready, false)
    assert.equal(org.payment_status, 'none')
    assert.equal(org.support_activated_at, null)
  })
  await test('setup completion requires staff, genuine recorded agreement/payment, and every tier check', async () => {
    const fixture = await workspace(), published = await publish(fixture)
    let { order } = await act(fixture, published.order, 'accept')
    await denied(act(fixture, order, 'complete_setup', {}, { p_actor: fixture.client }), '42501', 'activation_forbidden')
    await denied(act(fixture, order, 'complete_setup'), '55000', 'activation_setup_incomplete')
    await denied(act(fixture, order, 'record_agreement', { attested: false, reference: 'Fixture actual agreement reference' }), '22023', 'activation_evidence_required')
    await denied(act(fixture, order, 'record_payment', { attested: true, reference: 'short' }), '22023', 'activation_evidence_required')
    await denied(act(fixture, order, 'verify_check', { checkKey: 'invented_check', evidence: 'Fixture check evidence' }), '22023', 'activation_unknown_check')
    order = (await act(fixture, order, 'record_agreement', { attested: true, reference: 'Fixture executed agreement reference' })).order
    assert.equal((await readOrg(fixture.org)).agreement_status, 'signed')
    assert.equal((await readOrg(fixture.org)).payment_status, 'none')
    await denied(act(fixture, order, 'complete_setup'), '55000', 'activation_setup_incomplete')
    order = (await act(fixture, order, 'record_payment', { attested: true, reference: 'Fixture independently verified payment reference' })).order
    assert.equal((await readOrg(fixture.org)).payment_status, 'active')
    const keys = ['primary_contact', 'support_test', 'access_review', 'endpoint_enrolled', 'patch_baseline']
    for (const key of keys.slice(0, -1)) order = (await act(fixture, order, 'verify_check', { checkKey: key, evidence: `Fixture verified evidence for ${key}` })).order
    await denied(act(fixture, order, 'complete_setup'), '55000', 'activation_setup_incomplete')
    assert.equal((await readOrg(fixture.org)).support_ready, false)
    order = (await act(fixture, order, 'verify_check', { checkKey: keys.at(-1), evidence: 'Fixture verified patch baseline evidence' })).order
    await owner.query("update organizations set client_status='paused' where id=$1", [fixture.org])
    await denied(act(fixture, order, 'complete_setup'), '55000', 'activation_organization_ineligible')
    await owner.query("update organizations set client_status='active',plan='remote' where id=$1", [fixture.org])
    await denied(act(fixture, order, 'complete_setup'), '55000', 'activation_organization_ineligible')
    // Genuine order evidence remains authoritative if organization summaries lag.
    await owner.query("update organizations set plan='managed',agreement_status='none',payment_status='none' where id=$1", [fixture.org])
    const completeArgs = actionArgs(fixture, order, 'complete_setup'), completed = await rpc('service_order_action', completeArgs)
    const org = await readOrg(fixture.org)
    assert.equal(org.support_ready, true)
    assert.equal(org.onboarding_status, 'completed')
    assert.equal(org.agreement_status, 'signed')
    assert.equal(org.payment_status, 'active')
    assert.equal(org.support_activated_at, completed.order.setup_completed_at)
    assert.equal(completed.order.setup_completed_by, ids.admin)
    assert.equal(completed.order.accepted_at, published.order.accepted_at || order.accepted_at)
    assert.deepEqual(await rpc('service_order_action', completeArgs), completed)
  })
  await test('expired offers reject acceptance and decline or withdrawal never activate the account', async () => {
    const expired = await workspace(), expiredOrder = await rawOffer(expired, { quote_valid_until: new Date(Date.now() - 60000).toISOString() })
    await denied(act(expired, expiredOrder, 'accept'), '55000', 'activation_offer_expired')
    for (const action of ['decline', 'withdraw']) {
      const fixture = await workspace(), { order } = await publish(fixture), before = await readOrg(fixture.org)
      const result = await act(fixture, order, action)
      assert.equal(result.order.status, action === 'decline' ? 'declined' : 'withdrawn')
      assert.deepEqual(await readOrg(fixture.org), before)
    }
  })
  await test('legacy manual orders retain their workflow and cannot enter the new acceptance RPC path', async () => {
    const fixture = await workspace()
    const order = (await as('service_role', null, "insert into service_orders(organization_id,service_key,supported_users,authorized_signer_user_id,price_version,monthly_cents,scope_summary,quote_valid_until) values($1,'managed',2,$2,'fixture-legacy',10000,'Fixture legacy commercial scope',now()+interval '1 day') returning to_jsonb(service_orders) value", [fixture.org, fixture.client])).rows[0].value
    assert.equal(order.activation_mode, 'manual')
    assert.equal(order.terms_hash, null)
    assert.equal(order.offer_snapshot, null)
    await denied(act(fixture, order, 'accept', acceptance(order)), '55000', 'activation_legacy_order')
    await as('service_role', null, "update service_orders set status='accepted',revision=revision+1 where id=$1", [order.id])
    assert.equal((await readOrder(order.id)).status, 'accepted')
    assert.equal((await readOrg(fixture.org)).client_status, 'lead')
  })
  console.log(JSON.stringify({ result: 'passed', checks: checks.length, postgresVersion: version, migrationSha256, conflictMigrationSha256,
    execution: 'isolated_fixture_only', confirmationBoundary: 'Verified email and authenticated user/profile identity are enforced and tested by the API; SQL gains no auth.users read privilege.',
    scope: 'Real PostgreSQL locks, constraints, RLS, ACLs, durable replay and transaction rollback; no hosted database or real commercial evidence used.' }, null, 2))
  }
} finally {
  if (owner) await owner.end().catch(() => {})
  await cluster.stop().catch(() => {})
  await rm(dataDir, { recursive: true, force: true })
}
