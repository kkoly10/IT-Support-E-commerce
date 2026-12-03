# Atlas interruption recovery — release qualification, December 2, 2026

## Status and scope

**All four live boundary cases passed and were independently audited.** Each case produced exactly one observed native fixture write, recovered or retained the actual receipt correctly, and ended with a fresh matching read. The additive migration `20261203003751_support_operation_reconciliation.sql` was applied and verified at **`2026-12-03T01:28:42.154Z`**. Application deployment was pending at that release checkpoint. Local application qualification and the hosted database release are separate from hosted application acceptance.

This extends the [December 2 released baseline](ATLAS_TECHNICIAN_RELEASE_2026-12-02.md). That baseline established persistent Atlas conversations, durable technician jobs, human handoff, scoped Personal Commands execution, independent verification, and one real approved managed-file repair. This extension addresses recovery when delivery or a worker stops after a native command has started, including a terminal predecessor that still holds an uncertain-operation lock.

The qualification uses one existing authorized QA Mac, PC device `944ba56a-aa36-4e55-90d5-e3c143c5f5d5`, and exactly `~/kocre-qa/managed-config.json`. Each staged write contains the same already-approved **50 bytes**, with SHA-256 `e8c517ba8a01d21f7fbb07ed820a600efca2403231b59f5b52df239be9768f18`. The fixture remains healthy; the test does not corrupt it to manufacture a repair.

The record is dated December 2 in America/New_York. Machine evidence timestamps below are UTC and therefore fall on December 3.

## What the extension changes

A current, authorized worker can inspect the genuine receipt of an uncertain mutating operation left by a distinct terminal job. The new `support_reconcile_operation` RPC rechecks the current lease and fence, human control, organization, exact PC target and managed-file authority. It validates the original immutable operation and original binding before releasing that historical lock.

Only a coherent successful original receipt, authoritative native no-effect evidence, or a database-proven preparation that never reached dispatch can release the lock. Pending, unknown, mismatched, contradictory or missing evidence remains uncertain. Reconciliation preserves the original operation/request identity, records `verified:false`, and does not change the predecessor's job, ticket or human-control decisions.

Successful predecessor reconciliation is followed by one complete fresh inspection within the **same claim**, with at most two internal executor passes. The fresh observation and independent verification are still required for resolution. An uncertain outcome at the fifth claimed attempt produces an explicit human handoff, without claiming another automatic retry.

The SQL qualification also reproduced and corrected a real `40P01` lock-order inversion. The updated RPC rejects an active source before waiting for its operation row, then revalidates the terminal source and immutable operation under the row lock. This avoids waiting for an active writer while holding the current binding lock; the native concurrent-transaction regression is included in the 39 qualification groups.

## Qualification layers

These are separate evidence sets; their counts must not be added into a single end-to-end total.

| Layer | Result | What it establishes |
| --- | --- | --- |
| Full application suite | 335 passing checks | Application behavior, including bounded same-claim recovery and truthful retry-limit handling. |
| Native SQL suite | 39 passing groups | Actual PostgreSQL transactions, role grants, lease/fence authority, exact scope, historical-operation reconciliation, contradictory evidence rejection and concurrent lock ordering. Provider receipts in these SQL fixtures are synthetic. |
| Test-only owner MCP bridge guards | 29 passing synthetic checks | Fixed-device/path/content guards, read-only preflight, one write per scenario, reservation binding, no ambiguous replay, and fail-closed receipt normalization. These checks dispatch no native commands. |
| Guarded release wrapper | 9 passing native PostgreSQL groups | Exact prior-history/source guard, atomic function-and-history installation, rollback on history failure, and refusal of duplicate or conflicting installation. |
| Optimized production build | Passed | The application compiles in the production build configuration. |
| Live lost-response boundary | Passed; independently audited | One actual native write, original receipt reconciliation and fresh verification. |
| Live child-crash boundary | Passed; independently audited | Actual SIGKILL, real lease expiry, higher fence, original receipt recovery and fresh verification. |
| Live verification-unavailable boundary | Passed; independently audited | Withheld verification left the ticket unresolved; a new fresh read later verified it without another write. |
| Live human-takeover boundary | Passed; independently audited | Preserved cancelled predecessor, refused stale publication, reconciled its receipt and verified within the new job’s first claim. |
| Hosted additive migration | Applied and verified at `2026-12-03T01:28:42.154Z` | Exact source/history, runtime function, invoker/grants and preserved prior state were read back. |
| Application rollout | Pending at that database release checkpoint | Compatible application deployment and hosted smoke verification are separate release stages. |

