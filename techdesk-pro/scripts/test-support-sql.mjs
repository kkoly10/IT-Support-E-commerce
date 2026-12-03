// Runs against an isolated native PostgreSQL cluster, never an application URL.
// Install the pinned runtime outside the repo and set SUPPORT_PG_RUNTIME; see docs.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createServer } from 'node:net'

if (!process.env.SUPPORT_PG_RUNTIME) throw new Error('Set SUPPORT_PG_RUNTIME to the isolated pinned embedded-postgres runtime directory. No remote DB URL is accepted.')
const { default: EmbeddedPostgres } = await import(pathToFileURL(join(resolve(process.env.SUPPORT_PG_RUNTIME), 'node_modules/embedded-postgres/dist/index.js')))
const root = fileURLToPath(new URL('..', import.meta.url))
const dataDir = await mkdtemp(join(tmpdir(), 'kocre-support-sql-'))
const listener = createServer()
await new Promise((done) => listener.listen(0, '127.0.0.1', done))
const port = listener.address().port
await new Promise((done) => listener.close(done))
const cluster = new EmbeddedPostgres({ databaseDir: join(dataDir, 'data'), user: 'postgres', password: 'local-sql-fixture', port, persistent: false,
  initdbFlags: ['--encoding=UTF8'],
  postgresFlags: ['-h','127.0.0.1','-k',''],
  onLog(message) { if (process.env.SUPPORT_SQL_VERBOSE) console.log(message.trim()) },
  onError(error) { console.error('Local PostgreSQL:', error?.message || error) },
})
const ids = Object.fromEntries(['orgA','orgB','alice','bob','admin','fresh','deviceA','deviceB','legacy','legacyPublic','legacyInternal'].map((key) => [key, randomUUID()]))
let count = 0
let owner

async function as(role, actor, sql, values = []) {
  assert.ok(['postgres','anon','authenticated','service_role'].includes(role))
  const client = cluster.getPgClient('postgres','127.0.0.1')
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`set local role ${role}`)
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
  assert.match(name, /^support_[a-z_]+$/)
  const entries = Object.entries(args)
  const result = await as(role, actor, `select public.${name}(${entries.map(([k], i) => `${k} => $${i + 1}`).join(',')}) value`, entries.map(([,v]) => v))
  return result.rows[0].value
}
const message = (payload = {}, requestId = randomUUID(), actor = ids.alice) => rpc('support_submit_message', { p_actor_id: actor, p_request_id: requestId, p_payload: { message: 'My test application needs help.', ...payload } })
const claim = (conversationId, worker = 'sql-worker') => rpc('support_claim_job', { p_worker_id: worker, p_conversation_id: conversationId, p_lease_seconds: 120 })
const fence = (job) => ({ p_job_id: job.id, p_worker_id: job.lease_owner, p_fence: job.lease_fence })
const finish = (job, extras = {}) => rpc('support_finish_job', { ...fence(job), p_state: 'succeeded', p_result: {}, ...extras })
const action = (snapshot, kind, extra = {}, actor = ids.alice, requestId = randomUUID()) => rpc('support_action', { p_actor_id: actor, p_request_id: requestId, p_payload: { conversationId: snapshot.conversation.id, expectedRevision: snapshot.conversation.revision, action: kind, ...extra } })
async function test(name, fn) { await fn(); count++; console.log(`ok ${count} - ${name}`) }
async function denied(promise, code) { await assert.rejects(promise, (error) => { if (code) assert.equal(error.code, code); return true }) }

