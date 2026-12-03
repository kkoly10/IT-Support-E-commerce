# Atlas and the AI Technician — implementation contract

**Released baseline:** the December 2, 2026 Atlas support and technician implementation is deployed, with real qualification limited to one approved QA Mac, health observations and one exact managed-file restoration. The [release record](../techdesk-pro/docs/ATLAS_TECHNICIAN_RELEASE_2026-12-02.md) records the deployed source, database migration and live evidence.

**Recovery extension — database release checkpoint:** receipt-only reconciliation of a terminal predecessor's operation, a fresh inspection within the current claim, and truthful handoff when automatic device recovery exhausts its attempts. Qualification passed 335 application checks, 39 native PostgreSQL groups, 29 synthetic bridge guard checks, nine guarded migration-wrapper groups and an optimized production build. Four live boundary cases passed using a test-only owner MCP connection to the same approved Mac, each corroborated by one native write and independent readback. The additive migration was applied and verified at `2026-12-03T01:28:42.154Z`; application deployment was pending at that checkpoint. The [database release evidence](../techdesk-pro/docs/SUPPORT_RECOVERY_DATABASE_RELEASE.json) records the installed function, grants and exact source history. The [recovery record](../techdesk-pro/docs/ATLAS_RECOVERY_RELEASE_2026-12-02.md) preserves source hashes and the distinction between these results, scoped HTTP admission and hosted acceptance.

## Product decisions

The primary vision remains one human-supervised, closed-loop technician. Atlas is its customer front door; it is not a privileged shell. Personal Commands is the endpoint provider. Retired Mesh/Tactical assumptions are not deployment prerequisites.

The backend uses `KOCRE_PC_ORIGIN` and a separate `KOCRE_PC_SERVICE_TOKEN`. The hub checks a hashed, expiring service grant against exact devices, native tools, arguments and command receipts. Kocre never accepts the fleet owner credential. The initial real qualification grant is limited to one Mac and one isolated configuration fixture; it grants no shell, remote UI, device administration or enrollment authority.

Each conversation represents one issue. Conversations and public ticket messages are shared with the customer's organization and Kocre support from the start; the composer states this. Internal notes and execution evidence remain staff-only. A new issue starts a new conversation.

Use one canonical `ticket_messages` stream. Add `conversation_id`, allow a null `ticket_id` only with a valid conversation, and enforce exact conversation/ticket/organization consistency in the database. Promotion preserves existing message IDs and chronology. Legacy ticket URLs and the alternate intake form remain supported. General questions do not require tickets; explicit requests always create one even if the model is unavailable. Intake/history are available in every customer lifecycle state. Execution requires separately verified scope and target authority.

## HTTP contract

All IDs are UUIDs unless indicated. Identity, organization, message role, authority, and history come from the authenticated server context. All writes require a stable request UUID; exact retries return the saved result, changed payloads conflict.

`POST /api/support/messages`

```json
{"conversationId":null,"ticketId":null,"clientMessageId":"uuid","message":"My email is broken","requestedAction":null,"deviceId":null}
```

`POST /api/support/tickets`

```json
{"requestId":"uuid","title":"Email disconnected","description":"Details","category":"helpdesk","priority":"medium","platform":null,"deviceId":null}
```

`GET /api/support/conversations` returns `{conversations: [...]}` ordered by latest activity. `GET /api/support/conversations/:id` returns the snapshot below plus `messages`, `devices`, and `availableActions`. `GET /api/support/tickets/:id` returns the same snapshot for a legacy ticket, lazily linking it if necessary. Message pagination uses `before` (timestamp plus UUID cursor); the first page contains the latest 100 public messages.

`POST /api/support/conversations/:id/actions`

```json
{"requestId":"uuid","expectedRevision":3,"action":"request_support"}
```

Customer actions: `request_support`, `request_human`, `still_broken`, `confirm_working`, `retry_assistant`. Staff actions additionally include `takeover`, `return_to_ai`. A staff reply uses `POST /api/support/messages` with `internalNote` boolean; server verifies admin and takes over before a public reply. Customers cannot choose internal visibility or sender role.

Common response/snapshot:

```json
{
  "accepted":true,
  "conversation":{"id":"uuid","title":"Email disconnected","ticketId":null,"controlMode":"ai","revision":1,"updatedAt":"timestamp"},
  "acceptedMessage":{"id":"uuid","clientMessageId":"uuid","senderType":"client","body":"My email is broken","createdAt":"timestamp","isInternalNote":false},
  "ticket":{"id":"uuid","ticketNumber":123,"status":"open","title":"Email disconnected"},
  "work":{"state":"queued","phase":"intake","customerSummary":"Your message is saved."},
  "messages":[],
  "devices":[],
  "availableActions":["request_support","request_human"]
}
```

Nullable `ticket` and `work` are allowed. Read snapshots contain `accepted: true` for simple compatibility; only mutation acknowledgments include `acceptedMessage`. Messages use the same camelCase fields above; admin snapshots may include internal notes, customer snapshots never do. Do not retry original message delivery because assistant processing is delayed.

## Durable data boundary

Service-only, security-invoker RPCs explicitly recheck the verified actor. Public/anon/authenticated cannot execute privileged RPCs. Server-owned tables have RLS, explicit grants, and no customer write policies.

