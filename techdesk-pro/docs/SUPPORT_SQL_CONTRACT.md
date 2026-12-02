# Support SQL contract and qualification

Migration: `supabase/migrations/20261202230516_support_technician_loop.sql`.

The migration was created with Supabase CLI 3.4.0. It is one explicit transaction.
It has not been applied by the schema author to any hosted database. Production
deployment and migration-history recording are separate release operations.

## Data contract

`support_conversations` is organization-shared from creation. Each conversation
represents one issue and has at most one ticket. Its public projection uses `id`,
`title`, `ticket_id`, `control_mode`, `revision`, `selected_device_id`,
`support_started_at`, `created_at`, and `updated_at`. `control_fence` changes when
authority or target changes, independently of ordinary message revisions.

`ticket_messages` remains the canonical history. New columns are
`conversation_id`, `organization_id`, `client_request_id`, and `source_kind`.
`ticket_id` may be null only when a valid conversation exists. Composite foreign
keys, write guards and deferred consistency triggers enforce exact tenant and
conversation/ticket links. Promotion preserves existing message IDs and times.
Legacy ticket URLs lazily acquire conversations. Internal notes remain invisible
to customer database roles.

`support_requests` stores the actor/request UUID, request kind, exact canonical
JSON payload and durable acknowledgment. Same key and payload returns the saved
acknowledgment; changed payload raises a conflict. New API intake is limited to
20 new requests per actor per minute; identical retries do not consume the quota.
Legacy direct form/reply paths have author checks and bounded recent-write guards.

`technician_jobs` holds `organization_id`, `conversation_id`, `ticket_id`,
`source_message_id`, unique `trigger_key`, `device_id`, `device_binding_id`, `state`,
`phase`, `checkpoint`, `result`, `available_at`, `attempts`, `lease_owner`,
`lease_expires_at`, `lease_fence`, `control_fence` and timestamps. States are
`queued`, `running`, `waiting_customer`, `waiting_device`, `human_owned`,
`succeeded`, `failed`, `cancelled`. At most one job runs per conversation. Action
jobs preserve authoritative `checkpoint.triggerAction`; a historical customer
confirmation cannot override a subsequent `still_broken` action.

`support_device_bindings` is private and server-owned. It binds a Kocre device to
one exact `pc_device_id` with `approved_runbooks`, `runbook_config`, `scope_kind`,
optional `service_order_id`, `scope_evidence`, `approved_by`, `approved_at`, required
`expires_at`, and optional `revoked_at`. Execution identity/configuration is
immutable: revoke and replace rather than editing a binding in place. Scope is
either an active same-tenant service order with an active, ready organization, or
explicit operator evidence for legacy/internal work. Neither scope alters
commercial activation. Paused/former organizations, revoked/expired bindings,
and non-staff approvers cannot authorize execution.

`technician_operations` stores an immutable job/step/tool/argument/target identity,
stable `pc_request_id`, state, receipt and private evidence. States are `prepared`,
`dispatched`, `pending`, `unknown`, `completed`, `failed`. An uncertain mutation
keeps the unique PC-target lock across worker restart, takeover and target change.
Another job receives the blocking operation reference; it cannot clear that lock.

## RPC signatures

Every RPC below is `SECURITY INVOKER`, has an empty search path and grants EXECUTE
only to `service_role` (in addition to the function owner). Browser roles cannot
invoke them. The server authenticates the caller; intake RPCs independently check
the supplied verified actor against the stored organization membership.

| RPC | Arguments | Result |
| --- | --- | --- |
| `support_submit_message` | `p_actor_id uuid`, `p_request_id uuid`, `p_payload jsonb` | Safe acknowledgment snapshot |
| `support_create_ticket` | Same three arguments | Safe acknowledgment snapshot |
| `support_action` | Same three arguments | Safe acknowledgment snapshot |
| `support_ensure_conversation` | `p_actor_id uuid`, `p_ticket_id uuid` | Snapshot; lazily links legacy history |
| `support_enqueue_ticket` | `p_actor_id uuid`, `p_ticket_id uuid` | Snapshot; deduplicates `ticket:<ticket UUID>` |
| `support_claim_job` | `p_worker_id text`, `p_lease_seconds integer=120`, `p_conversation_id uuid=null` | `{job: rawJobOrNull}` |
| `support_checkpoint_job` | `p_job_id uuid`, `p_worker_id text`, `p_fence bigint`, `p_phase text`, `p_checkpoint jsonb`, `p_lease_seconds integer=120` | Raw job |
| `support_promote_job` | Job ID/owner/fence, `p_title text`, `p_category text='helpdesk'`, `p_priority text='medium'` | `{job: rawJob, snapshot: safeSnapshot}` |
| `support_finish_job` | Job ID/owner/fence, `p_state text`, `p_result jsonb`, `p_public_message text=null`, `p_ticket_status text=null` | Raw job |
| `support_assert_execution` | Job ID/owner/fence, `p_binding_id uuid`, `p_runbook_id text` | `{job: rawJob, binding: rawBinding}` |
| `support_begin_operation` | Job ID/owner/fence, `p_step_key text`, `p_binding_id uuid`, `p_runbook_id text`, `p_tool text`, `p_args jsonb`, `p_mutating boolean` | `{operation: rawOperationOrNull, created: boolean, blockedOperation: rawOperationOrNull}` |
| `support_record_operation` | `p_operation_id uuid`, job ID/owner/fence, `p_state text`, `p_receipt jsonb={}`, `p_evidence jsonb={}` | Raw operation |

