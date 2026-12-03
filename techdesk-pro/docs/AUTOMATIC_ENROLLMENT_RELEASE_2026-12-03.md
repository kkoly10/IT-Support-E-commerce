# Automatic customer enrollment — December 3, 2026

## Released scope and evidence

Organization-bound customer enrollment and the dedicated Personal Commands integration are released. Both guarded hosted migrations committed, both canonical deployments were observed READY, and the hosted internal customer completed setup, endpoint identity recovery, a finite operator grant, real native diagnostics, online verification, the actual Atlas-to-worker health workflow and customer-mediated disconnection. A separate negative check confirmed that revoked access could not discover capabilities or enqueue a new health request while prior receipts remained available.

| Component | Released source | Canonical deployment |
| --- | --- | --- |
| Kocre portal and technician | [`41b3cbb794bc3a8628880cd83e7032093283cce4`](https://github.com/kkoly10/IT-Support-E-commerce/commit/41b3cbb794bc3a8628880cd83e7032093283cce4), [PR 51](https://github.com/kkoly10/IT-Support-E-commerce/pull/51) | `dpl_5YLYLWrGXn6ytoe4BpXKkj6ZjRMa` — READY at [kocreit.com](https://kocreit.com) |
| Personal Commands hub | [`8be1a6c910e35e6c8ba936896a43eb07eb6bc61b`](https://github.com/kkoly10/personal-commands/commit/8be1a6c910e35e6c8ba936896a43eb07eb6bc61b), [PR 160](https://github.com/kkoly10/personal-commands/pull/160) | `dpl_95TMiedAKMPFRK6UcxyYL8jCePmp` — READY at [the canonical hub](https://personal-commands-connection.vercel.app) |

The [hosted evidence](AUTOMATIC_ENROLLMENT_HOSTED_2026-12-03.json) records exact deployment IDs, identities and receipts. [AUTOMATIC_ENROLLMENT_QA.json](AUTOMATIC_ENROLLMENT_QA.json) keeps the validation gates separate. The [database release receipts](AUTOMATIC_ENROLLMENT_DATABASE_RELEASE.json) are a historical migration-time checkpoint: their zero setup/authorization counts and pending code-deployment marker precede the subsequent deployments and trial.

Customer account activation, installation identity and technician execution remain separate facts. This is the existing synthetic internal customer and its accepted test offer. Payment and external agreement evidence remain unrecorded; the organization remains `support_ready=false`. The observed health capability came from an explicit, finite internal-test operator approval and was revoked after the trial. It does not attest commercial readiness.

## Resulting behavior

- The portal prepares a private v2 connection file for one organization and immutable computer enrollment. The original request UUID survives an interrupted response. Another authorized member may retrieve the same valid file without issuing another invitation.
- The endpoint saves its own credential and exact consume request before contacting the hub. A lost response or process interruption replays that identity. Existing personal connections refuse silent adoption.
- Authenticated hub proof records automatic verification without fabricating a staff verifier. Registration and verification alone do not grant technician access.
- Staff-recorded diagnostic authorization grants only `system.health {}` and `system.info {}` for at most 24 hours. Expired or superseded uncertain approvals reconcile before a new UUID can be authorized. Current internal-test eligibility is checked at execution.
- Disconnect blocks future Kocre work locally and then reconciles hub revocation. Pending provider cleanup remains visible; an action already started may finish. Cleanup currently uses an explicit retry from the portal.
- The durable technician worker selects the exact integration binding for managed endpoints while preserving existing legacy service grants and qualified runbooks.

The shared Windows installer source supports optional Kocre presentation and v2 enrollment receipts while retaining local controls, task identity, updater identity and existing owner state. A syntax-only NSIS compilation is not a functioning installer qualification. The live endpoint used here was an isolated Mac source runtime; the compatible public package and fresh Windows acceptance remain open.

## Hosted customer and native runtime results

| Stage | Observed result |
| --- | --- |
| Ordinary customer setup | Normal password login, exact accepted QA order, one stable registration and a private connection file downloaded through the customer UI. Secret checks and the 390px phone view passed. |
| Native enrollment | A new isolated Mac endpoint consumed the v2 invitation. The test deliberately dropped a successful response and replayed the original saved consume request; the endpoint identity and receipt remained the same. |
| Operator authorization | The actual administrator, Komlan Kouhiko, was recorded as approver through the explicitly authorized operator path. One saved request created a health-only operator grant and binding with a fixed 24-hour expiry. No browser approval was claimed. |
| Direct native probe | The real runtime executed health and inventory through the scoped integration. Native results and durable receipts were retained; these probe IDs are distinct from the later Atlas operations. |
| Customer online verification | The ordinary portal reconciled hub proof, showed the exact runtime online and displayed its approved health runbook. Identity, grant and usable support were checked separately. |
| Actual Atlas conversation | One customer message reached the real durable worker and completed exactly two nonmutating operations in one health invocation. Stored result hashes matched the native packets; native delivery was acknowledged and verified; the bounded runtime closed. |
| Customer disconnect | The normal customer UI confirmed the local block and provider revocation. The portal showed a revoked enrollment/grant, unavailable support and no approved runbooks. |
| Provider negative check | Both capability discovery and a new health call refused with `INTEGRATION_ENROLLMENT_REVOKED`. No hub request was created for the fresh negative UUID. Grant revision 2 was inactive, and all four earlier native results remained retrievable with matching hashes. |

The exact association is organization `4650f892-80da-404c-a17a-0b1e10ea5eb1` → enrollment `9f1111e8-6528-4c67-9540-e0182ae88dc5` → Kocre local device `da1b2249-060c-46bd-a53f-8ff0a3fa85ba` → PC endpoint `7e3eb599-9aef-4b4c-8a62-efac91835e19`. These are distinct identifiers joined by authenticated proof, not by a hostname or list position.

The trial's diagnostic binding was `8d51b927-180d-41dd-9b4b-e240c0593ebe`, provider revision 1, with recorded expiry `2026-12-04T08:23:36.126Z`; it was revoked before that expiry. The real operator request was saved before mutation. Its helper reuses an exact pending request, reads an already-confirmed approval without granting again, and refuses expired/closed scope instead of silently renewing it. See [operator qualification](../scripts/qualify-automatic-enrollment-operator.mjs) and the [hosted approval/revocation receipts](AUTOMATIC_ENROLLMENT_HOSTED_2026-12-03.json).

The Atlas conversation `8eb2eb4b-af11-4079-82db-fd78e75fe81e` produced job `639de84f-78d0-4060-ad9c-12db99015b8c` and ticket `6a1f7ff0-c553-4c0b-bce4-6d15f8f662e8`. Its result is `HEALTH_OBSERVED`, with the job `waiting_customer`, ticket `waiting_on_client` and `resolved=false`. A successful health observation is not a repaired-issue claim. The [customer qualification helper](../scripts/qualify-automatic-enrollment-atlas.mjs) independently correlates message, job, binding, operation UUIDs and canonical native result hashes. Its service client can only read the explicit database tables; it cannot grant authority, call a device or manually drain the worker.

An earlier online assertion correctly failed after the bounded enrollment process exited. The later native probe and customer checks established online status while the runtime was actually serving. Before the Atlas trial, the bounded server was started, the ordinary customer verify action refreshed Kocre's 60-second connection cache, and the message was submitted within the server's 125-second budget. These are time-specific observations, not a permanent availability claim. Full timestamps and the earlier offline observation are retained in the [hosted evidence](AUTOMATIC_ENROLLMENT_HOSTED_2026-12-03.json).

The bounded Atlas runtime permits one health/inventory pair for the exact enrollment principal. It persists each claim before native execution and the exact private result packet before upload. Its existing same-session worker may retransmit a lost acknowledgement without repeating native work. A completed/closed ledger can be read as history; an interrupted or failed ledger does not reopen a native budget. Process-restart result delivery recovery is outside this helper's qualification.

Customer disconnection passed at `2026-12-03T08:32:16.540Z`; the independent provider negative check passed at `2026-12-03T08:34:02.952Z`. The fresh denied request `4d07d988-7ac7-45c7-9fe9-ed3891d3a6ca` created no hub request and executed nothing on the endpoint. The two direct-probe and two Atlas result hashes remained intact after revocation. The runtime was closed and this trial's execution grant was inactive at completion. See the [final hosted receipts](AUTOMATIC_ENROLLMENT_HOSTED_2026-12-03.json).

Independent database readback at `2026-12-03T08:35:43.446Z` confirmed all three original owner device UUIDs/platforms remained unrevoked and the original dispatcher digest was unchanged. Exactly four QA hub requests are completed. Kocre records the revoked enrollment and binding, one job still waiting for the customer and its two completed nonmutating operations. The organization remains active and internal-test with `support_ready=false`. These final preservation checks are included in the [hosted evidence](AUTOMATIC_ENROLLMENT_HOSTED_2026-12-03.json).

## Validation gates and corrections

The frozen native Mac application run passed **420 tests**. The operator's **5** guards and Atlas's **6** guards were added afterward and passed separately; they are **11 additional helper guards**, not an expanded full application-suite result. Their native log digests are:

- Operator: `445fc1f623dbcd006c67e5bb1b4fafce93293dc31ca49697814097684e1acbe7`.
- Atlas: `44e3732b2f0945efa2d5e6b88cfd28c9a78ccd65d893166c59882457352ffdb9`.

The separate Personal Commands native Atlas-server and original-runtime fixtures passed **12 tests**, with no failures or skips; log digest `19218cb856855a43f560d5dc4e7d33b0640a0340f30d1c316f05f384f231d87c`. This is a distinct endpoint-helper gate, outside both the 420-test Kocre run and its 11 additional helper guards.

The native browser fixture passed 20 groups and the Node 24 production build completed with 93 pages. Browser checks covered lost preparation, exact replay after reload, another authorized member recovering the file, consumption during uncertainty, saved diagnostic approval recovery, honest pending revocation and secret-exposure checks at desktop and phone widths.

Real PostgreSQL fixtures passed 20 automatic-enrollment groups, nine Kocre release-guard groups and all 39 existing support groups. The hub's final native run passed 49 tests, including PostgreSQL, HTTP authentication and scoped execution. The earlier endpoint-focused run separately passed 86 tests with one Windows-only skip; that receipt/parser test passed on the actual secondary Windows computer. These checks do not constitute fresh Windows installer acceptance. The [machine-readable QA record](AUTOMATIC_ENROLLMENT_QA.json) preserves the separate counts and log digests.

Adversarial review corrected expired pending approvals, owner-revoked endpoint reconciliation, live internal-test eligibility at execution, offline receipt timeout cleanup, and cancellation after an obsolete saved setup request. The hub continues using its original dispatcher for actual queue/deadline behavior. The final download contract enforces the exact invitation length. Final helper review verified durable request capture, restricted provider scope, original-request recovery and the real native-to-worker hash mapping.

### Separate hosted CI review

[Personal Commands CI run 47064057260](https://github.com/kkoly10/personal-commands/actions/runs/47064057260) for released commit `8be1a6c910e35e6c8ba936896a43eb07eb6bc61b` passed its cloud job. The full native Mac test step passed **1,822 tests**, with **zero failures and 284 skips**, but the Mac dependency audit failed. Linux portable `npm test` reported **1,722 passes, one failure and 374 skips**. Its managed-browser-recovery failure was `BROWSER_PROFILE_ABSENCE_UNVERIFIED`. A timing race is a hypothesis; it has not been reproduced on Linux and is not recorded as the confirmed cause.

The [CI provenance review](https://github.com/kkoly10/personal-commands/blob/main/docs/evidence/2026-12-03/kocre-managed-enrollment/ci-release-review.json) verified that the package manifest, lockfile, Chromium/session implementation and managed-browser-recovery test are byte-identical at released commit `8be1a6c910e35e6c8ba936896a43eb07eb6bc61b` and baseline `4c8fe0846e9e402f104846b35afeae16abf5321a`. These dependency and browser-test issues predate the managed-enrollment change. The audit identified:

| Package | Baseline version | Severity | Reported upgrade target |
| --- | --- | --- | --- |
| `tar` | `7.5.22` | High | `8.1.0` — major version change |
| `ws` | `8.22.0` | High | `8.23.1` |
| `hono` | `4.13.13` | Moderate | `4.13.16` |

The existing release archive and packager use `tar`, so the dependency upgrade requires a separate focused compatibility and release-artifact qualification. It is not bundled into this enrollment evidence change. The broader CI gate remains failed, and public installer release remains gated. The frozen native enrollment gates and completed hosted internal qualification above remain separate evidence.

## Guarded release and deployment

The committed Kocre guard pinned five prior migration histories and the exact new SQL, checked for active technician work, preserved 13 existing tables and function authority, and atomically recorded the new migration. It created two private tables, six narrow functions and changed three existing functions.

The committed hub guard targeted the verified existing transport project `gotyqamdmjxadntkvhkk`, preserved its owner dispatcher, ACLs and transport rows, rejected unexpected partial managed state, and used repeatable read. Normal heartbeats remained live during the preservation check. Its expected dispatcher digest was `07b7e20592ac1ea525abee6aec244242fd0e3a6275c00f3dbc9457f42dbcb6e2`. Independent post-commit readback confirmed these boundaries and the three known pre-existing device identities. See the historical [database release receipts](AUTOMATIC_ENROLLMENT_DATABASE_RELEASE.json).

Deployment uses a separate `pci_v1_` integration credential and enrollment derivation key. Only the credential hash is configured at the hub. Existing owner, database transport and legacy service credentials are retained. The effective `KOCRE_PC_CUSTOMER_SETUP_ENABLED` flag remains false; ordinary customers retain assisted setup until the compatible public artifact is qualified. Operator-marked internal test accounts may exercise the released automatic flow.

## Remaining qualification

The hosted internal customer and isolated Mac source-runtime health path is qualified through disconnection and negative-access verification. The next milestone is a fresh Windows guest/spare-computer installation using the frozen compatible package, signed distribution, initial OS permissions and interrupted setup. Restart, reinstall, reconnect, update, uninstall, actual local Stop/Private and macOS packaging remain open lifecycle qualifications. Broad repair policies, embedded desktop control and endpoint monitoring events remain separately qualified extensions. Public installer and unattended-service readiness are not asserted by this trial.