- `support_conversations`: organization, creator, optional unique ticket, title, `control_mode` (`ai`/`human`), revision, optional selected Kocre device, support-start timestamp, timestamps.
- `support_requests`: actor/request UUID uniqueness, canonical JSON payload, durable response. Changed-payload replay is an error.
- `technician_jobs`: conversation/org/ticket, unique trigger key, state/phase, checkpoint, result, eligible time, attempts, lease owner/expiry/fence, timestamps. One running job per conversation. Queued work survives web/worker exit.
- `technician_operations`: job/step uniqueness, immutable tool/args/target, stable PC request UUID, receipt/evidence, effect state. Uncertain mutating operations retain the device coordination lock until reconciled.
- `support_device_bindings`: server-owned mapping from Kocre device to PC device, explicit approved runbooks and scope evidence, approver, expiry/revocation. Existing customer-editable device approval flags confer no authority.

The released privileged RPCs cover intake, legacy enqueue, claims, checkpoints, promotion, completion, execution authority and operation receipts. The exact signatures are in the [SQL contract](../techdesk-pro/docs/SUPPORT_SQL_CONTRACT.md). The recovery extension adds `support_reconcile_operation` through migration `20261203003751_support_operation_reconciliation.sql`; hosted database readback verified that RPC and its exact source history at `2026-12-03T01:28:42.154Z`. All job writes and publication require the current unexpired lease owner and fencing generation. Control changes invalidate running worker publication and effect authority. Already-started effects retain their identities until their actual outcomes are reconciled.

HTTP/server orchestration follows the SQL contract. Applying a migration and deploying compatible application code are separate release steps; local source and test results do not establish hosted availability.

## Worker and action policy

The intake transaction persists a job before acknowledging. A server after-response nudge handles normal latency; an authenticated scheduled drain recovers abandoned queued/leased work independently of an open browser. Model output chooses from explicit intents and qualified runbooks; it does not grant authority, author arbitrary commands, or mark work resolved.

Fresh service and device scope are checked before any endpoint dispatch. An operator may record a specific legacy/internal support scope with evidence; this does not alter payment, agreement, or activation facts. Customer names, hostnames, and editable device fields do not establish provider identity.

The gateway pins a configured HTTPS PC hub, uses an intentionally configured server credential, checks current fence/control/authority immediately before dispatch, persists operation identity first, and reconciles uncertain results with the original request UUID. Stop/private mode/native refusal remains authoritative. There is no fallback to another device or transport.

The released runbooks are `health_diagnostics` and `managed_file_restore`, with the latter requiring explicit scope for an independently verified configuration repair. Paths, expected content/hash, and allowed changes are operator-owned runbook configuration, never arbitrary customer/model arguments. A successful command alone does not resolve a ticket. A fresh independent readback must establish the requested postcondition; otherwise publish the actual blocker and hand off.

### Receipt recovery extension — qualified source and applied database migration

A new authorized worker can encounter a target lock left by a cancelled, human-owned, succeeded or failed predecessor. The extension reads the original Personal Commands receipt under its saved request UUID. It does not resubmit that operation, revive the old job or inherit its authority. A dedicated SQL RPC rechecks the current lease, organization, exact PC target and managed-file scope, then validates the original immutable operation and terminal source job.

Only a confirmed successful original write, an authoritative no-effect receipt, or a database-proven prepared operation that was never dispatched can release that old lock. Pending, missing, mismatched, contradictory and unknown outcomes keep it. Receipt reconciliation records `verified:false`; it cannot resolve a ticket or substitute for current observation. The old job, ticket history and human-control decisions remain unchanged.

After successful predecessor reconciliation, the executor repeats its complete fresh inspection within the **same claimed job**, with at most two internal passes. It then independently verifies the requested state before any resolution. This fresh pass does not consume another queue claim or extend the retry limit.

Pending device outcomes and offline/busy states can retry after 30 seconds while the job has fewer than five claimed attempts. If the fifth attempt still cannot establish an outcome, the worker publishes an explicit human-handoff message and retains any uncertain operation for reconciliation. It does not tell the customer that another automatic retry is scheduled. Unexpected worker exceptions use a separate, shorter path: retries while the attempt count is below three, followed by human handling for a linked ticket or a failed conversation response. Lost leases cannot publish either path.

## Lifecycle and human supervision

Keep existing ticket states. Fine work states belong to jobs. A waiting-customer reply resumes work. `still_broken` reopens the same issue, including closed tickets; gratitude alone does not reopen. Explicit customer `confirm_working` resolves with customer-reported evidence. Human request/takeover stops new AI actions and appears in the existing staff queue. Returning to AI is explicit and uses fresh context.

Saved/queued receipts are `system` messages. Pre-promotion AI answers do not satisfy a later ticket's first-response SLA. Public replies contain only grounded progress/outcomes; raw tool/model evidence is private.

## Release gates

The released baseline has recorded database, API, model, desktop UI, scheduled-health and real managed-file repair evidence. The current recovery extension has passed four live boundary cases: loss of delivery after a real native write, an actual child SIGKILL before completion recording, unavailable verification followed by a fresh read, and takeover/return to AI followed by predecessor receipt recovery. Each used the same approved 50-byte contents and exactly one independently audited native write. The test-only owner MCP bridge and disposable PostgreSQL qualify these recovery boundaries; they do not requalify scoped HTTP admission, natural-language diagnosis, endpoint reboot or Vercel host termination. Hosted migration, grant and history readback passed at `2026-12-03T01:28:42.154Z`. Compatible application deployment and hosted smoke verification were pending at that checkpoint and are recorded as separate release stages.

Continue checking actual PostgreSQL transactions/RLS, concurrent request deduplication, stale lease rejection, private-note isolation, target binding, scope revocation, takeover, uncertain-effect recovery, independent verification failure, reload/retry persistence and lead intake with execution holds. Review local, preview and production results separately. Do not count design, synthetic native receipts, tool registration or a command exit code as installed acceptance.