The three intake payloads use the camelCase HTTP fields in
`docs/ATLAS_TECHNICIAN_IMPLEMENTATION.md` at the repository root. `support_action`
additionally reads `conversationId`, `action`, `expectedRevision`, and the
staff-only `status`, `resolutionNote`, or `priority` fields. Staff cannot submit
customer `confirm_working`; they use the status/evidence path. Public staff
messages atomically take ownership and move an open ticket to `in_progress`.
Internal notes do not take ownership or establish a first response.

Snapshots contain `accepted`, raw public `conversation`, limited `ticket`,
limited `work`, and nullable `acceptedMessage`. The message's stable request field
is **`client_request_id`**. The conversation's target field is
**`selected_device_id`**. Root HTTP code performs camelCase projection. Raw job,
binding and operation results are worker-only and must not reach customer APIs.

Checkpoint `{selectedDeviceId, bindingId}` pins the job to an exact same-tenant
binding and device. A job cannot change targets after an operation exists.
Changing or explicitly clearing a conversation selection cancels and fences old
jobs without declaring their external effects cancelled.

Lease durations are 15–300 seconds. Heartbeats require a still-current lease;
they cannot revive an expired owner. Claims recheck active ownership after the
conversation lock to prevent stale query snapshots from double-claiming. Queued
turns keep chronological order, including backoff. `finish_job` with `queued`
reads bounded `result.retryAfterSeconds` (1–3600 seconds; default 30). Five attempts
transfer the issue to human ownership. `waiting_customer` and `waiting_device`
are held states, not timed retries; use `queued` for automatic retry.

`result.publicSender='system'` produces a system message with `ai_generated=false`,
and does not count as an AI first response. Other worker messages use sender `ai`.
Resolution requires an actual explicit customer source message, or
`result.verified=true` plus a completed independent read operation with
`evidence.verified=true`. The latter rechecks current binding, order and readiness
at the final transaction, so revocation after readback cannot close a ticket.

Allowed native tools are bounded in SQL as well as the executor:

- `health_diagnostics`: `system.health {}` and `system.info {}`.
- `managed_file_restore`: health, exact configured `filesystem.info`,
  `filesystem.read {path,encoding:'base64'}`, and exact configured
  `filesystem.write {path,content,overwrite:true,operationId}`.
- The write step is `managed_file_restore:restore:v1`, with native operation ID
  `kocre-<job UUID>-managed-file-restore-v1`. The provider request UUID is separately
  persisted before dispatch. Hash, byte count and content are operator-owned.
- Unknown effects cannot become `failed` merely to release the lock. A dispatched
  mutation needs confirmed `noEffect=true` for that failure transition.

## Local SQL qualification

The runner uses a fresh native PostgreSQL 17.6 cluster, a unique temporary data
directory and a random loopback TCP port on every run. It accepts no hosted
database URL. It shuts the cluster down and deletes its test data. SQL fixture
users and organizations are generated locally; no production rows are copied.

The fixture is generated from both observed catalog JSON files and is deliberately
a support-slice baseline, not a claim that the whole historical application can
be rebuilt from these migrations. RLS roles, observed columns, constraints,
enums, relevant functions and policies are included. `auth.uid()` uses the same
transaction-local identity claim pattern for role tests.

Install outside the repository:

```sh
npm install --prefix /tmp/kocre-pg-runtime --no-audit --no-fund embedded-postgres@17.6.0-beta.15 @embedded-postgres/linux-x64@17.6.0-beta.15
```

If npm reports that the package's symlink hydration install script was blocked,
review and run `node scripts/hydrate-symlinks.js` from the installed
`node_modules/@embedded-postgres/linux-x64` package directory. This only restores
the native package's relative library links.

From `techdesk-pro`:

```sh
python tests/sql/build-support-fixture.py
SUPPORT_PG_RUNTIME=/tmp/kocre-pg-runtime node scripts/test-support-sql.mjs
```

The suite covers actual concurrent connections, transaction rollback, RLS and
function grants, profile join denial, author integrity, canonical history and
promotion, legacy compatibility, stale claims/heartbeats/publication, staff
takeover, request replay, queue bounds, exact execution scope/arguments,
uncertain-effect locks, independent verification and post-readback revocation.
These checks do not substitute for deployed PostgREST/realtime or real-device QA.

Reference documentation reviewed: Supabase
[database functions](https://supabase.com/docs/guides/database/functions),
[row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security),
[CLI changelog](https://supabase.com/changelog/supabase-cli-v3), and PostgreSQL
[row locking](https://www.postgresql.org/docs/17/sql-select.html).
