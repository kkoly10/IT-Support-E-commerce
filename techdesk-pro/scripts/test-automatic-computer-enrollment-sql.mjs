// Native PostgreSQL only, in a disposable local cluster. No hosted credentials,
// payment evidence or actual endpoint are used by this qualification.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createServer } from 'node:net'

if (!process.env.SUPPORT_PG_RUNTIME) throw new Error('Set SUPPORT_PG_RUNTIME to an isolated embedded-postgres runtime. Remote database URLs are not accepted.')
const { default: EmbeddedPostgres } = await import(pathToFileURL(join(resolve(process.env.SUPPORT_PG_RUNTIME), 'node_modules/embedded-postgres/dist/index.js')))
const root = fileURLToPath(new URL('..', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'kocre-auto-enrollment-'))
const listener = createServer()
await new Promise(done => listener.listen(0, '127.0.0.1', done))
const port = listener.address().port
await new Promise(done => listener.close(done))
const cluster = new EmbeddedPostgres({ databaseDir: join(directory, 'data'), user: 'postgres', password: 'local-auto-enrollment-fixture', port,
  persistent: false, initdbFlags: ['--encoding=UTF8'], postgresFlags: ['-h', '127.0.0.1', '-k', ''],
  onLog(value) { if (process.env.SUPPORT_SQL_VERBOSE) console.log(value.trim()) }, onError(error) { console.error(error?.message || error) } })
const migration = '20261203071025_automatic_computer_enrollment.sql'
const ids = Object.fromEntries(['admin', 'client', 'other', 'org', 'foreign'].map(key => [key, randomUUID()]))
const checks = [], integration = 'kocre-qa', hash = value => createHash('sha256').update(value).digest('hex')
let owner, version
async function as(role, sql, values = []) {
  assert.ok(['postgres', 'service_role', 'authenticated', 'anon'].includes(role))
  const client = cluster.getPgClient('postgres', '127.0.0.1')
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`set local role ${role}`)
    await client.query("set local statement_timeout='10s'; set local application_name='kocre-auto-enrollment-qualification'")
    const result = await client.query(sql, values)
    await client.query('commit')
    return result
  } catch (error) { await client.query('rollback').catch(() => {}); throw error }
  finally { await client.end() }
}
async function rpc(name, args, role = 'service_role') {
  assert.match(name, /^(?:computer|support)_[a-z_]+$/)
  const entries = Object.entries(args)
  return (await as(role, `select public.${name}(${entries.map(([key], index) => `${key} => $${index + 1}`).join(',')}) value`, entries.map(([, value]) => value))).rows[0].value
}
async function test(name, run) { await run(); checks.push(name); console.log(`ok ${checks.length} - ${name}`) }
async function denied(promise, code, message) {
  await assert.rejects(promise, error => { if (code) assert.equal(error.code, code); if (message) assert.equal(error.message, message); return true })
}
async function order(org = ids.org) {
  const existing = (await owner.query("select id from service_orders where organization_id=$1 and status='active'", [org])).rows[0]
  if (existing) return existing.id
  const id = randomUUID()
  await owner.query("insert into service_orders(id,organization_id,service_key,supported_users,authorized_signer_user_id,price_version,monthly_cents,scope_summary,quote_valid_until,status) values($1,$2,'managed',1,$3,'fixture',1000,'Isolated automatic enrollment fixture',clock_timestamp()+interval '1 day','active')", [id, org, ids.client])
  return id
}
async function enroll({ org = ids.org, actor = ids.client, platform = 'win32' } = {}) {
  return rpc('computer_register', { p_actor: actor, p_request: randomUUID(), p_organization: org, p_name: 'QA automatic computer', p_platform: platform,
    p_basis: 'service_order', p_service_order: await order(org), p_scope_evidence: '', p_existing_device: null })
}
const prepareArgs = (e, extra = {}) => ({ p_actor: ids.client, p_request: randomUUID(), p_enrollment: e.id, p_integration: integration, p_invitation_hash: hash(e.id), ...extra })
const prepare = (e, extra) => rpc('computer_setup_prepare', prepareArgs(e, extra))
function proof(e, s, extra = {}) {
  return { version: 1, integrationId: integration, organizationId: e.organization_id, enrollmentId: e.id, issueRequestId: s.request_id,
    invitationHash: s.invitation_hash, label: Array.from(e.name).slice(0, 40).join(''), platform: e.platform, phase: 'invited', expiresAt: Date.parse(s.invitation_expires_at),
    createdAt: Date.parse(s.created_at), consumedAt: null, revokedAt: null, device: null,
    grant: { policyId: null, revision: 0, expiresAt: null, revokedAt: null, active: false }, ...extra }
}
function consumed(e, s, device = randomUUID()) {
  return proof(e, s, { phase: 'consumed', consumedAt: Date.now(), device: { id: device, label: e.name, platform: e.platform, hostname: 'qa.example.test', status: 'online', lastSeen: Date.now(), capabilities: [] } })
}
const record = (e, value, actor = ids.client) => rpc('computer_setup_record', { p_actor: actor, p_enrollment: e.id, p_status: value })
const disconnect = (e, actor = ids.client) => rpc('computer_disconnect', { p_actor: actor, p_enrollment: e.id })
const diagnosticArgs = (e, extra = {}) => ({ p_actor: ids.admin, p_request: randomUUID(), p_enrollment: e.id, p_evidence: 'Explicit isolated QA health diagnostics; no service readiness assertion.', ...extra })
async function verified() {
  const e = await enroll(), s = await prepare(e), p = consumed(e, s)
  await record(e, p)
  return { e, s, p }
}
async function read(table, column, id) {
  assert.ok(['computer_enrollments', 'computer_setup_operations', 'computer_diagnostic_authorizations', 'organizations', 'support_device_bindings'].includes(table))
  assert.ok(['id', 'enrollment_id'].includes(column))
  return (await owner.query(`select * from public.${table} where ${column}=$1`, [id])).rows[0]
}
async function contended(e, first, second) {
  const holder = cluster.getPgClient('postgres', '127.0.0.1')
  await holder.connect(); await holder.query('begin')
  await holder.query('select computer_private.lock_device($1)', [e.device_id])
  let pending
  try {
    pending = Promise.allSettled([first(), second()])
    const deadline = Date.now() + 5000
    let waiting = 0
    while (Date.now() < deadline) {
      waiting = (await owner.query("select count(*)::int n from pg_stat_activity where application_name='kocre-auto-enrollment-qualification' and wait_event_type='Lock'")).rows[0].n
      if (waiting >= 2) break
      await new Promise(done => setTimeout(done, 10))
    }
    assert.ok(waiting >= 2, 'Both independent transactions must reach native lock contention')
    await holder.query('commit')
    return await pending
  } finally { await holder.query('rollback').catch(() => {}); await holder.end(); if (pending) await pending }
}

