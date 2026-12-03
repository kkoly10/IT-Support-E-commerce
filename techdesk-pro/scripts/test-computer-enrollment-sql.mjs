// Real PostgreSQL, disposable localhost cluster, metadata-only baseline.
// No application database URL, project credential, or production row is used.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import { COMPUTER_RELEASE, buildComputerEnrollmentRelease } from './prepare-computer-enrollment-release.mjs'

if (!process.env.SUPPORT_PG_RUNTIME) throw new Error('Set SUPPORT_PG_RUNTIME to an isolated embedded-postgres runtime. No remote database URL is accepted.')
const { default: EmbeddedPostgres } = await import(pathToFileURL(join(resolve(process.env.SUPPORT_PG_RUNTIME), 'node_modules/embedded-postgres/dist/index.js')))
const root = fileURLToPath(new URL('..', import.meta.url))
const dataDir = await mkdtemp(join(tmpdir(), 'kocre-computer-sql-'))
const listener = createServer()
await new Promise(done => listener.listen(0, '127.0.0.1', done))
const port = listener.address().port
await new Promise(done => listener.close(done))
const cluster = new EmbeddedPostgres({ databaseDir:join(dataDir,'data'),user:'postgres',password:'local-computer-fixture',port,persistent:false,
  initdbFlags:['--encoding=UTF8'],postgresFlags:['-h','127.0.0.1','-k',''],
  onLog(value) { if (process.env.SUPPORT_SQL_VERBOSE) console.log(value.trim()) },
  onError(error) { console.error('Local PostgreSQL:',error?.message || error) },
})
const ids = Object.fromEntries(['orgA','orgB','alice','bob','member','admin','super','unknown','deviceA','deviceB'].map(key => [key,randomUUID()]))
const checks=[]
const migrationPath='supabase/migrations/20261203043755_customer_computer_enrollment.sql'
let owner, version, migrationSha256

async function as(role, actor, sql, values=[]) {
  assert.ok(['postgres','anon','authenticated','service_role'].includes(role))
  const client=cluster.getPgClient('postgres','127.0.0.1')
  await client.connect()
  try {
    await client.query('begin')
    await client.query(`set local role ${role}`)
    await client.query("select set_config('request.jwt.claim.sub',$1,true)",[actor || ''])
    const result=await client.query(sql,values)
    await client.query('commit')
    return result
  } catch(error) {
    await client.query('rollback').catch(()=>{})
    throw error
  } finally { await client.end() }
}
async function rpc(name,args,role='service_role',actor=null) {
  assert.match(name,/^(computer|support)_[a-z_]+$/)
  const pairs=Object.entries(args)
  const result=await as(role,actor,`select public.${name}(${pairs.map(([k],i)=>`${k} => $${i+1}`).join(',')}) value`,pairs.map(([,v])=>v))
  return result.rows[0].value
}
async function test(name,fn) { await fn(); checks.push(name); console.log(`ok ${checks.length} - ${name}`) }
async function denied(promise,code,message) {
  await assert.rejects(promise,error=>{
    if(code) assert.equal(error.code,code)
    if(message) assert.equal(error.message,message)
    return true
  })
}
const registerArgs=(extra={})=>({p_actor:ids.admin,p_request:randomUUID(),p_organization:ids.orgA,p_name:'Fixture computer',p_platform:'darwin',
  p_basis:'operator',p_service_order:null,p_scope_evidence:'Internal customer enrollment qualification',p_existing_device:null,...extra})
