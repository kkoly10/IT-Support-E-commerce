# Customer computers — release qualification, December 2, 2026

## Release checkpoint

**The customer/staff enrollment implementation, 13 browser checks and optimized build passed. The guarded production migration was applied at `2026-12-03T05:03:34.172Z`, and the existing QA Mac was adopted and verified at `2026-12-03T05:07:40.766Z`.** Application rollout is pending at this source checkpoint; the pull request's final rollout record identifies the deployed commit and permanent-domain smoke results.

The source baseline is Kocre main `3321a9041fa279f6ba2d92774f1b5038639af933` (PR #46); the working branch is `feat/customer-device-enrollment`. Work started December 2 in America/New_York and continued after midnight. Event timestamps in this record use UTC. The [sanitized evidence bundle](COMPUTER_ENROLLMENT_QA.json) contains actual browser, hosted database and live-adoption observations plus source hashes.

## Delivered product scope

The new **Computers** page lets an authenticated customer request setup, see verified connection/support status, open a support request for a specific computer, and disconnect Kocre access. The staff page registers an internal test or an eligible commercial setup request, adopts an existing Kocre device record when appropriate, and verifies its exact Personal Commands identity through the backend's restricted connection. Navigation and onboarding now lead to that workflow. Sources: [customer page](../app/portal/computers/page.js), [staff page](../app/admin/computers/page.js), [API](../lib/computers-api.js), [presentation/eligibility](../lib/computer-enrollment.js), [ticket target selection](../app/portal/tickets/new/page.js).

Setup is explicitly **assisted**. Registration saves a setup request; it does not install software. This release does not provide a public signed Kocre installer, issue PC enrollment invitations, qualify a fresh-machine installation, create an embedded remote desktop, or broaden the technician's supported repairs. The UI explains that the self-service installer is not yet available.

This follows the [primary MSP architecture](../../docs/AI-NATIVE-MSP-PRIMARY-VISION.md): one customer/device context feeds the existing durable support workflow. The owner's [remote-control architecture exploration](https://chatgpt.com/library?file_id=libfile_fde3_f-d9d6a845291c8191b89bd8d8677204b8_e62ac19e3db08191b5ddc44961e494bf&account_id=personal) describes the intended later portal → branded installer → verified endpoint journey. Its installer, transport and Guacamole alternatives remain design/qualification work; this release completes the registration and exact-device mapping slice.

## Authority and identity contract

Registration progresses through `requested → verified → revoked`. The private `computer_enrollments` record is separate from `support_device_bindings`, which continues to control actual technician execution. Accepted, onboarding and active service orders may request setup, avoiding an activation cycle where a computer must already be enrolled before its installer becomes accessible. Normal execution still requires the original active-service authority. Internal operator enrollment remains staff-only with recorded evidence. Sources: [migration](../supabase/migrations/20261203043755_customer_computer_enrollment.sql), [existing execution checks](../supabase/migrations/20261202230516_support_technician_loop.sql), [activation requirements](../lib/client-activation.js).

The API verifies the signed-in user/profile identity, confirmed email, organization and route role. Staff verification requires the exact restricted-inventory PC UUID, matching platform, online state, `DEVICE_ANNOUNCEMENT` catalog and the required diagnostic capabilities. It dispatches no endpoint commands. Hostname is optional observed metadata; a missing hostname is retained as missing evidence, not manufactured from a label.

Database rules serialize request identities, pending-request limits and competing endpoint assignments. A current PC target cannot belong to conflicting Kocre devices/organizations across enrollment and execution bindings. Identity and history remain immutable; a disconnected enrollment cannot silently acquire a new execution binding. Browser roles cannot write the enrollment table or legacy device fields. Customer responses omit provider UUIDs, private scope evidence, raw catalogs, credentials and runbook contents.

Disconnect atomically revokes the enrollment and its active Kocre execution bindings. It leaves the independent owner's PC connection and historical jobs/operation receipts intact. It prevents future authorized Kocre work; an OS action already dispatched may still finish. The existing operation-reconciliation rules remain responsible for uncertain outcomes.

## Verified real customer simulation

The trial uses an **existing real computer in an internal customer workspace**, rather than pretending a fresh installation occurred.

| Target | Verified value |
| --- | --- |
| Workspace | `Comlan Test Co`; existing `lead` status and `support_ready=false` preserved |
| Portal name | `QA Mac - customer simulation` |
| Enrollment | `1f8d9a55-7bdf-4cc7-87e6-2d45692c18e0`, `verified`, `operator` basis |
| Existing Kocre device | `04563824-cbaf-4630-bdec-9baef3c1a4e8` |
| Existing PC Mac | `944ba56a-aa36-4e55-90d5-e3c143c5f5d5` |
| Existing qualified binding | `d6861af7-b6d2-43f5-bcf7-59444bde7d95` |
| Enrollment action | Documented operator adoption of the exact existing record/identity through service-only database RPCs |
| Qualified technician work | `health_diagnostics` and the one approved `managed_file_restore` fixture |
| Current restricted PC grant expiry | `2026-12-09T23:32:19Z` |

The adoption transaction asserted that the entire organization record and existing execution binding remained unchanged. It reused the endpoint identity and installed runtime. The existing managed-file scope remains the approved 50-byte `~/kocre-qa/managed-config.json` fixture; enrollment grants no arbitrary shell, GUI, alternate-file or fleet authority. Previous qualification is recorded in the [technician release](ATLAS_TECHNICIAN_RELEASE_2026-12-02.md) and [interruption-recovery release](ATLAS_RECOVERY_RELEASE_2026-12-02.md). This release does not extend the grant's expiry.

The live verification used a fresh owner-MCP operator observation of the exact Mac's online `DEVICE_ANNOUNCEMENT` identity, followed within 30 seconds by the service-only RPC. It was an assisted operator path, not a fresh installer trial or an authenticated hosted-browser test. The first CLI attempt with no explicitly selected database role was refused before creating a row. Readback confirmed zero enrollment rows and the original active binding; existing `postgres` membership explicitly permitted `SET ROLE service_role`, which was selected transaction-locally for the successful RPC. No role membership or access policy was changed to perform adoption.

## Qualification and remaining gates

Counts describe separate layers and must not be added into an end-to-end total.

| Layer | Checkpoint result | Evidence / acceptance boundary |
| --- | --- | --- |
| Application suite | **355 passing tests**, including **20 focused computers API tests** | [API tests](../tests/computers-api.test.mjs); auth/tenant boundaries, private-data exclusion, precise provider proof, readiness, replay and post-commit recovery |
| Native PostgreSQL | **25 passing groups**, PostgreSQL 17.6 | [SQL runner](../scripts/test-computer-enrollment-sql.mjs); disposable localhost cluster, observed schema baseline, ACLs, lifecycle, idempotency and real concurrent transactions |
| Release transaction | **7 passing native PostgreSQL groups** | [Guarded generator](../scripts/prepare-computer-enrollment-release.mjs); exact prior history, idle-work refusal, complete rollback, exact-source history commit and repeat refusal |
| Browser acceptance | **13 passing groups**, completed `2026-12-03T05:08:46.859Z` | [UI harness](../scripts/test-computer-enrollment-ui.mjs); synthetic accounts/APIs, no production requests, 2 registration writes, 1 ticket write, 0 direct database writes and 0 runtime errors |
| Optimized application build | **Passed after final mobile correction** | Next.js 16.1.6, synthetic build-only Supabase values, no production credentials required |
| Hosted additive migration | **Applied and independently verified** | Exact source/history committed together; invoker RPCs with empty search path and service-only execute; authenticated device reads retained, browser writes denied |
| Real QA adoption | **Passed assisted operator path** | Actual existing Mac identity, organization and binding verified; see boundary above. Authenticated hosted-browser adoption was not exercised |
| Application rollout | **Pending at this source checkpoint** | Final PR record must verify reviewed commit, successful deployment, permanent-domain source match and unauthenticated API/page protection |

Reviewed migration SHA-256: `0818b1ff7d9c92edc5a07a4262c8490d0100284260d0f54e0a5cb45652171bf8`. Hosted migration history already contains unrelated entries absent from the checkout; do not repair/rewrite that history or use a blanket migration replay. Follow the prior explicitly scoped additive-release process.

Applied wrapper SHA-256: `f602f007de0dcc79e622a2f0450f9c72ddbd4e2a97bce87c1057ca46613deacf` (43,611 bytes). Production readback at `2026-12-03T05:04:17.389Z` found zero active jobs or unresolved mutating operations. Security advisors changed from 67 existing findings to 66: one anonymous GraphQL device-table exposure was removed, with zero added findings. The remaining pre-existing findings were not represented as resolved.

## Defects resolved during review

- Replaced an organization `FOR UPDATE` lock with an organization advisory lock plus compatible `FOR SHARE` locks, eliminating the registration-versus-binding foreign-key lock inversion. A native concurrent-transaction test covers the original ordering risk.
- Aligned pending status on `requested`, and allowed a genuinely absent scoped-provider hostname without weakening UUID/platform proof.
- Kept post-commit inventory/publication failure uncertain, so retry uses the original registration UUID and cannot create a second computer merely because the response failed.
- Preserved the exact pending registration across reload, scoped to authenticated viewer and organization; customer and staff browser replay checks passed.
- Preserved a saved general ticket's explicit null device during retry, even when a later URL selects a computer.
- Derived connection and support readiness from server-owned enrollment, exact current binding, current approver role, scope expiry, organization/order state and provider observation rather than legacy customer-editable flags.
- Separated labels from select options and restored textarea content, so accessible field names remain stable during verification and interrupted-request recovery.
- Corrected the staff sidebar covering phone content. The final browser checks verify actual hit-tested visibility, keyboard/backdrop/navigation closure and desktop placement, rather than relying only on horizontal overflow.

## Next qualification

After the real adoption passes, use one existing ticket and one approved computer to compare PC-native GUI control with Guacamole for the same independently verified task, including human takeover of the same desktop and cross-route Stop/Private enforcement. No Guacamole broker or GUI authorization is implemented by this release. A public customer download subsequently needs tenant-bound invitation issuance/consumption, recoverable enrollment, signed artifacts and fresh-machine install/update/uninstall acceptance through the shared PC runtime.
