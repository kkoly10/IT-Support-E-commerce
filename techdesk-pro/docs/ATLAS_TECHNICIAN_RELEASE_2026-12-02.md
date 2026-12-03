# Atlas support and technician release — December 2, 2026

## Customer outcome

Atlas is a persistent support workspace. A general question stays a conversation; a clear support problem or explicit support action creates a real ticket in the same conversation. Saved messages and request identifiers survive reload and uncertain delivery. Customers can request a human, confirm that an issue works, or reopen the same ticket with Still broken. Public history is shared with their organization and Kocre support; internal notes and execution evidence remain staff-only.

The tester remains a lead. This release does not fabricate an agreement, payment, activation or customer device enrollment. Intake is available through activation; execution separately requires verified organization, exact device and authorized service or operator scope.

## Execution and supervision

The server persists work before acknowledging it. Supabase jobs and operation receipts preserve progress across worker interruption. A Vercel after-response nudge handles normal latency; the one-minute scheduled worker recovers eligible saved work independently of an open browser. Current leases and control fences are checked before tool dispatch and publication. Human takeover stops new AI work; uncertain effects retain their original operation identity for reconciliation.

Personal Commands now accepts a separate expiring Kocre service credential. Its qualification grant covers one Mac, basic health/inventory, and one isolated managed configuration fixture. It grants no shell, remote UI, enrollment, fleet administration, alternate targets or arbitrary file contents. The owner credential was not transferred. Native Full, Stop and Private controls remain authoritative.

The two bounded runbooks are `health_diagnostics` and `managed_file_restore`. Health observations do not resolve a fault. Automatic resolution of a managed-file restoration requires the exact approved path/content/hash and a separate fresh readback. Customer-confirmed and staff-recorded resolutions remain distinct supported paths. Model text cannot grant scope or substitute for execution evidence.

## Source and database

- Kocre implementation PR: <https://github.com/kkoly10/IT-Support-E-commerce/pull/44>
- Initial qualified preview source: `341e4509c318686174e76569c267028357cc824c`.
- Preview deployment: `dpl_6aUrA1k6bc5738pLbkko8pcbiDob`.
- Production runtime source: `d1a2ffd63a0c925bc961335a48bb6f5ea08f5a46`, deployment `dpl_6Ljxaa3oHP3dZ7tFzvsgj35rHmbo`. Vercel confirmed READY with permanent alias <https://kocreit.com> and no alias error. The production browser and scheduled-native checks below exercised this deployment.
- Follow-up display release: PR <https://github.com/kkoly10/IT-Support-E-commerce/pull/45>, reviewed source `a91440ff772741ea23c456bc6753f5e58de4e927`, production merge `eb8f4d1efebdbc75e1c48841f8f8275cfdee563c`, deployment `dpl_G4X5m795c7eH3adjmggeGJW6FbrZ`. Hosted preview and production builds passed, the permanent alias was verified READY, and no backend or database code changed.
- Personal Commands PR: <https://github.com/kkoly10/personal-commands/pull/159>.
- Reviewed PC source: `09b59ade849d3d78eaecde6d086d770b10765834`; production merge: `4c8fe0846e9e402f104846b35afeae16abf5321a`.
- PC production deployment: `dpl_BRuwjMrMJUss1upoVaugQLDouSKs`, permanent origin `https://personal-commands-connection.vercel.app`.
- Migration `20261202230516_support_technician_loop.sql` applied atomically with migration history. SHA-256: `f98cd090713ad9199b24d51740f38a6a209bccd95adb9b2ba583f37a89700cd6`.
- Hosted database readback confirmed all five new tables have RLS, all twelve privileged RPCs deny browser/anonymous execution and permit the service role, and the original seven tickets/seventeen messages were preserved. Stored migration content matches the reviewed source.

## Qualification evidence

