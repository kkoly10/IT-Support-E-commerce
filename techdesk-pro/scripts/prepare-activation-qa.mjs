// Prepare one explicitly authorized synthetic customer through Supabase Auth's
// admin API. This does not create an administrator, send email, accept terms,
// alter a real customer, or mark any payment/setup evidence as verified.
// Credentials remain in memory; the generated QA password is stored only in a
// private local fixture outside the repository for a normal browser sign-in.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'

const project = 'ibmdgjfhuxlxmyejqqdx'
const task = 'kocre-customer-activation-20261203'
const email = 'activation-qa-20261203@kocre.test'
const directory = process.env.KOCRE_ACTIVATION_QA_DIR
if (!directory || !path.isAbsolute(directory)) throw new Error('An absolute private QA directory is required.')
await mkdir(directory, { recursive: true, mode: 0o700 })
await chmod(directory, 0o700)
const fixturePath = path.join(directory, 'private-fixture.json')
let fixture
try { fixture = JSON.parse(await readFile(fixturePath, 'utf8')) }
catch (error) {
  if (error.code !== 'ENOENT') throw error
  fixture = { task, project, email, password: randomBytes(32).toString('base64url'), preparedAt: new Date().toISOString() }
  await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
}
assert.equal(fixture.task, task)
assert.equal(fixture.project, project)
assert.equal(fixture.email, email)

const result = spawnSync(process.env.KOCRE_SUPABASE_CLI || '/opt/homebrew/bin/supabase',
  ['projects', 'api-keys', '--project-ref', project, '--output', 'json'], { encoding: 'utf8', maxBuffer: 1024 * 1024 })
if (result.status !== 0) throw new Error('Could not obtain the authorized project API client. Raw credential output was withheld.')
const rows = JSON.parse(result.stdout)
const keys = Array.isArray(rows) ? rows : rows.api_keys || rows.data || []
const key = keys.find(row => row.name === 'service_role')?.api_key
if (typeof key !== 'string' || key.split('.').length !== 3) throw new Error('The existing authorized server credential is unavailable.')
const service = createClient(`https://${project}.supabase.co`, key, { auth: { persistSession: false, autoRefreshToken: false } })

let user
if (fixture.userId) {
  const response = await service.auth.admin.getUserById(fixture.userId)
  if (response.error) throw new Error('The saved QA identity could not be reconciled.')
  user = response.data.user
} else {
  // Email uniqueness reconciles an interruption between remote creation and
  // writing the returned identity. Never reset another account's credentials.
  for (let page = 1; page <= 20; page += 1) {
    const response = await service.auth.admin.listUsers({ page, perPage: 100 })
    if (response.error) throw new Error('Could not reconcile the exact QA email before creation.')
    user = response.data.users.find(candidate => candidate.email === email)
    if (user || response.data.users.length < 100) break
    if (page === 20) throw new Error('User reconciliation exceeded its bounded search; no user was created.')
  }
  if (!user) {
    const response = await service.auth.admin.createUser({
      email, password: fixture.password, email_confirm: true,
      app_metadata: { kocre_internal_qa: task },
      user_metadata: { full_name: 'Kocre Activation QA' },
    })
    if (response.error) throw new Error(`QA identity creation failed (${response.error.status || 'unknown status'}); no raw credential response is logged.`)
    user = response.data.user
  }
}
assert.equal(user.email, email)
assert.equal(user.app_metadata?.kocre_internal_qa, task, 'Existing identity is not owned by this QA task.')
assert.ok(user.email_confirmed_at)
fixture.userId = user.id
fixture.authPreparedAt = new Date().toISOString()
await writeFile(fixturePath, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600 })
await chmod(fixturePath, 0o600)

const profile = await service.from('profiles').select('id, role, organization_id').eq('id', user.id).maybeSingle()
if (profile.error) throw new Error('QA identity exists but its initial profile could not be inspected.')
assert.ok(!profile.data || profile.data.role === 'client', 'A synthetic customer must never acquire a staff role.')
console.log(JSON.stringify({ task, project, userId: user.id, email, confirmedForInternalQa: true, emailSent: false,
  profile: profile.data, ordinaryPasswordLoginRequired: true, completedAt: new Date().toISOString() }))