## Live transport and failure model

The live cases explicitly select `--owner-mcp-bridge`. The original scoped service credential could not be exported as usable plaintext from the available deployment environment; the harness did not extract hidden runtime credentials, fabricate a token or fall back inside application code.

A dedicated test helper relays a private file mailbox through the owner's authorized Personal Commands MCP connection. Production execution and job-store code run against a new disposable PostgreSQL 17.6 cluster for each case, loaded with the exact project baseline and both migrations. No production Supabase data or customer ticket is created or changed.

The helper accepts only the pinned Mac, five enumerated health/file tools, the exact fixture path and approved contents. It allows one write per scenario, only one in-flight request, stable native UUIDs and receipt lookups limited to issued identities. The supervising session reserves each exchange once and forwards the original MCP result. Raw envelopes are retained privately. Error, unknown and contradictory evidence cannot be upgraded to successful completion or no effect.

This mode **does not requalify scoped service-token admission or the production HTTP adapter**. It does not generate `/admin/call` evidence; those counts are explicitly null. It records bridge requests and actual MCP responses, with separate native endpoint audit and fresh independent owner readback.

Normal bridge-mode leases are 300 seconds and mailbox requests have a 120-second deadline. For the crash case, the still-authorized child shortens its lease to 15 seconds after the genuine native acknowledgement, then receives SIGKILL before recording completion. The parent must prove that a competing claim fails before expiry and succeeds only after real expiry.

These are command-boundary canaries with real native effects. They are not natural-language diagnosis tests, Vercel host-termination tests, endpoint reboots, Windows/fleet tests or proof of general application repair.

## Observed live results

### Lost response

Run `5b6129ec-f5f6-456d-b7b0-b0fc8e43fc8d` completed from `2026-12-03T01:04:51.179Z` to `2026-12-03T01:06:45.449Z`.

The test discarded delivery only after the real write completed. The durable operation was `unknown` before recovery. The executor queried the original request UUID, preserved its identity, performed a separate fresh file read and resolved the disposable local ticket. It did not submit a second write.

| Evidence | Value |
| --- | --- |
| Original native request | `632f0e42-4d3e-491b-a9b1-79d25e0bd946` |
| Original operation | `95c0fb0a-cd11-4452-b3e1-e3d626edebe7` |
| Independent executor verification request | `384e7376-5b8f-43f6-9e9f-1825c5aa96f0` |
| Separate owner readback request | `15d7df8d-e94d-4318-a6c0-13577c6efac9` |
| Bridge write requests / returned MCP results | 1 / 1 |
| Independently audited native fixture writes | Exactly 1 successful write; full scenario covered |
| Final disposable state | Ticket resolved; zero active jobs and zero unresolved mutations |
| File postcondition | 50 bytes; expected hash preserved |

The native audit recorded the exact operation ID at `2026-12-03T01:05:33.059Z`. Its retained window covered the full run. The separate owner readback also returned the expected 50 bytes and hash.

### Actual child crash

Run `e4f84faf-d30a-4575-a649-4b420ddfe68c` completed from `2026-12-03T01:10:55.636Z` to `2026-12-03T01:13:40.157Z`.

The real child terminated with `SIGKILL` after native acknowledgement and before completion was stored. The SQL operation remained `dispatched`. A competing claim was rejected before the real 15-second lease expired. Recovery reclaimed the same job with fence **1 → 2**, refused stale-worker completion recording, queried the original receipt and independently verified the file.

| Evidence | Value |
| --- | --- |
| Original native request | `0a6d989c-1331-489f-9c2c-22eef0737bae` |
| Original operation | `c2149d26-b836-4467-a205-b41e2caf53eb` |
| Independent executor verification request | `4f00f88a-6809-4373-9350-51862180753e` |
| Separate owner readback request | `af750877-05b6-4fe5-b417-084343442ddc` |
| Process termination | `SIGKILL`; no normal exit code |
| Early competing claim | Rejected before expiry |
| Lease fence | 1 before crash; 2 after recovery |
| Bridge write requests / returned MCP results | 1 / 1 |
| Independently audited native fixture writes | Exactly 1 successful write; full scenario covered |
| Final disposable state | Ticket resolved; zero active jobs and zero unresolved mutations |
| File postcondition | 50 bytes; expected hash preserved |