| Boundary | Observed evidence |
| --- | --- |
| Application regressions | 269 checks passed before the final display corrections; the affected helper suite then passed 14/14, including both new regressions. These counts overlap. |
| Production build | Optimized Next.js build passed with build-only local Supabase configuration; hosted preview and production builds passed with actual project configuration. |
| Database | 27 native PostgreSQL 17.6 groups passed, including concurrent clients, RLS, transactional rollback, replay conflicts, stale leases, target changes, human takeover, uncertain effects and post-verification scope revocation. |
| Live model decisions | 13/13 synthetic OpenAI intent cases passed, including negated/conditional/deferred restoration, human requests, stale confirmation and prompt injection. |
| Hosted support APIs | 25 responses matched expectations. KIT-8 was created from the original conversation, safely replayed, handed to a human, resolved, reopened and resolved again. No stale AI reply appeared after takeover. |
| PC authorization source | 22 focused checks passed locally and independently; 13 HTTP cases passed on the native Mac using exact source hashes and synthetic transport. |
| PC production admission | 13/13 checks across 14 real HTTP requests passed. Exact target/tool/path/content scope and cross-principal request/receipt isolation held. The intentionally broken fixture remained unchanged after independent readback. |
| Existing owner access | Fresh owner MCP health succeeded after the scoped-service cloud deployment, with Full mode and Stop inactive. |
| Real hosted repair | KIT-9 automatically created from one chat message, one job/one attempt, five completed native operations including exactly one write, separate post-write verification and an additional independent owner read. Ticket resolved from the verified result in approximately 15 seconds. |
| Production customer UI | 10 visible desktop checks passed on kocreit.com using the existing lead QA session: saved history, general-question handling, promotion to KIT-12, human handoff, confirmation, same-ticket reopening, final resolution and reload persistence. The saved KIT-9 verified result and equal-timestamp display order were independently inspected. |
| Production scheduled execution | KIT-11 was inserted directly into the durable queue without a browser/HTTP nudge. Production GET /api/support/worker logs correlate to its model response IDs. After the contradictory QA scope narrative was corrected by immutable revoke-and-replace, a fresh scheduled job completed one attempt with exactly two read-only native operations, system.health and system.info. It recorded HEALTH_OBSERVED, verified:false, and waiting_on_client; staff subsequently closed the synthetic QA task with an explicit observation-only note. 17 evidence assertions passed. |

Evidence files: `SUPPORT_DATABASE_RELEASE.json`, `SUPPORT_SQL_CONTRACT.md`, `SUPPORT_LIVE_INTENT_QA.json`, `SUPPORT_HOSTED_HTTP_QA.json`, `PC_SERVICE_ADMISSION_QA.json`, `SUPPORT_HOSTED_REPAIR_QA.json`, `SUPPORT_HOSTED_REPAIR_OPERATIONS.json`, `SUPPORT_PRODUCTION_UI_QA.json`, and `SUPPORT_PRODUCTION_SCHEDULE_QA.json` in this directory. Six cropped customer-workspace screenshots are retained in `qa-support-ui/`.

One hosted check exposed a display inconsistency: a resolved ticket could retain an earlier human-queue summary. Customer progress now follows the authoritative resolved/closed ticket state while preserving actual human ownership and private job history.

The real repair also exposed equal transaction timestamps for the initial customer message and saved receipt. The display now places authored messages before system receipts only when timestamps tie, with deterministic ID ordering; earlier timestamps and pagination remain unchanged.

The production UI run found two further display inconsistencies: the Atlas heading/history retained the original general-question title after the actual ticket had a correct issue title, and human ownership took precedence over resolved status in history. A narrow display projection now prefers the linked ticket title and terminal ticket status while preserving stored history and human control. The affected helper suite passes 15/15; this includes the earlier 14 checks and is not an additional independent total. The original production screenshots remain a truthful record of the tested deployment.

The final production display retest passed all six read-only checks on source `eb8f4d1efebdbc75e1c48841f8f8275cfdee563c`: KIT-12 showed the actual Outlook issue title in both header and history, every visible status showed Resolved, and its complete prior conversation/receipt sequence remained intact. KIT-9 retained its verified repair receipt and correct message order. See `SUPPORT_PRODUCTION_DISPLAY_RETEST.json` and `qa-support-ui/kit12-corrected-title-and-status.jpg`. No additional message, ticket action or native command was requested during this display retest.

Final QA cleanup readback confirmed KIT-8, KIT-9, KIT-11 and KIT-12 resolved, zero queued/running/waiting-device jobs in those conversations, and zero unresolved mutations in the QA organization. The final production deployment's bounded error/fatal log query returned no matching records; this is a release-window observation, not a claim of exhaustive error coverage.

## Scheduled qualification and correction

