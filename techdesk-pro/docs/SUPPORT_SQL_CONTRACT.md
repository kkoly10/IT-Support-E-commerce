# Support SQL contract and qualification

## Migration and release state

| Migration | Current status |
| --- | --- |
| `supabase/migrations/20261202230516_support_technician_loop.sql` | Applied atomically to the hosted database with tracked migration history during the December 2, 2026 release. Hosted readback confirmed the RLS and privileged-function grants. |
| `supabase/migrations/20261203003751_support_operation_reconciliation.sql` | Created through the Supabase CLI, qualified locally, then applied atomically with exact source history. Hosted function/grant/history readback passed at `2026-12-03T01:28:42.154Z`; application deployment was pending at that checkpoint. |

The original migration was created with Supabase CLI 3.4.0 and uses one explicit transaction. The new receipt-reconciliation migration also uses an explicit transaction. See the [released baseline record](ATLAS_TECHNICIAN_RELEASE_2026-12-02.md) for hosted source, history and verification evidence. Local qualification and hosted release are separate operations. The [database release evidence](SUPPORT_RECOVERY_DATABASE_RELEASE.json) records the applied source, runtime function hash and grants; the [migration-wrapper qualification](SUPPORT_RECOVERY_MIGRATION_QA.json) records its nine prior-history, rollback and installation checks.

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
In the released baseline, another job receives the blocking operation reference and cannot clear that lock. The recovery migration adds a dedicated, receipt-only reconciliation path for a terminal predecessor. It preserves the original operation identity and records `reconciled_by_job_id`; current authority is independently checked before that historical receipt can release a lock.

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
| `support_reconcile_operation` **(hosted database verified)** | `p_operation_id uuid`, `p_job_id uuid`, `p_worker_id text`, `p_fence bigint`, `p_binding_id uuid`, `p_runbook_id text`, `p_receipt jsonb`, `p_evidence jsonb={}` | Original raw operation with recorded reconciliation; never a new operation |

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
reads bounded `result.retryAfterSeconds` (1–3600 seconds; default 30). A requested queued retry at the five-attempt limit transfers the issue to human ownership. The source-qualified application extension explicitly publishes that handoff when a device outcome remains uncertain at the limit. Successful receipt reconciliation and its fresh inspection stay within the current claim; they do not consume a sixth attempt. Unexpected worker exceptions have their own shorter retry policy in the application worker. `waiting_customer` and `waiting_device` are held states, not timed retries; use `queued` for automatic retry.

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

## Receipt reconciliation contract

`support_reconcile_operation` is `SECURITY INVOKER` with an empty search path. Its migration revokes execution from `PUBLIC`, `anon` and `authenticated`, and grants it only to `service_role` in addition to the function owner. It introduces no browser or customer authority.

The RPC first checks the current job's unexpired lease, fence, human-control state, exact target and active scope through `support_assert_execution`. Both the caller's runbook and the historical operation must be `managed_file_restore`; a health-only binding or null runbook is insufficient. The original operation must be a distinct job's same-organization, same-PC, mutating `filesystem.write`, with the exact `managed_file_restore:restore:v1` step and arguments defined by its original immutable binding. The original job must be terminal (`cancelled`, `human_owned`, `succeeded` or `failed`) with no lease owner or lease expiry. An active predecessor cannot be reconciled through this path.

A revoked or replaced original binding remains historical evidence of what was requested. The new binding supplies current authority. The RPC does not issue a command or transfer the predecessor's authority to the new job.

The accepted outcomes are deliberately narrow:

- **Original successful receipt:** exact device/request identity, `pending:false`, state `completed`, matching original path and content byte count, `atomic:true`, `overwritten:true`, and no native error, failed execution or contradictory outcome.
- **Original no-effect receipt:** explicit `not_started`, or a completed native failure that explicitly reports `not_started`, with no contradictory success, atomic-write, overwritten or nonzero-byte evidence. Merely asserting `noEffect:true` is insufficient.
- **Never-dispatched preparation:** the locked original operation remains `prepared` under a terminal source job, with an empty receipt and `reconciliation:'never_dispatched'`. The execution protocol commits dispatch before calling the provider, so this case is established from durable state rather than a model assertion.

Pending, unknown, missing, mismatched and contradictory receipts retain the target lock. Receipt/evidence inputs must be bounded JSON objects; caller-supplied `verified:true` is rejected. On a confirmed outcome, the RPC changes only the original operation's state, receipt, reconciliation evidence and `reconciled_by_job_id`. It forces `verified:false`, retains the original IDs/arguments and does not modify the old job, ticket or control state. Compatible repeated reconciliation is idempotent; conflicting terminal state is refused.

After reconciliation, the current executor makes a complete fresh inspection and separate verification within the same claim, with at most two internal passes. Historical receipt completion cannot satisfy the new job's independent-read requirement or close its ticket.

## Local SQL qualification

The current branch passed **39 native PostgreSQL 17.6 qualification groups** against the observed support baseline and both migrations. These SQL fixtures use synthetic provider receipts to challenge authority and state transitions. The additional group reproduces and guards the active-source lock inversion: reconciliation rejects an active source before waiting for its operation row, then revalidates terminal source authority under the row lock. The separate full application suite passed 335 checks; 29 synthetic bridge guards, nine native migration-wrapper groups and an optimized production build also passed. Local qualification is separate from the successful hosted database release verified at `2026-12-03T01:28:42.154Z`, documented in the [database release evidence](SUPPORT_RECOVERY_DATABASE_RELEASE.json).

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
uncertain-effect locks, independent verification and post-readback revocation. The recovery cases additionally cover terminal-predecessor receipt reconciliation, exact target and runbook authority, stale-worker denial, original-operation preservation, idempotent reconciliation, never-dispatched preparation, pending/unknown outcomes and contradictory no-effect evidence.
These SQL checks do not substitute for deployed PostgREST/realtime or real-device QA. The separate `scripts/test-support-recovery-live.mjs` harness passed four live recovery boundaries against disposable PostgreSQL and the existing one-Mac fixture through an explicitly selected, test-only owner MCP bridge. Each case had one independently audited native write and fresh verification of the approved 50-byte contents. Scoped HTTP admission and the production HTTP adapter were outside that transport mode. See the [recovery qualification record](ATLAS_RECOVERY_RELEASE_2026-12-02.md) for receipts, audit coverage, source hashes and remaining hosted-release steps.

Reference documentation reviewed: Supabase
[database functions](https://supabase.com/docs/guides/database/functions),
[row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security),
[CLI changelog](https://supabase.com/changelog/supabase-cli-v3), and PostgreSQL
[row locking](https://www.postgresql.org/docs/17/sql-select.html).