The native audit recorded the exact operation ID at `2026-12-03T01:11:41.199Z`. The audit window covered the full run, and the separate owner readback confirmed the expected hash.

### Verification unavailable

Run `78456e17-37d3-41e3-b9e6-03e48024e0a0` completed from `2026-12-03T01:14:38.673Z` to `2026-12-03T01:18:20.117Z`.

The real write completed, but the test blocked the independent verification transport. The first outcome was `PC_TRANSPORT_UNAVAILABLE`, `resolved:false`, with the local ticket still `open` and no verified operation. A later claim at fence 2 performed a new fresh read and resolved the ticket. The stored original successful receipt was sufficient; recovery made no additional receipt query and no additional write.

| Evidence | Value |
| --- | --- |
| Original native request | `dea27b06-d5cd-4120-a0d3-f7aae8f8af3a` |
| Original operation | `e09b14bd-9667-4283-a1b4-e0e82676770c` |
| Blocked verification request | `0597812d-fe13-4d3d-8ff6-a4fa7bed0888` |
| Successful fresh verification request | `2a864503-a6c1-499a-b331-134b1f62b55e` |
| Separate owner readback request | `70ad7093-b3a1-47b5-a995-f8b5f1ac6c9b` |
| First result | Unresolved; ticket open; verification transport unavailable |
| Bridge write requests / returned MCP results | 1 / 1 |
| Additional receipt queries | 0; the original completed receipt was already durable |
| Independently audited native fixture writes | Exactly 1 successful write; full scenario covered |
| Final disposable state | Ticket resolved; zero active jobs and zero unresolved mutations |
| File postcondition | 50 bytes; expected hash preserved |

The native audit recorded the exact operation ID at `2026-12-03T01:15:48.385Z`. A full-run audit window and separate owner readback corroborated the single write and final file hash.

### Human takeover and return to AI

Run `4d321d40-f9f9-42bd-88b9-46bb2abbae20` completed from `2026-12-03T01:18:46.785Z` to `2026-12-03T01:23:28.930Z`.

After the real write's response was discarded, the operation remained `unknown`. A real SQL takeover changed control to human and cancelled the original job. Its stale attempt to publish resolution was rejected. Returning control to AI created a distinct job, which reconciled the original receipt and made a complete fresh inspection within its first claim. The outcome was `MANAGED_FILE_ALREADY_CORRECT`; no new write was needed. The original job remained `cancelled`.

| Evidence | Value |
| --- | --- |
| Original native request | `c1bcca30-ef1d-4345-b7f6-e3a755e2791a` |
| Original operation | `d65edf29-980f-4fa5-b5d8-70a9b6c9788d` |
| Preserved cancelled job | `9aca334f-2572-495f-a640-9b3d2b3bb7e6` |
| New recovering job | `784fac07-ecbd-40ad-8517-cfe797a6c0dc` |
| Independent executor verification request | `246b4c52-c639-463d-9962-86f928353491` |
| Separate owner readback request | `cfdce675-e141-423b-8c92-cd15d85c851f` |
| Stale publication | Rejected; no stale success message stored |
| New job’s claim count | 1; receipt reconciliation and fresh inspection completed within that claim |
| Bridge write requests / returned MCP results | 1 / 1 |
| Independently audited native fixture writes | Exactly 1 successful write; full scenario covered |
| Final disposable state | New job verified/resolved; predecessor cancelled; zero active jobs or unresolved mutations |
| File postcondition | 50 bytes; expected hash preserved |

The native audit recorded the original operation ID at `2026-12-03T01:20:45.057Z`. Its window covered the full run. A separate owner readback confirmed the expected bytes and hash.

Across the four scenarios, the independent endpoint audits observed **four fixture writes total: exactly one per case**. All four final owner readbacks matched. This is the observed execution evidence for these bounded cases, not an unlimited at-most-once guarantee across every device, outage duration or future operation.

## Source and evidence provenance

The compact [sanitized evidence bundle](SUPPORT_RECOVERY_LIVE_QA.json) records all four run IDs, exact operation/request/job UUIDs, source hashes, fresh verification results, native audit windows/counts, separate owner readbacks and qualification boundaries. It omits raw catalogs, credentials, file content and unrelated audit entries.

The live reports record the checkout base commit `10b8556c30f855e2ad69e675cfb35aebfac4193c` plus the exact working-tree source hashes below. The base commit alone does not identify the unreleased changes.