The original QA binding already listed both health diagnostics and managed-file restoration, but its prose described only the file restoration. The model conservatively selected no runbook and handed KIT-11 to human review without native operations. This was a test-configuration contradiction, not missing backend credentials or a reason to bypass authorization.

The original immutable binding was revoked and replaced with explicit evidence covering both already-authorized runbooks. Database readback confirmed the same organization, device identities, runbook list, exact file configuration, approver and expiry. The Personal Commands service grant did not change. A staff return-to-AI action queued a fresh job on the same ticket; no worker endpoint was called manually.

Job `f1c950ad-2069-4247-8a96-8e9440c8faff` was queued at `2026-12-03T00:12:19.334074Z` and completed its observations at `2026-12-03T00:13:21.917037Z`. The production scheduled GET logged model response `resp_055b7da069af7d72016b10b41b8c7087d2802af09801834d2e`. Its separate health and inventory requests were `59fee82f-b526-414f-8967-005e41f526a1` and `c3d16500-0071-431e-b563-25e2141821f9`, both completed and non-mutating. The customer-facing system receipt explicitly says the checks do not establish that an issue was repaired. Staff then resolved the completed synthetic diagnostic task with that limitation recorded. The tester remained a lead with support_ready=false.

These timestamps are observed queue behavior, not a response-time promise. This check did not simulate a live crash after dispatch, lost response, reboot or fleet-wide recovery.

## Real hosted repair

The tester submitted `[QA hosted repair] Please restore the approved managed configuration to its expected contents.` through the deployed support API with the exact approved device selected. The application automatically created ticket **KIT-9**, ID `13f815ba-ae89-4d52-924b-8260c49fea71`, in conversation `74d9ffe5-302c-405d-b22b-df5d74170985`.

Job `24e8e793-a6ac-4206-8051-b4fe4386ca42` ran from `2026-12-02T23:59:12.579Z` to `2026-12-02T23:59:26.658Z`, using `gpt-6.2-sol`. The initial 49-byte broken fixture had SHA-256 `3d46b226741b20f37110574493d8dce93c102cd4c931dd9d772a40ee1ff38616`. The worker made one approved 50-byte write, request `4de55220-acaf-48ce-9675-3f3cee4c1b82`, then performed a separate read, request `80ec9ce7-202a-43ce-8225-1d789acd1c04`. Its exact expected bytes matched SHA-256 `e8c517ba8a01d21f7fbb07ed820a600efca2403231b59f5b52df239be9768f18`.

An additional independent owner-routed read, request `76a13fbb-98be-428a-99ae-7ea95128788d`, matched the same 50 bytes and hash. The byte content was independently decoded and validated, not inferred from the write receipt. The database recorded `MANAGED_FILE_RESTORED`, `verified: true`, one attempt, and the resolved ticket. This was hosted application execution; ChatGPT did not submit the healthy file write.

The recorded model usage for this job was 1,337 input tokens and 157 output tokens. At the evaluation's documented Sol rates in `OPENAI_LIVE_QA.json`, that model call is approximately $0.004244; this excludes hosting and is not an account-wide billing statement.

## Qualified scope and remaining work

This release establishes one closed-loop architecture with bounded capabilities. It does not certify fleet reliability, all OS/application repairs, reboot recovery, new-customer agent distribution, monitoring incident deduplication, generalized cloud administration or commercial service readiness. Those capabilities require their own real acceptance evidence. Retired Mesh/Tactical servers are not prerequisites.

The qualification grant expires at `2026-12-09T23:32:19Z`. Further devices or runbooks require explicit verified bindings and appropriate grants; the model cannot broaden them. Revocation and credential changes must account for unresolved operations before replay or replacement.

## Recovery

The previous Kocre production deployment is `dpl_HbuxSrwiEsbVtUTXUXTVj8omfPT1` at source `89f855ed82f0c929722743f3090935c783a3502d`. The previous PC production deployment is `dpl_4rt5cL5qHvhgi7pY9BRAZP8HQNu9` at source `84eac9157051fe5e2ec395cdc3abd8f686061935`. Application rollback can preserve the additive schema, history and saved jobs. The older Kocre source has no support-worker endpoint, so saved jobs require a compatible worker to be restored or explicitly drained before processing can continue. Disable/revoke the exact binding to stop new device work; reconcile an uncertain operation under its original request identity. Do not repeat a write merely because a response was lost.
