# Automatic customer enrollment — December 3, 2026

## Scope and release state

This release connects the customer portal to organization-bound Personal Commands enrollment. The source is qualified locally and on the native Mac. Both guarded hosted migrations committed successfully; independent readback preserved the hub owner dispatcher and ACLs, three known device identities and the Kocre QA account readiness. Code deployment and the hosted runtime trial are pending at this checkpoint. No fresh Windows or signed public installer completion is asserted here. Machine-readable evidence is in [AUTOMATIC_ENROLLMENT_QA.json](AUTOMATIC_ENROLLMENT_QA.json) and [database release receipts](AUTOMATIC_ENROLLMENT_DATABASE_RELEASE.json).

Customer account activation, installation identity and technician execution remain separate facts. The existing internal customer is active after accepting its real test offer; its payment and external agreement evidence remain unrecorded and `support_ready` remains false.

## Resulting behavior

- The portal prepares a private v2 connection file for one organization and immutable computer enrollment. The original request UUID survives an interrupted response. Another authorized member may retrieve the same valid file without issuing another invitation.
- The endpoint saves its own credential and exact consume request before contacting the hub. A lost response or process interruption replays that same identity. Existing personal connections refuse silent adoption.
- Authenticated hub proof records automatic verification without fabricating a staff verifier. Registration and verification alone do not grant technician access.
- A staff-recorded diagnostic authorization grants only `system.health {}` and `system.info {}` for 24 hours. Expired/superseded uncertain approvals reconcile before a new UUID can be authorized. Current internal-test eligibility is checked at execution.
- Disconnect blocks future Kocre work locally and then reconciles hub revocation. Pending provider cleanup remains visible; an action already started may finish. Cleanup currently uses an explicit retry from the portal.
- The durable technician worker selects the exact integration binding for managed endpoints while preserving existing legacy service grants and qualified runbooks.

The shared Windows installer source has optional Kocre presentation and parses v2 receipts. Its local controls, task identity, updater identity and existing owner state are retained. A syntax-only NSIS compilation is not a functioning installer qualification.

## Qualification and corrections

Native Mac validation passed 420 application tests, 20 browser groups and a Node 24 production build. The browser fixture covered lost prepare responses, exact replay after reload, cross-member file recovery, consumption during uncertainty, saved diagnostic approval recovery, honest pending revocation and secret exposure checks at desktop and 390px phone widths.

The real PostgreSQL fixtures passed 20 automatic-enrollment groups, nine Kocre release-guard groups and all 39 existing support groups. The hub's final native run passed 49 tests, including PostgreSQL, HTTP authentication and scoped execution. The existing endpoint focused run separately passed 86 tests with one Windows-only skip; that Windows receipt/parser test passed on the actual secondary Windows computer.

Adversarial review corrected expired pending approvals, owner-revoked endpoint reconciliation, live internal-test eligibility at execution, and offline receipt timeout cleanup. The hub continues using the original dispatcher for actual queue/deadline behavior. The final download helper also enforces the exact invitation length.

## Release procedure

The Kocre guard pins five prior migration histories and the exact new SQL, checks that no technician work is active, preserves 13 existing tables and function authority, and atomically records the new migration. It creates two private tables, six narrow functions and changes three existing functions.

The hub guard targets the verified existing transport project `gotyqamdmjxadntkvhkk`, preserves its owner dispatcher, ACLs and transport rows, rejects unexpected partial managed state, and runs under repeatable read. Normal heartbeats remain live during its preservation check. Its expected dispatcher digest is `07b7e20592ac1ea525abee6aec244242fd0e3a6275c00f3dbc9457f42dbcb6e2`.

Deployment uses a separate `pci_v1_` integration credential and enrollment derivation key. Only the credential hash is configured at the hub. Existing owner, database transport and legacy service credentials are retained. `KOCRE_PC_CUSTOMER_SETUP_ENABLED` remains unset until the compatible public artifact is qualified; operator-marked internal test accounts may exercise the new flow.

## Remaining qualification

The next evidence is the hosted synthetic customer's file, one isolated native runtime, exact verified mapping, recorded health-only grant, actual diagnostic receipts and confirmed disconnect. This is followed by a fresh Windows guest/spare-computer installation trial, signed compatible distribution, restart/reinstall/update/uninstall and local-control qualification. Broad repairs, embedded desktop control and endpoint event monitoring remain separately qualified extensions.