const register=extra=>rpc('computer_register',registerArgs(extra))
const verifyArgs=(e,pc=randomUUID(),extra={})=>({p_actor:ids.admin,p_enrollment:e.id,p_pc_device:pc,p_platform:e.platform,p_hostname:'enrollment-fixture.local',p_observed_at:new Date().toISOString(),...extra})
const verify=(e,pc,extra)=>rpc('computer_verify',verifyArgs(e,pc,extra))
const disconnect=(e,actor=ids.alice)=>rpc('computer_disconnect',{p_actor:actor,p_enrollment:e.id})
async function device(org=ids.orgA) {
  return (await owner.query("insert into devices(organization_id,name) values($1,'Legacy fixture computer') returning *",[org])).rows[0]
}
async function binding(d,pc,extra={}) {
  return (await as('service_role',null,"insert into support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,scope_kind,scope_evidence,approved_by,expires_at) values($1,$2,$3,$4,'operator','Explicit internal SQL fixture authority',$5,clock_timestamp()+interval '1 hour') returning *",[d.organization_id,d.device_id || d.id,pc,extra.runbooks || ['health_diagnostics'],extra.actor || ids.admin])).rows[0]
}
async function organization(label='Fixture additional') {
  const id=randomUUID()
  await owner.query('insert into organizations(id,name,slug) values($1,$2,$3)',[id,label,id])
  return id
}
async function order(org,status='accepted') {
  const id=randomUUID()
  await owner.query("insert into service_orders(id,organization_id,service_key,supported_users,authorized_signer_user_id,price_version,monthly_cents,scope_summary,quote_valid_until,status) values($1,$2,'managed',2,$3,'fixture',1000,'Explicit SQL onboarding fixture',clock_timestamp()+interval '1 day',$4)",[id,org,ids.alice,status])
  return id
}
async function currentCounts() {
  return (await owner.query('select (select count(*)::int from devices) devices,(select count(*)::int from computer_enrollments) enrollments,(select count(*)::int from support_device_bindings) bindings')).rows[0]
}
// Start two independent transactions behind the same held advisory lock and
// wait for PostgreSQL to confirm contention. This tests serialization, not timing.
async function contended(key,first,second) {
  const holder=cluster.getPgClient('postgres','127.0.0.1')
  await holder.connect()
  await holder.query('begin')
  await holder.query('select pg_advisory_xact_lock(hashtextextended($1,0))',[key])
  let pending
  try {
    pending=Promise.allSettled([first(),second()])
    const deadline=Date.now()+5000
    let waiting=0
    while(Date.now()<deadline) {
      waiting=(await owner.query("select count(*)::int n from pg_locks where locktype='advisory' and not granted")).rows[0].n
      if(waiting>=2) break
      await new Promise(done=>setTimeout(done,10))
    }
    assert.ok(waiting>=2,'Both independent requests must contend on the real PostgreSQL lock')
    await holder.query('commit')
    return await pending
  } finally {
    await holder.query('rollback').catch(()=>{})
    await holder.end()
    if(pending) await pending
  }
}