try {
  await cluster.initialise(); await cluster.start()
  owner = cluster.getPgClient('postgres', '127.0.0.1'); await owner.connect()
  version = (await owner.query('select version() value')).rows[0].value
  await owner.query(await readFile(join(root, 'tests/sql/support-baseline.sql'), 'utf8'))
  await owner.query('alter default privileges for role postgres in schema public grant all on tables to service_role')
  for (const prior of ['20261202230516_support_technician_loop.sql', '20261203003751_support_operation_reconciliation.sql', '20261203043755_customer_computer_enrollment.sql',
    '20261203053854_acceptance_driven_customer_activation.sql', '20261203062353_activation_business_conflict_errors.sql']) {
    await owner.query(await readFile(join(root, 'supabase/migrations', prior), 'utf8'))
  }
  await owner.query("insert into organizations(id,name,slug,client_status,is_internal_test) values($1::uuid,'Automatic QA',$1::text,'active',true),($2::uuid,'Other QA',$2::text,'active',false)", [ids.org, ids.foreign])
  for (const [actor, org, role] of [[ids.admin, ids.org, 'admin'], [ids.client, ids.org, 'client'], [ids.other, ids.foreign, 'client']]) {
    await owner.query('insert into auth.users(id,email) values($1,$2)', [actor, `${actor}@example.test`])
    await owner.query('insert into profiles(id,organization_id,email,full_name,role) values($1,$2,$3,\'QA fixture\',$4)', [actor, org, `${actor}@example.test`, role])
  }
  const legacy = await enroll({ platform: 'darwin' }), legacyPc = randomUUID()
  await rpc('computer_verify', { p_actor: ids.admin, p_enrollment: legacy.id, p_pc_device: legacyPc, p_platform: 'darwin', p_hostname: null, p_observed_at: new Date().toISOString() })
  const legacyBefore = await read('computer_enrollments', 'id', legacy.id)
  const source = await readFile(join(root, 'supabase/migrations', migration), 'utf8')
  if (process.argv.includes('--release-only')) {
    const { qualifyAutomaticEnrollmentRelease } = await import('./test-automatic-enrollment-release-fixture.mjs')
    const metadata = await qualifyAutomaticEnrollmentRelease({ root, owner, as, test, ids, legacy })
    console.log(JSON.stringify({ result: 'passed', mode: 'guarded_release', checks: checks.length, postgresVersion: version, ...metadata,
      execution: 'isolated_fixture_only', scope: 'Native transaction, source-history, protected-row and authority verification; no hosted database.' }, null, 2))
  } else {
  await test('additive migration preserves historical staff evidence and existing records', async () => {
    await owner.query(source)
    const after = await read('computer_enrollments', 'id', legacy.id)
    assert.deepEqual(after, { ...legacyBefore, verification_source: 'staff', verification_receipt: null })
    assert.equal((await owner.query("select count(*)::int n from computer_setup_operations")).rows[0].n, 0)
  })
  await test('private tables and privileged RPCs deny browser roles and remove excess inherited grants', async () => {
    for (const role of ['anon', 'authenticated']) {
      for (const table of ['computer_setup_operations', 'computer_diagnostic_authorizations']) {
        await denied(as(role, `select * from ${table}`), '42501')
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) {
          assert.equal((await owner.query('select has_table_privilege($1,$2,$3) value', [role, table, privilege])).rows[0].value, false)
        }
      }
      await denied(rpc('computer_setup_prepare', prepareArgs(legacy), role), '42501')
    }
    for (const table of ['computer_setup_operations', 'computer_diagnostic_authorizations']) {
      for (const privilege of ['DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) assert.equal((await owner.query('select has_table_privilege(\'service_role\',$1,$2) value', [table, privilege])).rows[0].value, false)
    }
  })
  await test('setup intent binds exact actor, organization, request, integration and invitation hash', async () => {
    const e = await enroll(), args = prepareArgs(e), s = await rpc('computer_setup_prepare', args)
    assert.deepEqual(await rpc('computer_setup_prepare', args), s)
    assert.equal(s.organization_id, ids.org); assert.equal(s.desired_state, 'active')
    for (const extra of [{ p_actor: ids.other }, { p_request: randomUUID() }, { p_invitation_hash: hash('different') }, { p_integration: 'different' }]) {
      await assert.rejects(rpc('computer_setup_prepare', { ...args, ...extra }))
    }
    await denied(prepare(legacy), 'PT409', 'computer_setup_already_verified')
  })
  await test('concurrent prepare calls retain one immutable invitation operation', async () => {
    const e = await enroll(), args = prepareArgs(e)
    const results = await contended(e, () => rpc('computer_setup_prepare', args), () => rpc('computer_setup_prepare', args))
    assert.ok(results.every(result => result.status === 'fulfilled'))
    assert.deepEqual(results[0].value, results[1].value)
  })
  await test('forged receipt identities and platform are rejected without verification', async () => {
    const e = await enroll(), s = await prepare(e), p = consumed(e, s)
    for (const extra of [{ organizationId: ids.foreign }, { enrollmentId: randomUUID() }, { integrationId: 'foreign' }, { issueRequestId: randomUUID() },
      { invitationHash: hash('foreign') }, { expiresAt: p.expiresAt + 1 }, { platform: 'darwin' }, { device: { ...p.device, platform: 'darwin' } }]) {
      await denied(record(e, { ...p, ...extra }), '22023', 'computer_setup_proof_invalid')
    }
    assert.equal((await read('computer_enrollments', 'id', e.id)).status, 'requested')
  })
  await test('authenticated consumption records hub provenance without fabricated staff or readiness', async () => {
    const { e, s, p } = await verified(), row = await read('computer_enrollments', 'id', e.id)
    assert.equal(row.status, 'verified'); assert.equal(row.pc_device_id, p.device.id)
    assert.equal(row.verified_by, null); assert.equal(row.verification_source, 'hub_enrollment')
    assert.equal(row.verification_receipt.invitationHash, s.invitation_hash)
    assert.equal((await read('organizations', 'id', ids.org)).support_ready, false)
    await record(e, p)
    assert.deepEqual(await read('computer_enrollments', 'id', e.id), row)
  })
  await test('automatic setup cannot be replaced through staff adoption or another consume identity', async () => {
    const e = await enroll(), s = await prepare(e)
    await denied(rpc('computer_verify', { p_actor: ids.admin, p_enrollment: e.id, p_pc_device: randomUUID(), p_platform: e.platform, p_hostname: null, p_observed_at: new Date().toISOString() }), 'PT409', 'computer_verification_source_conflict')
    await record(e, consumed(e, s))
    await denied(record(e, consumed(e, s)), 'PT409', 'computer_identity_immutable')
  })
  await test('a consumed endpoint cannot be assigned to two organizations or legacy bindings', async () => {
    const e = await enroll(), s = await prepare(e)
    await denied(record(e, consumed(e, s, legacyPc)), '23505', 'computer_pc_already_assigned')
    const { p } = await verified(), second = await enroll(), secondSetup = await prepare(second)
    await denied(record(second, consumed(second, secondSetup, p.device.id)), '23505', 'computer_pc_already_assigned')
  })
  await test('consumption racing disconnect cannot resurrect a locally revoked enrollment', async () => {
    const e = await enroll(), s = await prepare(e), p = consumed(e, s)
    const results = await contended(e, () => record(e, p), () => disconnect(e))
    assert.ok(results.some(result => result.status === 'fulfilled'))
    assert.equal((await read('computer_enrollments', 'id', e.id)).status, 'revoked')
    assert.equal((await read('computer_setup_operations', 'enrollment_id', e.id)).desired_state, 'revoked')
    await record(e, p)
    assert.equal((await read('computer_enrollments', 'id', e.id)).status, 'revoked')
  })
  await test('pre-issue hub revoke tombstones are durable and reject a delayed invite response', async () => {
    const e = await enroll(), s = await prepare(e), stamp = Date.now()
    await disconnect(e)
    const tombstone = proof(e, s, { phase: 'revoked', issueRequestId: null, invitationHash: null, label: null, platform: null, expiresAt: null,
      revokedAt: stamp, grant: { policyId: null, revision: 1, expiresAt: null, revokedAt: stamp, active: false } })
    await record(e, tombstone)
    await record(e, proof(e, s))
    const current = await read('computer_setup_operations', 'enrollment_id', e.id)
    assert.equal(current.phase, 'revoked'); assert.equal(current.provider_revision, 1)
    assert.equal((await read('computer_enrollments', 'id', e.id)).status, 'revoked')
  })
  await test('only current staff can explicitly authorize finite internal diagnostic scope', async () => {
    const { e } = await verified(), args = diagnosticArgs(e)
    await denied(rpc('computer_diagnostics_prepare', { ...args, p_actor: ids.client }), '42501', 'computer_forbidden')
    const a = await rpc('computer_diagnostics_prepare', args)
    assert.equal(a.scope_kind, 'operator'); assert.equal(a.policy_id, 'kocre-health-diagnostics-v1')
    assert.equal(Date.parse(a.expires_at) - Date.parse(a.created_at), 86400000)
    assert.deepEqual(await rpc('computer_diagnostics_prepare', args), a)
    await denied(rpc('computer_diagnostics_prepare', { ...args, p_evidence: 'Changed approval evidence' }), 'PT409', 'computer_setup_request_conflict')
    await denied(rpc('computer_diagnostics_prepare', diagnosticArgs(e)), 'PT409', 'computer_diagnostics_pending')
  })
  await test('grant confirmation binds exact device, policy, revision and expiry before creating authority', async () => {
    const { e, p } = await verified(), a = await rpc('computer_diagnostics_prepare', diagnosticArgs(e))
    const granted = { ...p, grant: { policyId: a.policy_id, revision: a.expected_revision + 1, expiresAt: Date.parse(a.expires_at), revokedAt: null, active: true } }
    const confirm = status => rpc('computer_diagnostics_confirm', { p_actor: ids.admin, p_request: a.id, p_status: status })
    for (const change of [{ policyId: 'arbitrary-control' }, { revision: 99 }, { expiresAt: granted.grant.expiresAt + 1 }, { active: false }]) {
      await denied(confirm({ ...granted, grant: { ...granted.grant, ...change } }), 'PT409', 'computer_grant_proof_invalid')
    }
    const done = await confirm(granted), binding = await read('support_device_bindings', 'id', done.binding_id)
    assert.equal(binding.provider_kind, 'integration'); assert.equal(binding.provider_enrollment_id, e.id)
    assert.equal(binding.provider_integration_id, integration); assert.equal(binding.provider_grant_revision, 1)
    assert.deepEqual(binding.approved_runbooks, ['health_diagnostics']); assert.equal(binding.approved_by, ids.admin)
    assert.equal(binding.scope_kind, 'operator'); assert.equal((await read('organizations', 'id', ids.org)).support_ready, false)
    assert.deepEqual(await confirm(granted), done)
  })
  await test('unready commercial accounts cannot obtain an operator bypass or normal service grant', async () => {
    const e = await enroll({ org: ids.foreign, actor: ids.other }), s = await prepare(e, { p_actor: ids.other }), p = consumed(e, s)
    await record(e, p, ids.other)
    await denied(rpc('computer_diagnostics_prepare', diagnosticArgs(e)), 'PT409', 'computer_support_not_ready')
  })
  await test('a lost successful grant confirmation reconciles its actual stored staff approval once', async () => {
    const { e, p } = await verified(), a = await rpc('computer_diagnostics_prepare', diagnosticArgs(e))
    const granted = { ...p, grant: { policyId: a.policy_id, revision: a.expected_revision + 1, expiresAt: Date.parse(a.expires_at), revokedAt: null, active: true } }
    await record(e, granted)
    const result = await rpc('computer_diagnostics_reconcile', { p_actor: ids.admin, p_enrollment: e.id, p_status: granted })
    assert.equal(result.state, 'confirmed')
    assert.equal(result.authorization.requested_by, ids.admin)
    assert.equal((await read('support_device_bindings', 'id', result.authorization.binding_id)).approved_by, ids.admin)
    assert.equal((await rpc('computer_diagnostics_reconcile', { p_actor: ids.admin, p_enrollment: e.id, p_status: granted })).state, 'none')
    assert.equal((await owner.query('select count(*)::int n from support_device_bindings where device_id=$1 and revoked_at is null', [e.device_id])).rows[0].n, 1)
  })
  await test('integration QA execution rechecks internal-test status at the live SQL authority boundary', async () => {
    const { e, p } = await verified(), a = await rpc('computer_diagnostics_prepare', diagnosticArgs(e))
    const granted = { ...p, grant: { policyId: a.policy_id, revision: 1, expiresAt: Date.parse(a.expires_at), revokedAt: null, active: true } }
    const approved = await rpc('computer_diagnostics_confirm', { p_actor: ids.admin, p_request: a.id, p_status: granted })
    const snapshot = await rpc('support_submit_message', { p_actor_id: ids.client, p_request_id: randomUUID(), p_payload: { message: 'Run the approved QA health diagnostic.', requestedAction: 'request_support', deviceId: e.device_id } })
    const claimed = await rpc('support_claim_job', { p_worker_id: 'automatic-qa-worker', p_lease_seconds: 300, p_conversation_id: snapshot.conversation.id })
    const job = claimed.job
    await rpc('support_checkpoint_job', { p_job_id: job.id, p_worker_id: job.lease_owner, p_fence: job.lease_fence, p_phase: 'device_work', p_checkpoint: { bindingId: approved.binding_id, selectedDeviceId: e.device_id, runbookId: 'health_diagnostics' }, p_lease_seconds: 300 })
    const assertion = { p_job_id: job.id, p_worker_id: job.lease_owner, p_fence: job.lease_fence, p_binding_id: approved.binding_id, p_runbook_id: 'health_diagnostics' }
    assert.equal((await rpc('support_assert_execution', assertion)).binding.id, approved.binding_id)
    await owner.query('update organizations set is_internal_test=false where id=$1', [ids.org])
    await denied(rpc('support_assert_execution', assertion), '42501', 'support_execution_scope_denied')
    await owner.query('update organizations set is_internal_test=true where id=$1', [ids.org])
    await rpc('support_finish_job', { p_job_id: job.id, p_worker_id: job.lease_owner, p_fence: job.lease_fence, p_state: 'human_owned', p_result: {}, p_public_message: null, p_ticket_status: null })
  })
  await test('expired pending approval closes only after proof reconciliation and permits a new grant revision', async () => {
    const { e, p } = await verified(), args = diagnosticArgs(e), a = await rpc('computer_diagnostics_prepare', args)
    // Simulate a pending request first approved more than a day ago. This
    // changes only disposable fixture time; production never rewrites intent.
    await owner.query("update computer_diagnostic_authorizations set created_at=date_trunc('milliseconds',clock_timestamp())-interval '25 hours',expires_at=date_trunc('milliseconds',clock_timestamp())-interval '1 hour' where id=$1", [a.id])
    const expired = await read('computer_diagnostic_authorizations', 'id', a.id)
    const remote = { ...p, grant: { policyId: a.policy_id, revision: 1, expiresAt: Date.parse(expired.expires_at), revokedAt: null, active: false } }
    await record(e, remote)
    const closed = await rpc('computer_diagnostics_reconcile', { p_actor: ids.admin, p_enrollment: e.id, p_status: remote })
    assert.equal(closed.state, 'expired'); assert.equal(closed.authorization.closure_reason, 'expired')
    await denied(rpc('computer_diagnostics_prepare', args), 'PT409', 'computer_diagnostics_closed')
    const next = await rpc('computer_diagnostics_prepare', diagnosticArgs(e))
    assert.equal(next.expected_revision, 1); assert.ok(Date.parse(next.expires_at) > Date.now())
    assert.equal((await owner.query('select count(*)::int n from support_device_bindings where device_id=$1', [e.device_id])).rows[0].n, 0)
  })
  await test('a superseded provider revision closes the stale intent without inventing a binding', async () => {
    const { e, p } = await verified(), a = await rpc('computer_diagnostics_prepare', diagnosticArgs(e))
    const remote = { ...p, grant: { policyId: a.policy_id, revision: 2, expiresAt: Date.parse(a.expires_at) - 1000, revokedAt: null, active: true } }
    await record(e, remote)
    const result = await rpc('computer_diagnostics_reconcile', { p_actor: ids.admin, p_enrollment: e.id, p_status: remote })
    assert.equal(result.state, 'superseded'); assert.equal(result.authorization.binding_id, null)
    assert.equal((await rpc('computer_diagnostics_prepare', diagnosticArgs(e))).expected_revision, 2)
  })
  await test('owner-level device revocation blocks local support before the enrollment tombstone arrives', async () => {
    const { e, p } = await verified()
    await record(e, { ...p, device: { ...p.device, status: 'revoked' } })
    assert.equal((await read('computer_enrollments', 'id', e.id)).status, 'revoked')
    assert.equal((await read('computer_setup_operations', 'enrollment_id', e.id)).desired_state, 'revoked')
    await denied(rpc('computer_diagnostics_prepare', diagnosticArgs(e)), 'PT409', 'computer_setup_not_ready')
  })
  await test('disconnect racing grant confirmation revokes every local binding and pending authorization', async () => {
    const { e, p } = await verified(), a = await rpc('computer_diagnostics_prepare', diagnosticArgs(e))
    const granted = { ...p, grant: { policyId: a.policy_id, revision: a.expected_revision + 1, expiresAt: Date.parse(a.expires_at), revokedAt: null, active: true } }
    await contended(e, () => rpc('computer_diagnostics_confirm', { p_actor: ids.admin, p_request: a.id, p_status: granted }), () => disconnect(e))
    assert.equal((await read('computer_enrollments', 'id', e.id)).status, 'revoked')
    assert.equal((await owner.query('select count(*)::int n from support_device_bindings where device_id=$1 and revoked_at is null', [e.device_id])).rows[0].n, 0)
    assert.equal((await read('computer_setup_operations', 'enrollment_id', e.id)).desired_state, 'revoked')
    const current = await read('computer_diagnostic_authorizations', 'id', a.id)
    assert.ok(current.cancelled_at || current.confirmed_at)
  })
  await test('paused accounts refuse fresh completion and grant approval but can always disconnect', async () => {
    const e = await enroll(), s = await prepare(e), p = consumed(e, s)
    await owner.query("update organizations set client_status='paused' where id=$1", [ids.org])
    await denied(record(e, p), '42501', 'computer_organization_unavailable')
    await disconnect(e)
    await owner.query("update organizations set client_status='active' where id=$1", [ids.org])
    assert.equal((await read('computer_enrollments', 'id', e.id)).status, 'revoked')
  })
  console.log(JSON.stringify({ result: 'passed', checks: checks.length, postgresVersion: version, migration,
    migrationSha256: hash(source), scope: 'isolated native PostgreSQL; no hosted data or endpoint calls' }, null, 2))
  }
} finally {
  if (owner) await owner.end().catch(() => {})
  await cluster.stop().catch(() => {})
  await rm(directory, { recursive: true, force: true })
}