try {
  console.log('Starting isolated native PostgreSQL qualification...')
  await cluster.initialise()
  await cluster.start()
  owner = cluster.getPgClient('postgres','127.0.0.1')
  await owner.connect()
  const version = await owner.query('select version() value')
  console.log(version.rows[0].value)
  await owner.query(await readFile(join(root, 'tests/sql/support-baseline.sql'), 'utf8'))
  await owner.query('insert into auth.users(id,email) values($1,$2),($3,$4),($5,$6),($7,$8)', [ids.alice,'alice@example.test',ids.bob,'bob@example.test',ids.admin,'staff@example.test',ids.fresh,'new@example.test'])
  await owner.query("insert into organizations(id,name,slug) values($1,'Fixture A','fixture-a'),($2,'Fixture B','fixture-b')", [ids.orgA,ids.orgB])
  await owner.query("insert into profiles(id,organization_id,email,full_name,role) values($1,$2,'alice@example.test','Alice','client'),($3,$4,'bob@example.test','Bob','client'),($5,$2,'staff@example.test','Staff','admin')",[ids.alice,ids.orgA,ids.bob,ids.orgB,ids.admin])
  await owner.query("insert into devices(id,organization_id,name) values($1,$2,'Fixture A device'),($3,$4,'Fixture B device')",[ids.deviceA,ids.orgA,ids.deviceB,ids.orgB])
  await owner.query("insert into tickets(id,organization_id,created_by,title,description,category) values($1,$2,$3,'Legacy fixture','Legacy issue description','helpdesk')",[ids.legacy,ids.orgA,ids.alice])
  await owner.query("insert into ticket_messages(id,ticket_id,sender_id,sender_type,body,is_internal_note) values($1,$2,$3,'client','Original public history',false),($4,$2,$5,'agent','Private internal evidence',true)",[ids.legacyPublic,ids.legacy,ids.alice,ids.legacyInternal,ids.admin])
  await test('observed baseline and new migration apply as one real PostgreSQL transaction', async () => {
    await owner.query(await readFile(join(root,'supabase/migrations/20261202230516_support_technician_loop.sql'),'utf8'))
    assert.equal((await owner.query("select count(*)::int n from pg_tables where schemaname='public' and tablename in ('support_conversations','support_requests','technician_jobs','technician_operations','support_device_bindings')")).rows[0].n,5)
  })
  await test('browser roles cannot invoke privileged RPCs or mutate server-owned tables', async () => {
    await denied(rpc('support_claim_job',{p_worker_id:'attacker'},'authenticated',ids.alice),'42501')
    await denied(as('authenticated',ids.alice,"insert into support_conversations(organization_id,created_by,title) values($1,$2,'forged')",[ids.orgA,ids.alice]),'42501')
    await denied(as('anon',null,'select * from technician_operations'),'42501')
  })
  await test('fresh profile self-insert cannot select another tenant', async () => {
    await denied(as('authenticated',ids.fresh,"insert into profiles(id,organization_id,email,full_name,role) values($1,$2,'new@example.test','Fresh','client')",[ids.fresh,ids.orgB]),'42501')
    assert.equal((await owner.query('select count(*)::int n from profiles where id=$1',[ids.fresh])).rows[0].n,0)
  })
  let first
  await test('concurrent identical intake commits one conversation, one user message and one job', async () => {
    const requestId = randomUUID()
    const values = await Promise.all([message({},requestId),message({},requestId)])
    assert.deepEqual(values[0],values[1]); first=values[0]
    assert.equal((await owner.query('select count(*)::int n from ticket_messages where client_request_id=$1',[requestId])).rows[0].n,1)
    assert.equal((await owner.query('select count(*)::int n from technician_jobs where conversation_id=$1',[first.conversation.id])).rows[0].n,1)
    await denied(message({message:'Changed payload'},requestId),'23505')
  })
  await test('organization-shared conversations are readable only within the tenant', async () => {
    assert.equal((await as('authenticated',ids.alice,'select id from support_conversations where id=$1',[first.conversation.id])).rowCount,1)
    assert.equal((await as('authenticated',ids.bob,'select id from support_conversations where id=$1',[first.conversation.id])).rowCount,0)
    await denied(message({conversationId:first.conversation.id},randomUUID(),ids.bob),'42501')
    await denied(message({deviceId:ids.deviceB}),'23503')
  })
  await test('promotion preserves message identities and creates exactly one issue per conversation', async () => {
    const before=(await owner.query('select id from ticket_messages where conversation_id=$1 order by id',[first.conversation.id])).rows.map(r=>r.id)
    const promoted=await action(first,'request_support')
    const existing=(await owner.query('select id,ticket_id from ticket_messages where id=any($1::uuid[])',[before])).rows
    assert.equal(existing.length,before.length)
    assert.ok(existing.every(r=>r.ticket_id===promoted.ticket.id))
    const next=await message({conversationId:first.conversation.id,requestedAction:'request_support'})
    assert.equal(next.ticket.id,promoted.ticket.id)
    assert.equal((await owner.query('select count(*)::int n from tickets where support_conversation_id=$1',[first.conversation.id])).rows[0].n,1)
  })
  await test('legacy conversation linking preserves private-note RLS and message IDs', async () => {
    const legacy=await rpc('support_ensure_conversation',{p_actor_id:ids.alice,p_ticket_id:ids.legacy})
    const repeated=await rpc('support_ensure_conversation',{p_actor_id:ids.alice,p_ticket_id:ids.legacy})
    assert.equal(legacy.conversation.id,repeated.conversation.id)
    const visible=await as('authenticated',ids.alice,'select id from ticket_messages where conversation_id=$1',[legacy.conversation.id])
    assert.deepEqual(visible.rows.map(r=>r.id),[ids.legacyPublic])
    assert.equal((await as('authenticated',ids.bob,'select id from ticket_messages where ticket_id=$1',[ids.legacy])).rowCount,0)
  })
  await test('legacy client form and reply still work, enqueue, and cannot forge authors', async () => {
    const inserted=await as('authenticated',ids.alice,"insert into tickets(organization_id,created_by,title,description,category) values($1,$2,'Legacy new form','Details','helpdesk') returning id",[ids.orgA,ids.alice])
    const tid=inserted.rows[0].id
    assert.equal((await owner.query('select count(*)::int n from technician_jobs where ticket_id=$1',[tid])).rows[0].n,1)
    await as('authenticated',ids.alice,"insert into ticket_messages(ticket_id,sender_id,sender_type,body) values($1,$2,'client','Followup')",[tid,ids.alice])
    assert.equal((await owner.query('select count(*)::int n from technician_jobs where ticket_id=$1',[tid])).rows[0].n,2)
    await denied(as('authenticated',ids.alice,"insert into ticket_messages(ticket_id,sender_id,sender_type,body) values($1,$2,'client','Spoof')",[tid,ids.bob]),'42501')
    await denied(as('authenticated',ids.alice,"insert into tickets(organization_id,created_by,title,description,category) values($1,$2,'Spoof','Details','helpdesk')",[ids.orgA,ids.bob]),'42501')
    assert.equal((await as('authenticated',ids.alice,"update tickets set ai_confidence=1,status='resolved' where id=$1 returning id",[tid])).rowCount,0)
  })
  await test('two workers cannot claim the same conversation; expired owner is fenced', async () => {
    const race=await Promise.all([claim(first.conversation.id,'worker-a'),claim(first.conversation.id,'worker-b')])
    assert.equal(race.filter(r=>r.job).length,1)
    const old=race.find(r=>r.job).job
    await owner.query("update technician_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",[old.id])
    const fresh=(await claim(first.conversation.id,'worker-new')).job
    assert.equal(fresh.id,old.id); assert.ok(Number(fresh.lease_fence)>Number(old.lease_fence))
    await denied(finish(old,{p_public_message:'Stale publication'}),'40001')
    await denied(rpc('support_checkpoint_job',{...fence(old),p_phase:'stale',p_checkpoint:{}}),'40001')
    await finish(fresh,{p_result:{publicSender:'system'},p_public_message:'Current worker receipt.'})
  })
  await test('enqueue failure rolls back the complete intake, including request acknowledgment', async () => {
    const requestId=randomUUID()
    const before=(await owner.query('select count(*)::int n from support_conversations')).rows[0].n
    await owner.query("create function public.sql_fixture_reject_job() returns trigger language plpgsql as $$ begin raise exception 'forced enqueue failure'; end $$; create trigger sql_fixture_reject_job before insert on technician_jobs for each row execute function public.sql_fixture_reject_job()")
    await denied(message({},requestId),'P0001')
    await owner.query('drop trigger sql_fixture_reject_job on technician_jobs; drop function public.sql_fixture_reject_job()')
    assert.equal((await owner.query('select count(*)::int n from support_conversations')).rows[0].n,before)
    assert.equal((await owner.query('select count(*)::int n from support_requests where request_id=$1',[requestId])).rows[0].n,0)
    await message({},requestId)
  })
  await test('ticket form retries are durable and unchanged request keys conflict', async () => {
    const requestId=randomUUID(), payload={title:'Form fixture',description:'Fixture support case',category:'helpdesk',priority:'medium'}
    const args={p_actor_id:ids.alice,p_request_id:requestId,p_payload:payload}
    const [a,b]=await Promise.all([rpc('support_create_ticket',args),rpc('support_create_ticket',args)])
    assert.equal(a.ticket.id,b.ticket.id)
    await denied(rpc('support_create_ticket',{...args,p_payload:{...payload,description:'Different issue'}}),'23505')
  })
  await test('message parent and organization consistency survives service programming errors', async () => {
    const x=await message({requestedAction:'request_support'})
    await denied(as('service_role',null,"insert into ticket_messages(conversation_id,ticket_id,sender_type,body) values($1,$2,'system','Wrong link')",[x.conversation.id,ids.legacy]),'23514')
    await denied(as('service_role',null,'update support_conversations set ticket_id=$1 where id=$2',[ids.legacy,x.conversation.id]))
    await denied(as('service_role',null,'update tickets set support_conversation_id=$1 where id=$2',[x.conversation.id,ids.legacy]),'23514')
  })
  let supervised
  await test('human takeover invalidates a running lease; internal notes preserve ownership', async () => {
    supervised=await message({requestedAction:'request_support'})
    const running=(await claim(supervised.conversation.id)).job
    const internal=await message({conversationId:supervised.conversation.id,message:'Private technician observation',internalNote:true},randomUUID(),ids.admin)
    assert.equal(internal.conversation.control_mode,'ai')
    const publicReply=await message({conversationId:supervised.conversation.id,message:'A support specialist is investigating.'},randomUUID(),ids.admin)
    assert.equal(publicReply.conversation.control_mode,'human')
    const t=(await owner.query('select assigned_to,status from tickets where id=$1',[publicReply.ticket.id])).rows[0]
    assert.equal(t.assigned_to,ids.admin); assert.equal(t.status,'in_progress')
    await denied(finish(running,{p_public_message:'Late AI reply'}),'40001')
    const visible=await as('authenticated',ids.alice,'select body from ticket_messages where conversation_id=$1',[supervised.conversation.id])
    assert.ok(!visible.rows.some(r=>r.body==='Private technician observation'))
    await denied(action(publicReply,'return_to_ai'),'42501')
    supervised=await action(publicReply,'return_to_ai',{},ids.admin)
    assert.equal(supervised.conversation.control_mode,'ai')
  })
  await test('legacy staff status change also takes ownership and fences the worker', async () => {
    const running=(await claim(supervised.conversation.id)).job
    await as('authenticated',ids.admin,"update tickets set status='waiting_vendor' where id=$1",[supervised.ticket.id])
    const current=(await owner.query('select control_mode from support_conversations where id=$1',[supervised.conversation.id])).rows[0]
    assert.equal(current.control_mode,'human')
    await denied(finish(running),'40001')
  })
  await test('unverified resolution and system SLA inflation are rejected', async () => {
    const snapshot=await message({requestedAction:'request_support'})
    const job=(await claim(snapshot.conversation.id)).job
    await denied(finish(job,{p_ticket_status:'resolved'}),'22023')
    await denied(finish(job,{p_ticket_status:'resolved',p_result:{verified:true}}),'22023')
    await finish(job,{p_result:{publicSender:'system'},p_public_message:'Processing is delayed.'})
    assert.equal((await owner.query('select first_response_at from tickets where id=$1',[snapshot.ticket.id])).rows[0].first_response_at,null)
  })
  await test('explicit customer confirmation resolves; still-broken reopens with authoritative action context', async () => {
    let snapshot=await message({message:'It works now',requestedAction:'request_support'})
    await denied(action(snapshot,'confirm_working',{},ids.admin),'42501')
    snapshot=await action(snapshot,'confirm_working')
    assert.equal(snapshot.ticket.status,'resolved')
    snapshot=await action(snapshot,'still_broken')
    assert.equal(snapshot.ticket.status,'open')
    const job=(await claim(snapshot.conversation.id)).job
    assert.equal(job.checkpoint.triggerAction,'still_broken')
    await finish(job)
  })
  // Isolate the execution cases from the intake rate-window qualification below.
  await owner.query("update support_requests set created_at=clock_timestamp()-interval '2 minutes'")
  const restoreContent='expected fixture configuration\n'
  const restoreConfig={path:'/fixture/managed.conf',expectedContent:restoreContent,expectedSha256:createHash('sha256').update(restoreContent).digest('hex'),expectedBytes:Buffer.byteLength(restoreContent)}
  let binding
  await test('operator execution authority is private, verified, immutable and separate from editable flags', async () => {
    await as('authenticated',ids.alice,'update devices set unattended_access_approved=true,is_attended_only=false where id=$1',[ids.deviceA])
    assert.equal((await owner.query('select count(*)::int n from support_device_bindings')).rows[0].n,0)
    const result=await owner.query("insert into support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,runbook_config,scope_kind,scope_evidence,approved_by,expires_at) values($1,$2,'sql-fixture-pc',array['health_diagnostics','managed_file_restore'],$3,'operator','Explicit local qualification fixture scope',$4,clock_timestamp()+interval '1 hour') returning *",[ids.orgA,ids.deviceA,{managed_file_restore:restoreConfig},ids.admin])
    binding=result.rows[0]
    await denied(as('authenticated',ids.alice,'select * from support_device_bindings'),'42501')
    await denied(as('service_role',null,"update support_device_bindings set pc_device_id='different' where id=$1",[binding.id]),'23514')
  })
  const pin = (job,b=binding) => rpc('support_checkpoint_job',{...fence(job),p_phase:'diagnosis',p_checkpoint:{selectedDeviceId:b.device_id,bindingId:b.id}})
  const beginOp = (job,extras={}) => rpc('support_begin_operation',{...fence(job),p_step_key:'managed_file_restore:restore:v1',p_binding_id:binding.id,p_runbook_id:'managed_file_restore',p_tool:'filesystem.write',p_args:{path:restoreConfig.path,content:restoreContent,overwrite:true,operationId:`kocre-${job.id}-managed-file-restore-v1`},p_mutating:true,...extras})
  const recordOp = (job,operation,state,evidence={}) => rpc('support_record_operation',{...fence(job),p_operation_id:operation.id,p_state:state,p_receipt:{},p_evidence:evidence})
  let executionJob,operation,executionSnapshot
  await test('exact target pin and operator-owned tool arguments are enforced before dispatch', async () => {
    executionSnapshot=await message({requestedAction:'request_support',deviceId:ids.deviceA})
    executionJob=(await claim(executionSnapshot.conversation.id)).job
    await denied(beginOp(executionJob),'42501')
    executionJob=await pin(executionJob)
    await denied(beginOp(executionJob,{p_args:{path:'/arbitrary',content:'untrusted',overwrite:true}}),'42501')
    await denied(beginOp(executionJob,{p_tool:'shell.exec'}),'42501')
    operation=(await beginOp(executionJob)).operation
    const repeat=await beginOp(executionJob)
    assert.equal(repeat.operation.pc_request_id,operation.pc_request_id)
    assert.equal(repeat.created,false)
    await recordOp(executionJob,operation,'dispatched')
    await recordOp(executionJob,operation,'unknown')
    await denied(recordOp(executionJob,operation,'failed'),'40001')
  })
  await test('an uncertain mutation holds a target lock across jobs and worker restarts', async () => {
    const another=await message({requestedAction:'request_support',deviceId:ids.deviceA})
    let second=(await claim(another.conversation.id,'second-device-worker')).job
    second=await pin(second)
    const blocked=await beginOp(second)
    assert.equal(blocked.operation,null)
    assert.equal(blocked.blockedOperation.pc_request_id,operation.pc_request_id)
    await owner.query("update technician_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",[executionJob.id])
    const old=executionJob
    executionJob=(await claim(executionSnapshot.conversation.id,'recovery-worker')).job
    await denied(recordOp(old,operation,'completed'),'40001')
    const resumed=await beginOp(executionJob)
    assert.equal(resumed.operation.pc_request_id,operation.pc_request_id)
    assert.equal(resumed.operation.state,'unknown')
    await recordOp(executionJob,operation,'completed',{nativeReceipt:'Original request completed'})
    await finish(second,{p_state:'human_owned',p_result:{publicSender:'system'},p_public_message:'Another operation requires coordination.'})
  })
  await test('only independent verified readback permits a verified resolved outcome', async () => {
    await denied(recordOp(executionJob,operation,'completed',{verified:true}),'22023')
    const verification=(await beginOp(executionJob,{p_step_key:`verify:${randomUUID()}`,p_tool:'filesystem.read',p_args:{path:restoreConfig.path,encoding:'base64'},p_mutating:false})).operation
    await recordOp(executionJob,verification,'dispatched')
    await recordOp(executionJob,verification,'completed',{verified:true,sha256:restoreConfig.expectedSha256,bytes:restoreConfig.expectedBytes})
    await finish(executionJob,{p_ticket_status:'resolved',p_result:{verified:true,publicSender:'system'},p_public_message:'The managed fixture was independently verified.'})
    assert.equal((await owner.query('select status from tickets where id=$1',[executionSnapshot.ticket.id])).rows[0].status,'resolved')
  })
  await test('device correction fences the old target without releasing uncertain effects', async () => {
    const device2=randomUUID()
    await owner.query("insert into devices(id,organization_id,name) values($1,$2,'Second same-tenant device')",[device2,ids.orgA])
    const initial=await message({requestedAction:'request_support',deviceId:ids.deviceA})
    let job=(await claim(initial.conversation.id)).job
    job=await pin(job)
    const reserved=(await beginOp(job)).operation
    await recordOp(job,reserved,'dispatched')
    const changed=await message({conversationId:initial.conversation.id,deviceId:device2,message:'Use this other managed device.'})
    assert.equal(changed.conversation.selected_device_id,device2)
    await denied(rpc('support_assert_execution',{...fence(job),p_binding_id:binding.id,p_runbook_id:'managed_file_restore'}),'40001')
    assert.equal((await owner.query('select state from technician_operations where id=$1',[reserved.id])).rows[0].state,'dispatched')
  })
  await test('explicitly clearing the device selection fences its old pinned worker', async () => {
    const snapshot=await message({requestedAction:'request_support',deviceId:ids.deviceA})
    let job=(await claim(snapshot.conversation.id)).job; job=await pin(job)
    const cleared=await message({conversationId:snapshot.conversation.id,message:'Clear this target.',deviceId:null})
    assert.equal(cleared.conversation.selected_device_id,null)
    await denied(rpc('support_assert_execution',{...fence(job),p_binding_id:binding.id,p_runbook_id:'health_diagnostics'}),'40001')
    const next=(await claim(snapshot.conversation.id)).job
    assert.equal(next.device_id,null)
    await finish(next)
  })
  await test('revocation and paused organizations block new execution under a current lease', async () => {
    const snapshot=await message({requestedAction:'request_support',deviceId:ids.deviceA})
    let job=(await claim(snapshot.conversation.id)).job; job=await pin(job)
    await owner.query("update organizations set client_status='paused' where id=$1",[ids.orgA])
    await denied(rpc('support_assert_execution',{...fence(job),p_binding_id:binding.id,p_runbook_id:'health_diagnostics'}),'42501')
    await owner.query("update organizations set client_status='lead' where id=$1",[ids.orgA])
    await rpc('support_assert_execution',{...fence(job),p_binding_id:binding.id,p_runbook_id:'health_diagnostics'})
    await owner.query('update support_device_bindings set revoked_at=clock_timestamp() where id=$1',[binding.id])
    await denied(rpc('support_assert_execution',{...fence(job),p_binding_id:binding.id,p_runbook_id:'health_diagnostics'}),'42501')
  })
  await test('queued retries are bounded and exhausted jobs transfer to human ownership', async () => {
    const snapshot=await message()
    let job=(await claim(snapshot.conversation.id)).job
    await owner.query('update technician_jobs set attempts=5 where id=$1',[job.id])
    await finish(job,{p_state:'queued',p_result:{retryAfterSeconds:30}})
    const c=(await owner.query('select control_mode from support_conversations where id=$1',[snapshot.conversation.id])).rows[0]
    assert.equal(c.control_mode,'human')
    assert.equal((await owner.query('select state from technician_jobs where id=$1',[job.id])).rows[0].state,'human_owned')
  })
  await test('verified finish rechecks service readiness and binding revocation after readback', async () => {
    await owner.query("update support_requests set created_at=clock_timestamp()-interval '2 minutes'")
    const deviceId=randomUUID(),orderId=randomUUID()
    await owner.query("insert into devices(id,organization_id,name) values($1,$2,'Service-scope fixture device')",[deviceId,ids.orgA])
    await owner.query("update organizations set client_status='active',support_ready=true where id=$1",[ids.orgA])
    await owner.query("insert into service_orders(id,organization_id,service_key,supported_users,authorized_signer_user_id,price_version,one_time_cents,scope_summary,quote_valid_until,status) values($1,$2,'one_time',1,$3,'sql-fixture',10000,'Local service-order scope qualification',clock_timestamp()+interval '1 day','active')",[orderId,ids.orgA,ids.alice])
    const scoped=(await owner.query("insert into support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,runbook_config,scope_kind,service_order_id,scope_evidence,approved_by,expires_at) values($1,$2,'sql-fixture-service-pc',array['managed_file_restore'],$3,'service_order',$4,'Approved local service fixture evidence',$5,clock_timestamp()+interval '1 hour') returning *",[ids.orgA,deviceId,{managed_file_restore:restoreConfig},orderId,ids.admin])).rows[0]
    const snapshot=await message({requestedAction:'request_support',deviceId})
    let job=(await claim(snapshot.conversation.id)).job; job=await pin(job,scoped)
    const read=(await beginOp(job,{p_binding_id:scoped.id,p_step_key:`scope-verify:${randomUUID()}`,p_tool:'filesystem.read',p_args:{path:restoreConfig.path,encoding:'base64'},p_mutating:false})).operation
    await recordOp(job,read,'dispatched'); await recordOp(job,read,'completed',{verified:true,sha256:restoreConfig.expectedSha256})
    await owner.query('update organizations set support_ready=false where id=$1',[ids.orgA])
    await denied(finish(job,{p_ticket_status:'resolved',p_result:{verified:true}}),'42501')
    await owner.query('update organizations set support_ready=true where id=$1',[ids.orgA])
    await owner.query('update support_device_bindings set revoked_at=clock_timestamp() where id=$1',[scoped.id])
    await denied(finish(job,{p_ticket_status:'resolved',p_result:{verified:true}}),'42501')
    assert.equal((await owner.query('select status from tickets where id=$1',[snapshot.ticket.id])).rows[0].status,'open')
    await finish(job,{p_state:'human_owned',p_result:{publicSender:'system'}})
  })
  await test('legacy post-create enqueue is tenant-checked and deduplicates its durable ticket event', async () => {
    const args={p_actor_id:ids.alice,p_ticket_id:ids.legacy}
    const a=await rpc('support_enqueue_ticket',args),b=await rpc('support_enqueue_ticket',args)
    assert.equal(a.conversation.id,b.conversation.id)
    assert.equal((await owner.query('select count(*)::int n from technician_jobs where trigger_key=$1',[`ticket:${ids.legacy}`])).rows[0].n,1)
    await denied(rpc('support_enqueue_ticket',{...args,p_actor_id:ids.bob}),'42501')
    await denied(rpc('support_enqueue_ticket',args,'authenticated',ids.alice),'42501')
  })
  await test('rate limit excludes exact retries and limits new intake atomically', async () => {
    await owner.query("update support_requests set created_at=clock_timestamp()-interval '2 minutes'")
    const requestId=randomUUID()
    await message({},requestId)
    await message({},requestId)
    for (let i=0;i<19;i++) await message()
    await denied(message(),'P0001')
    await message({},requestId)
    assert.equal((await owner.query("select count(*)::int n from support_requests where actor_id=$1 and created_at>clock_timestamp()-interval '1 minute'",[ids.alice])).rows[0].n,20)
  })
  console.log(`PASS: ${count} native PostgreSQL qualification groups`)
} catch (error) {
  process.exitCode=1
  console.error('SQL qualification failed:',error?.message || error || 'Local PostgreSQL startup failed')
  if (error?.where) console.error(error.where)
  if (error?.position) console.error('SQL position:',error.position)
  throw error
} finally {
  await owner?.end().catch(()=>{})
  if (cluster.process?.exitCode != null) cluster.process=undefined
  await cluster.stop().catch(()=>{})
  await rm(dataDir,{recursive:true,force:true})
}