try {
  console.log('Starting isolated computer enrollment PostgreSQL qualification...')
  await cluster.initialise()
  await cluster.start()
  owner=cluster.getPgClient('postgres','127.0.0.1')
  await owner.connect()
  version=(await owner.query('select version() value')).rows[0].value
  console.log(version)
  await owner.query(await readFile(join(root,'tests/sql/support-baseline.sql'),'utf8'))
  await owner.query('insert into auth.users(id,email) values($1,\'alice@example.test\'),($2,\'bob@example.test\'),($3,\'member@example.test\'),($4,\'staff@example.test\'),($5,\'super@example.test\')',[ids.alice,ids.bob,ids.member,ids.admin,ids.super])
  await owner.query("insert into organizations(id,name,slug) values($1,'Fixture A','computer-a'),($2,'Fixture B','computer-b')",[ids.orgA,ids.orgB])
  await owner.query("insert into profiles(id,organization_id,email,full_name,role,is_primary_contact) values($1,$2,'alice@example.test','Alice','client',false),($3,$4,'bob@example.test','Bob','client',false),($5,$2,'member@example.test','Member','client',false),($6,$2,'staff@example.test','Staff','admin',false),($7,null,'super@example.test','Super','super_admin',false)",[ids.alice,ids.orgA,ids.bob,ids.orgB,ids.member,ids.admin,ids.super])
  await owner.query("insert into devices(id,organization_id,name,support_status,unattended_access_approved) values($1,$2,'Legacy A','enrolled',true),($3,$4,'Legacy B','enrolled',true)",[ids.deviceA,ids.orgA,ids.deviceB,ids.orgB])
  const orderA=await order(ids.orgA)
  const orderB=await order(ids.orgB)
  const customer=extra=>registerArgs({p_actor:ids.alice,p_basis:'service_order',p_service_order:orderA,p_scope_evidence:'',...extra})

  if(process.argv.includes('--release-only')) {
    const source=await readFile(join(root,migrationPath),'utf8'),previousSources={}
    for(const previous of COMPUTER_RELEASE.previous) {
      previousSources[previous.version]=await readFile(join(root,'supabase/migrations',previous.file),'utf8')
      await owner.query(previousSources[previous.version])
    }
    await owner.query('create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, statements text[], name text)')
    for(const previous of COMPUTER_RELEASE.previous) {
      await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[$2]::text[],$3)',[previous.version,previousSources[previous.version],previous.file.slice(15,-4)])
    }
    const release=buildComputerEnrollmentRelease(source,previousSources)
    const initialDeviceUpdate=(await owner.query("select has_table_privilege('authenticated','public.devices','update') value")).rows[0].value
    const assertNotApplied=async()=>{
      const observed=(await owner.query("select to_regnamespace('computer_private') is null private_absent,to_regclass('public.computer_enrollments') is null table_absent,(select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in ('computer_register','computer_verify','computer_disconnect')) functions,has_table_privilege('authenticated','public.devices','update') device_update")).rows[0]
      assert.deepEqual(observed,{private_absent:true,table_absent:true,functions:0,device_update:initialDeviceUpdate})
    }
    const rejectRelease=async message=>{
      await assert.rejects(owner.query(release.sql),error=>{ assert.equal(error.message,message); return true })
      await owner.query('rollback')
    }
    const rowsSnapshot=async()=>{
      const tables=['organizations','profiles','devices','service_orders','support_conversations','tickets','ticket_messages','technician_jobs','support_device_bindings','technician_operations']
      const snapshots={}
      for(const table of tables) snapshots[table]=(await owner.query(`select coalesce(jsonb_agg(to_jsonb(t) order by t.id),'[]'::jsonb) rows from public.${table} t`)).rows[0].rows
      return snapshots
    }
    await test('release generation pins new/prior sources and is deterministic',async()=>{
      assert.deepEqual(buildComputerEnrollmentRelease(source,previousSources),release)
      assert.throws(()=>buildComputerEnrollmentRelease(source+'\n',previousSources),/COMPUTER_RELEASE_SOURCE_MISMATCH/)
      assert.throws(()=>buildComputerEnrollmentRelease(source,{}),/COMPUTER_RELEASE_PRIOR_SOURCE_MISMATCH/)
      assert.throws(()=>buildComputerEnrollmentRelease(source,{...previousSources,[COMPUTER_RELEASE.previous[0].version]:'wrong'}),/COMPUTER_RELEASE_PRIOR_SOURCE_MISMATCH/)
    })
    await test('missing or wrong prior history rejects without partial schema or ACL changes',async()=>{
      for(const previous of COMPUTER_RELEASE.previous) {
        await owner.query('delete from supabase_migrations.schema_migrations where version=$1',[previous.version])
        await rejectRelease('computer_release_prior_history_mismatch_'+previous.version)
        await assertNotApplied()
        await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[$2]::text[],$3)',[previous.version,'wrong source',previous.file.slice(15,-4)])
        await rejectRelease('computer_release_prior_history_mismatch_'+previous.version)
        await assertNotApplied()
        await owner.query('update supabase_migrations.schema_migrations set statements=array[$1]::text[] where version=$2',[previousSources[previous.version],previous.version])
      }
    })
    await test('existing namespace, function overload, or migration version refuses a partial/repeated release',async()=>{
      await owner.query('create schema computer_private')
      await rejectRelease('computer_release_surface_already_exists')
      await owner.query('drop schema computer_private')
      await owner.query('create function public.computer_verify() returns boolean language sql as $$ select true $$')
      await rejectRelease('computer_release_surface_already_exists')
      await owner.query('drop function public.computer_verify()')
      await owner.query('insert into supabase_migrations.schema_migrations(version,statements,name) values($1,array[\'existing\'],\'fixture\')',[COMPUTER_RELEASE.version])
      await rejectRelease('computer_release_already_recorded')
      await owner.query('delete from supabase_migrations.schema_migrations where version=$1',[COMPUTER_RELEASE.version])
      await assertNotApplied()
    })
    await test('active support work and unresolved mutations require an idle release window',async()=>{
      const snapshot=await rpc('support_submit_message',{p_actor_id:ids.alice,p_request_id:randomUUID(),p_payload:{message:'Release idle fixture',requestedAction:'request_support',deviceId:ids.deviceA}})
      await rejectRelease('computer_release_active_jobs')
      await assertNotApplied()
      const job=(await owner.query('select * from technician_jobs where conversation_id=$1',[snapshot.conversation.id])).rows[0]
      await owner.query("update technician_jobs set state='waiting_customer' where id=$1",[job.id])
      await rejectRelease('computer_release_active_jobs')
      await assertNotApplied()
      await owner.query("update technician_jobs set state='human_owned' where id=$1",[job.id])
      const pc=randomUUID(),b=await binding({id:ids.deviceA,organization_id:ids.orgA},pc)
      const op=(await owner.query("insert into technician_operations(organization_id,job_id,step_key,device_binding_id,pc_device_id,runbook_id,tool,args,mutating,state,created_fence) values($1,$2,'release-idle-fixture',$3,$4,'health_diagnostics','fixture.mutation','{}',true,'unknown',0) returning id",[ids.orgA,job.id,b.id,pc])).rows[0]
      await rejectRelease('computer_release_unresolved_mutations')
      await assertNotApplied()
      await owner.query('delete from technician_operations where id=$1',[op.id])
    })
    await test('a history insert failure rolls back the entire applied schema and device ACL change',async()=>{
      const before=await rowsSnapshot()
      await owner.query("create function supabase_migrations.computer_fixture_fail_history() returns trigger language plpgsql as $$ begin if new.version='20261203043755' then raise exception 'computer_fixture_history_failure'; end if; return new; end $$; create trigger computer_fixture_fail_history before insert on supabase_migrations.schema_migrations for each row execute function supabase_migrations.computer_fixture_fail_history()")
      await rejectRelease('computer_fixture_history_failure')
      await assertNotApplied()
      assert.deepEqual(await rowsSnapshot(),before)
      assert.equal((await owner.query('select count(*)::int n from supabase_migrations.schema_migrations where version=$1',[COMPUTER_RELEASE.version])).rows[0].n,0)
      await owner.query('drop trigger computer_fixture_fail_history on supabase_migrations.schema_migrations; drop function supabase_migrations.computer_fixture_fail_history()')
    })
    await test('the exact source, schema, restricted RPCs, and ACL changes commit atomically without customer-row changes',async()=>{
      const before=await rowsSnapshot()
      await owner.query(release.sql)
      assert.deepEqual(await rowsSnapshot(),before)
      const history=(await owner.query('select * from supabase_migrations.schema_migrations where version=$1',[COMPUTER_RELEASE.version])).rows
      assert.equal(history.length,1)
      assert.equal(history[0].name,COMPUTER_RELEASE.name)
      assert.deepEqual(history[0].statements,[source])
      assert.equal((await owner.query("select has_table_privilege('authenticated','public.devices','update') value")).rows[0].value,false)
      for(const previous of COMPUTER_RELEASE.previous) assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1',[previous.version])).rows[0].statements,[previousSources[previous.version]])
    })
    await test('an already committed release cannot replay or replace its history',async()=>{
      await rejectRelease('computer_release_already_recorded')
      assert.deepEqual((await owner.query('select statements from supabase_migrations.schema_migrations where version=$1',[COMPUTER_RELEASE.version])).rows.map(row=>row.statements),[[source]])
    })
    console.log(JSON.stringify({result:'passed',mode:'guarded_release',checks:checks.length,postgresVersion:version,...release.metadata,execution:'isolated_fixture_only',scope:'isolated local PostgreSQL; wrapper never sent to hosted database'},null,2))
  } else {
  await test('baseline, support recovery, and computer migration apply to native PostgreSQL',async()=>{
    for(const file of ['20261202230516_support_technician_loop.sql','20261203003751_support_operation_reconciliation.sql']) {
      await owner.query(await readFile(join(root,'supabase/migrations',file),'utf8'))
    }
    const migration=await readFile(join(root,migrationPath),'utf8')
    migrationSha256=createHash('sha256').update(migration).digest('hex')
    await owner.query(migration)
    const table=(await owner.query("select relrowsecurity from pg_class where oid='public.computer_enrollments'::regclass")).rows[0]
    assert.equal(table.relrowsecurity,true)
    const funcs=(await owner.query("select proname,prosecdef,proconfig from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='computer_private' or n.nspname='public' and proname like 'computer_%'")).rows
    assert.ok(funcs.length>=10)
    assert.ok(funcs.every(f=>f.prosecdef===false && f.proconfig.includes('search_path=""')))
  })
  await test('anon and authenticated roles have no enrollment or privileged RPC access',async()=>{
    for(const role of ['anon','authenticated']) {
      await denied(rpc('computer_register',customer(),role,ids.alice),'42501')
      await denied(rpc('computer_verify',verifyArgs({id:randomUUID(),platform:'darwin'}),role,ids.alice),'42501')
      await denied(rpc('computer_disconnect',{p_actor:ids.alice,p_enrollment:randomUUID()},role,ids.alice),'42501')
      await denied(as(role,ids.alice,'select * from computer_enrollments'),'42501')
      for(const privilege of ['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) {
        assert.equal((await owner.query('select has_table_privilege($1,\'public.computer_enrollments\',$2) value',[role,privilege])).rows[0].value,false)
      }
    }
  })
  await test('raw device writes and legacy TRUNCATE/TRIGGER/REFERENCES grants are removed',async()=>{
    for(const role of ['anon','authenticated']) {
      for(const privilege of ['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) {
        assert.equal((await owner.query('select has_table_privilege($1,\'public.devices\',$2) value',[role,privilege])).rows[0].value,false)
      }
      await denied(as(role,ids.alice,'update devices set support_status=\'enrolled\' where id=$1',[ids.deviceA]),'42501')
      await denied(as(role,ids.alice,'truncate devices'),'42501')
    }
    assert.equal((await as('authenticated',ids.alice,'select id from devices where id=$1',[ids.deviceA])).rowCount,1)
    assert.equal((await as('authenticated',ids.bob,'select id from devices where id=$1',[ids.deviceA])).rowCount,0)
  })
  await test('real profile, same organization, explicit operator basis, and staff-only adoption are enforced',async()=>{
    await denied(register({p_actor:ids.unknown}),'42501','computer_actor_invalid')
    await denied(rpc('computer_register',customer({p_organization:ids.orgB,p_service_order:orderB})),'42501','computer_forbidden')
    await denied(register({p_actor:ids.alice}),'42501','computer_forbidden')
    await denied(register({p_scope_evidence:'short'}),'42501','computer_forbidden')
    await denied(rpc('computer_register',customer({p_existing_device:ids.deviceA})),'42501','computer_forbidden')
    await denied(register({p_existing_device:ids.deviceB}),'42501','computer_forbidden')
    await denied(register({p_organization:randomUUID()}),'42501','computer_organization_unavailable')
  })
  let first
  await test('accepted onboarding creates one pending computer without service activation or execution authority',async()=>{
    const before=await currentCounts()
    const original=(await owner.query('select to_jsonb(o) value from organizations o where id=$1',[ids.orgA])).rows[0].value
    first=await rpc('computer_register',customer())
    assert.equal(first.status,'requested')
    assert.equal(first.pc_device_id,null)
    assert.equal(first.basis,'service_order')
    const d=(await owner.query('select * from devices where id=$1',[first.device_id])).rows[0]
    assert.equal(d.support_status,'pending_enrollment')
    assert.equal(d.unattended_access_approved,false)
    assert.equal(d.is_attended_only,true)
    assert.deepEqual(await currentCounts(),{devices:before.devices+1,enrollments:before.enrollments+1,bindings:before.bindings})
    assert.deepEqual((await owner.query('select to_jsonb(o) value from organizations o where id=$1',[ids.orgA])).rows[0].value,original)
  })
  await test('concurrent identical requests commit one computer and conflicting immutable replays fail',async()=>{
    const args=customer()
    const before=await currentCounts()
    const result=await Promise.all([rpc('computer_register',args),rpc('computer_register',args)])
    assert.deepEqual(result[0],result[1])
    assert.equal((await currentCounts()).devices,before.devices+1)
    await denied(rpc('computer_register',{...args,p_name:'Changed fixture name'}),'23505','computer_request_conflict')
    await denied(rpc('computer_register',{...args,p_actor:ids.member}),'23505','computer_request_conflict')
    const staffArgs=registerArgs()
    const staffResult=await rpc('computer_register',staffArgs)
    await denied(rpc('computer_register',{...staffArgs,p_existing_device:staffResult.device_id}),'23505','computer_request_conflict')
  })
  await test('order lifecycle and paused/former organizations gate setup before activation',async()=>{
    for(const status of ['offered','declined','withdrawn']) {
      await owner.query('update service_orders set status=$1 where id=$2',[status,orderA])
      await denied(rpc('computer_register',customer()),'42501','computer_onboarding_required')
    }
    for(const status of ['accepted','onboarding','active']) {
      await owner.query('update service_orders set status=$1 where id=$2',[status,orderA])
      const e=await rpc('computer_register',customer())
      await disconnect(e)
    }
    await owner.query("update service_orders set status='accepted' where id=$1",[orderA])
    for(const status of ['paused','former']) {
      await owner.query('update organizations set client_status=$1 where id=$2',[status,ids.orgA])
      await denied(register(),'42501','computer_organization_unavailable')
    }
    await owner.query("update organizations set client_status='lead' where id=$1",[ids.orgA])
    await denied(rpc('computer_register',customer({p_service_order:orderB})),'42501','computer_onboarding_required')
  })
  await test('staff can adopt a same-organization legacy record but its editable status proves nothing',async()=>{
    const e=await register({p_existing_device:ids.deviceA})
    assert.equal(e.device_id,ids.deviceA)
    assert.equal(e.status,'requested')
    assert.equal(e.pc_device_id,null)
    assert.equal((await owner.query('select support_status from devices where id=$1',[ids.deviceA])).rows[0].support_status,'pending_enrollment')
    await denied(register({p_existing_device:ids.deviceA}),'23505','computer_device_already_registered')
    await disconnect(e)
    const superE=await register({p_actor:ids.super,p_organization:ids.orgB})
    assert.equal(superE.requested_by,ids.super)
  })
  await test('concurrent distinct requests respect the twenty-pending-per-organization limit',async()=>{
    const org=await organization('Pending limit fixture')
    const args=Array.from({length:23},()=>registerArgs({p_organization:org}))
    const results=await Promise.allSettled(args.map(a=>rpc('computer_register',a)))
    assert.equal(results.filter(r=>r.status==='fulfilled').length,20)
    assert.ok(results.filter(r=>r.status==='rejected').every(r=>r.reason.message==='computer_pending_limit'))
    assert.equal((await owner.query('select count(*)::int n from devices where organization_id=$1',[org])).rows[0].n,20)
    const index=results.findIndex(r=>r.status==='fulfilled')
    assert.deepEqual(await rpc('computer_register',args[index]),results[index].value)
  })
  await test('failed enrollment insertion rolls back the new device and retry uses the original request',async()=>{
    const org=await organization('Atomic rollback fixture'),args=registerArgs({p_organization:org})
    await owner.query("create function public.computer_fixture_fail() returns trigger language plpgsql as $$ begin raise exception 'fixture failure'; end $$; create trigger zz_computer_fixture_fail before insert on computer_enrollments for each row execute function public.computer_fixture_fail()")
    await denied(rpc('computer_register',args),'P0001')
    await owner.query('drop trigger zz_computer_fixture_fail on computer_enrollments; drop function public.computer_fixture_fail()')
    assert.equal((await owner.query('select count(*)::int n from devices where organization_id=$1',[org])).rows[0].n,0)
    assert.equal((await rpc('computer_register',args)).id,args.p_request)
  })
  let verified,verifiedPc
  await test('verification needs staff, exact platform, valid target, and a fresh authoritative observation',async()=>{
    await denied(verify(first,randomUUID(),{p_actor:ids.alice}),'42501','computer_forbidden')
    for(const extra of [{p_pc_device:'arbitrary-device'},{p_platform:'win32'},{p_hostname:''},{p_observed_at:new Date(Date.now()-31000).toISOString()},{p_observed_at:new Date(Date.now()+60000).toISOString()}]) {
      await denied(verify(first,randomUUID(),extra),'22023','computer_observation_invalid')
    }
    verifiedPc=randomUUID()
    const before=await currentCounts()
    verified=await verify(first,verifiedPc)
    assert.equal(verified.status,'verified')
    assert.equal(verified.pc_device_id,verifiedPc)
    assert.equal(verified.verified_by,ids.admin)
    assert.equal((await currentCounts()).bindings,before.bindings)
    const d=(await owner.query('select * from devices where id=$1',[first.device_id])).rows[0]
    assert.equal(d.hostname,'enrollment-fixture.local')
    assert.equal(d.support_status,'enrolled')
    assert.equal(d.unattended_access_approved,false)
  })
  await test('verified identity/evidence are immutable and an identical re-verification does not rewrite them',async()=>{
    assert.deepEqual(await verify(verified,verifiedPc),verified)
    await denied(verify(verified,randomUUID()),'23514','computer_identity_immutable')
    for(const [column,value] of [['pc_device_id',randomUUID()],['scope_evidence','replacement scope evidence'],['observed_at',new Date()],['requested_by',ids.member],['name','Different name']]) {
      await denied(as('service_role',null,`update computer_enrollments set ${column}=$1 where id=$2`,[value,verified.id]),'23514','computer_identity_immutable')
    }
  })
  await test('a provider without hostname verifies exact identity without certifying old hostname metadata',async()=>{
    const d=await device(ids.orgB)
    await owner.query("update devices set hostname='unverified-legacy-host' where id=$1",[d.id])
    const e=await register({p_organization:ids.orgB,p_existing_device:d.id})
    const result=await verify(e,randomUUID(),{p_hostname:null})
    assert.equal(result.status,'verified')
    assert.equal(result.verified_hostname,null)
    assert.equal((await owner.query('select hostname from devices where id=$1',[d.id])).rows[0].hostname,'unverified-legacy-host')
  })
  await test('current order and organization eligibility are rechecked during verification',async()=>{
    const e=await rpc('computer_register',customer())
    await owner.query("update service_orders set status='withdrawn' where id=$1",[orderA])
    await denied(verify(e),'42501','computer_onboarding_required')
    await owner.query("update service_orders set status='accepted' where id=$1",[orderA])
    await owner.query("update organizations set client_status='paused' where id=$1",[ids.orgA])
    await denied(verify(e),'42501','computer_organization_unavailable')
    assert.equal((await disconnect(e)).status,'revoked')
    await owner.query("update organizations set client_status='lead' where id=$1",[ids.orgA])
  })
  await test('the same PC cannot be assigned to another device or organization',async()=>{
    const sameOrg=await register(),otherOrg=await register({p_organization:ids.orgB})
    await denied(verify(sameOrg,verifiedPc),'23505','computer_pc_already_assigned')
    await denied(verify(otherOrg,verifiedPc),'23505','computer_pc_already_assigned')
    const foreign=await device(ids.orgB),pc=randomUUID()
    await binding(foreign,pc)
    await denied(verify(sameOrg,pc),'23505','computer_pc_already_assigned')
  })
  let adopted,adoptedBinding
  await test('a pre-existing exact support binding can be adopted without creating or widening its authority',async()=>{
    const d=await device(),pc=randomUUID()
    adoptedBinding=await binding(d,pc)
    adopted=await register({p_existing_device:d.id})
    await denied(verify(adopted,randomUUID()),'23505','computer_pc_already_assigned')
    adopted=await verify(adopted,pc)
    assert.deepEqual((await owner.query('select * from support_device_bindings where id=$1',[adoptedBinding.id])).rows[0],adoptedBinding)
  })
  await test('new execution bindings require the matching verified enrollment and retain existing scope/runbook guards',async()=>{
    const pending=await register()
    await denied(binding(pending,randomUUID()),'55000','computer_verification_required')
    const pc=randomUUID(),e=await verify(pending,pc)
    await denied(binding(e,randomUUID()),'23505','computer_pc_already_assigned')
    await denied(binding(e,pc,{actor:ids.alice}),'42501','support_approver_required')
    await denied(binding(e,pc,{runbooks:['shell_arbitrary']}),'22023','support_runbook_invalid')
    const b=await binding(e,pc)
    assert.equal(b.pc_device_id,pc)
    const unrelated=await device(ids.orgB)
    await denied(binding(unrelated,pc),'23505','computer_pc_already_assigned')
  })
  await test('competing cross-organization verifications serialize on the exact-PC lock',async()=>{
    const org=await organization('Cross-tenant race fixture'),left=await register({p_organization:org}),right=await register({p_organization:ids.orgB}),pc=randomUUID()
    const results=await contended('kocre-computer-pc:'+pc,()=>verify(left,pc),()=>verify(right,pc))
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
    assert.equal(results.find(r=>r.status==='rejected').reason.message,'computer_pc_already_assigned')
    assert.equal((await owner.query("select count(*)::int n from computer_enrollments where pc_device_id=$1 and status='verified'",[pc])).rows[0].n,1)
  })
  await test('enrollment verification and a conflicting binding insert share the same PC serialization',async()=>{
    const e=await register({p_organization:ids.orgB}),d=await device(),pc=randomUUID()
    const results=await contended('kocre-computer-pc:'+pc,()=>verify(e,pc),()=>binding(d,pc))
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
    assert.equal(results.find(r=>r.status==='rejected').reason.message,'computer_pc_already_assigned')
    const n=(await owner.query("select (select count(*) from computer_enrollments where status='verified' and pc_device_id=$1)+(select count(*) from support_device_bindings where revoked_at is null and pc_device_id=$1) n",[pc])).rows[0].n
    assert.equal(Number(n),1)
  })
  await test('existing-device registration and binding foreign keys do not invert organization locks',async()=>{
    const d=await device(),pc=randomUUID(),args=registerArgs({p_existing_device:d.id})
    const insert=cluster.getPgClient('postgres','127.0.0.1')
    await insert.connect()
    let registration
    try {
      await insert.query('begin')
      await insert.query('set local role service_role')
      await insert.query("set local lock_timeout='3s'")
      await insert.query('select computer_private.lock_device($1)',[d.id])
      registration=rpc('computer_register',args)
      // Attach a handler before deliberately making the registration wait.
      const outcome=registration.then(value=>({value}),error=>({error}))
      const deadline=Date.now()+5000
      let waiting=0
      while(Date.now()<deadline) {
        waiting=(await owner.query("select count(*)::int n from pg_locks where locktype='advisory' and not granted")).rows[0].n
        if(waiting) break
        await new Promise(done=>setTimeout(done,10))
      }
      assert.ok(waiting,'Registration must be waiting behind the binding device lock')
      // Registration already holds its organization eligibility lock. The FK's
      // KEY SHARE must remain compatible while this transaction owns the device.
      await insert.query("insert into support_device_bindings(organization_id,device_id,pc_device_id,approved_runbooks,scope_kind,scope_evidence,approved_by,expires_at) values($1,$2,$3,array['health_diagnostics'],'operator','Explicit registration race fixture',$4,clock_timestamp()+interval '1 hour')",[d.organization_id,d.id,pc,ids.admin])
      await insert.query('commit')
      const result=await outcome
      if(result.error) throw result.error
      assert.equal(result.value.status,'requested')
      assert.equal((await verify(result.value,pc)).status,'verified')
    } finally {
      await insert.query('rollback').catch(()=>{})
      await insert.end()
      if(registration) await registration.catch(()=>{})
    }
  })
  await test('disconnect revokes all Kocre authority atomically and preserves support/job history',async()=>{
    const snapshot=await rpc('support_submit_message',{p_actor_id:ids.alice,p_request_id:randomUUID(),p_payload:{message:'Internal enrollment SQL issue',requestedAction:'request_support',deviceId:adopted.device_id}})
    const job=(await rpc('support_claim_job',{p_worker_id:'enrollment-sql-worker',p_conversation_id:snapshot.conversation.id,p_lease_seconds:120})).job
    const fence={p_job_id:job.id,p_worker_id:job.lease_owner,p_fence:job.lease_fence}
    await rpc('support_checkpoint_job',{...fence,p_phase:'diagnosis',p_checkpoint:{selectedDeviceId:adopted.device_id,bindingId:adoptedBinding.id}})
    await rpc('support_assert_execution',{...fence,p_binding_id:adoptedBinding.id,p_runbook_id:'health_diagnostics'})
    const rows=async()=>(await owner.query('select (select to_jsonb(t) from tickets t where id=$1) ticket,(select to_jsonb(j) from technician_jobs j where id=$2) job,(select jsonb_agg(to_jsonb(m) order by m.id) from ticket_messages m where conversation_id=$3) messages',[snapshot.ticket.id,job.id,snapshot.conversation.id])).rows[0]
    const before=await rows()
    const revoked=await disconnect(adopted,ids.member)
    assert.equal(revoked.status,'revoked')
    assert.equal(revoked.revoked_by,ids.member)
    assert.deepEqual(await rows(),before)
    assert.equal((await owner.query('select count(*)::int n from support_device_bindings where device_id=$1 and revoked_at is null',[adopted.device_id])).rows[0].n,0)
    await denied(rpc('support_assert_execution',{...fence,p_binding_id:adoptedBinding.id,p_runbook_id:'health_diagnostics'}),'42501','support_execution_scope_denied')
    await denied(binding(adopted,adopted.pc_device_id),'55000','computer_enrollment_revoked')
    await denied(verify(adopted,adopted.pc_device_id),'55000','computer_enrollment_revoked')
    assert.deepEqual(await disconnect(adopted,ids.member),revoked)
    await denied(disconnect(adopted,ids.bob),'42501','computer_forbidden')
  })
  await test('disconnecting pending adoption also revokes its actual legacy support binding',async()=>{
    const d=await device(),pc=randomUUID(),b=await binding(d,pc),e=await register({p_existing_device:d.id})
    assert.equal(e.pc_device_id,null)
    await disconnect(e)
    assert.ok((await owner.query('select revoked_at from support_device_bindings where id=$1',[b.id])).rows[0].revoked_at)
  })
  await test('a binding racing with disconnect cannot restore access after the disconnect commits',async()=>{
    const pc=randomUUID(),e=await verify(await register(),pc)
    const results=await contended('kocre-computer-device:'+e.device_id,()=>disconnect(e),()=>binding(e,pc))
    assert.equal(results[0].status,'fulfilled')
    if(results[1].status==='rejected') assert.equal(results[1].reason.message,'computer_enrollment_revoked')
    assert.equal((await owner.query('select count(*)::int n from support_device_bindings where device_id=$1 and revoked_at is null',[e.device_id])).rows[0].n,0)
    assert.equal((await owner.query('select status from computer_enrollments where id=$1',[e.id])).rows[0].status,'revoked')
    await denied(binding(e,pc),'55000','computer_enrollment_revoked')
  })
  await test('revoked records cannot reactivate, rewrite evidence, or be deleted by service code',async()=>{
    const e=await register(),revoked=await disconnect(e)
    await denied(as('service_role',null,"update computer_enrollments set status='requested',revoked_by=null,revoked_at=null where id=$1",[e.id]),'23514','computer_identity_immutable')
    await denied(as('service_role',null,'delete from computer_enrollments where id=$1',[e.id]),'42501')
    await denied(as('service_role',null,'truncate computer_enrollments'),'42501')
    const args={p_actor:e.requested_by,p_request:e.id,p_organization:e.organization_id,p_name:e.registration_input.name,p_platform:e.platform,p_basis:e.basis,p_service_order:e.service_order_id,p_scope_evidence:e.scope_evidence,p_existing_device:e.registration_input.existingDevice}
    assert.deepEqual(await rpc('computer_register',args),revoked)
  })
  await test('invalid metadata and missing enrollment IDs fail without side effects',async()=>{
    const before=await currentCounts()
    for(const extra of [{p_name:'x'},{p_name:'x'.repeat(101)},{p_name:'Bad\nname'},{p_platform:'macos'},{p_scope_evidence:'x'.repeat(2001)},{p_request:null}]) {
      await denied(register(extra),'22023','computer_input_invalid')
    }
    await denied(verify({id:randomUUID(),platform:'darwin'}),'P0002','computer_not_found')
    await denied(disconnect({id:randomUUID()}),'P0002','computer_not_found')
    assert.deepEqual(await currentCounts(),before)
  })
  console.log(JSON.stringify({result:'passed',checks:checks.length,postgresVersion:version,migration:migrationPath,migrationSha256,scope:'isolated local PostgreSQL; no production data or endpoint calls'},null,2))
  }
} finally {
  if(owner) await owner.end().catch(()=>{})
  await cluster.stop().catch(()=>{})
  await rm(dataDir,{recursive:true,force:true})
}