| Source | SHA-256 |
| --- | --- |
| `scripts/test-support-recovery-live.mjs` | `2b21e94bb59540b8ba4993ff83d28e7a01b319d28c9a8911503a342b113efbc9` |
| `scripts/test-support-owner-mcp-bridge.mjs` | `59519517325d529f23520dab21eabcada80dae196c0462663f06bf2752cdf2f2` |
| `scripts/test-support-owner-mcp-bridge-guards.mjs` | `a209d7f45f78f67da6ba4c309cc1654b6713aadfa0d6b30c7cc1972699ca7de5` |
| `lib/support/worker.js` | `5ef0e9abe9534841e16e5bcf1a60601882fed5d94a57e621ce7350690cdd2589` |
| `lib/technician/execution.js` | `941dab6988664ed146bc20bb72c889461310c93e1c3dbd2b4218139b5f25a8b0` |
| `lib/support/job-store.js` | `becd1d44ecdfa47cef689eccd09808983b93032993d11728b37c79a1e1f027fb` |
| `lib/technician/personal-commands.js` (unchanged; outside owner-mode transport qualification) | `76d4ea7147f95bd05a102556469449f41b3cc7f9190f05d2ef422966967425fd` |
| `tests/sql/support-baseline.sql` | `5f2df1d30c38647b12e4efaf5eb378548fddf77949b9d8aa91d6b0a7caaa8e47` |
| Original SQL migration | `f98cd090713ad9199b24d51740f38a6a209bccd95adb9b2ba583f37a89700cd6` |
| New SQL migration | `62ef03bd79a5285c1b1f793577dabcba1fe996f98de3b531685a66a5626827e5` |

Private run evidence is retained under `~/kocre-qa/`. Each run prefix has a `-report.json`, `-transport.jsonl`, `-independent-audit.json`, and its owner-MCP mailbox. The report documents normalized receipts and SQL results; the independent audit sidecar supplies the native execution count and separate owner readback. Raw provider payloads and unrelated device details remain in that private evidence. The sanitized repository bundle deliberately retains the synthetic QA job, operation and request UUIDs needed to correlate the documented results.

## Guarded hosted database release

The CLI-created source migration is `20261203003751_support_operation_reconciliation.sql`, 8,811 bytes with the hash above. The original `20261202230516_support_technician_loop.sql` is already hosted and tracked.

A standard migration dry run was blocked by nine existing June history entries without corresponding local files. No migration history was rewritten to bypass that mismatch. The reviewed route used an explicitly project-pinned, guarded transaction that verified the exact prior migration source/history, created the service-only invoker function and inserted its exact source history atomically.

The wrapper `~/kocre-qa/interruption-recovery-release-20261202.sql` is 21,263 bytes, SHA-256 `d152ae4ffa908351b2758d5208ea0509c666412957d54f7ce9d423aa2f023e3f`. The [sanitized wrapper qualification](SUPPORT_RECOVERY_MIGRATION_QA.json) records nine native tests that establish refusal on missing/wrong/modified prior history, wrong cardinality, preexisting version or function overload; rollback if history insertion fails; exact atomic success; and refusal of duplicate application. Two unrelated history sentinels were preserved.

The [hosted database release evidence](SUPPORT_RECOVERY_DATABASE_RELEASE.json) records successful application to project `ibmdgjfhuxlxmyejqqdx` and independent readback at `2026-12-03T01:28:42.154Z`:

- Stored migration source: exactly 8,811 bytes, SHA-256 `62ef03bd79a5285c1b1f793577dabcba1fe996f98de3b531685a66a5626827e5`.
- Installed function body: SHA-256 `848179aa02fd6e9af05fc77c20fd27f72f02fe5c99690166165d6506de7b2177`; `SECURITY INVOKER`, empty search path, execution denied to `PUBLIC`, `anon` and `authenticated`, and allowed to `service_role`.
- Prior migration source hash unchanged; zero active jobs and zero unresolved mutations before and after application.
- All 67 existing security-advisor findings retained the exact same before/after snapshot hash. This migration did not remediate those existing findings.
- A PostgREST schema reload was requested. Hosted application smoke verification is a separate release stage.

**Release-stage checkpoint:** the database migration was applied and verified; compatible application deployment and hosted smoke verification were pending at that timestamp. Subsequent application rollout is recorded separately. This evidence does not expand customer enrollment, fleet execution, real-application repair or monitoring acceptance.
