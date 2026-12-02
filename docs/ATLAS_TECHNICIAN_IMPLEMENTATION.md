# Atlas and the AI Technician — implementation contract

Status: implementation and adversarial qualification in progress, 2026-12-02.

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

Required RPCs (agent may refine internals while preserving semantics): `support_submit_message`, `support_create_ticket`, `support_action`, `support_ensure_conversation`, `support_claim_job`, `support_checkpoint_job`, `support_finish_job`, `support_begin_operation`, `support_record_operation`. All job writes and publication require current unexpired lease owner plus fencing generation. Control changes invalidate running worker publication/effect authority. Already-started effects require reconciliation, not a false cancellation claim.

Root implements HTTP/server orchestration against the SQL contract agreed with the schema owner. The SQL owner publishes exact argument/return shapes before dependent code is finalized.

## Worker and action policy

The intake transaction persists a job before acknowledging. A server after-response nudge handles normal latency; an authenticated scheduled drain recovers abandoned queued/leased work independently of an open browser. Model output chooses from explicit intents and qualified runbooks; it does not grant authority, author arbitrary commands, or mark work resolved.

Fresh service and device scope are checked before any endpoint dispatch. An operator may record a specific legacy/internal support scope with evidence; this does not alter payment, agreement, or activation facts. Customer names, hostnames, and editable device fields do not establish provider identity.

The gateway pins a configured HTTPS PC hub, uses an intentionally configured server credential, checks current fence/control/authority immediately before dispatch, persists operation identity first, and reconciles uncertain results with the original request UUID. Stop/private mode/native refusal remains authoritative. There is no fallback to another device or transport.

Start with bounded diagnostic runbooks and an explicitly scoped managed-file restoration runbook suitable for an independently verified configuration repair. Paths, expected content/hash, and allowed changes are operator-owned runbook configuration, never arbitrary customer/model arguments. A successful command alone does not resolve a ticket. A fresh independent readback must establish the requested postcondition; otherwise publish the actual blocker and hand off.

## Lifecycle and human supervision

Keep existing ticket states. Fine work states belong to jobs. A waiting-customer reply resumes work. `still_broken` reopens the same issue, including closed tickets; gratitude alone does not reopen. Explicit customer `confirm_working` resolves with customer-reported evidence. Human request/takeover stops new AI actions and appears in the existing staff queue. Returning to AI is explicit and uses fresh context.

Saved/queued receipts are `system` messages. Pre-promotion AI answers do not satisfy a later ticket's first-response SLA. Public replies contain only grounded progress/outcomes; raw tool/model evidence is private.

## Release gates

Verify actual PostgreSQL transactions/RLS, concurrent request dedupe, stale lease rejection, private-note isolation, target binding, scope revocation, takeover, uncertain-dispatch recovery, independent verification failure, reload/retry persistence, lead intake with execution hold, and one real authorized closed-loop fixture. Review preview and production results separately. Do not count design, mock tests, or tool registration as installed acceptance.
