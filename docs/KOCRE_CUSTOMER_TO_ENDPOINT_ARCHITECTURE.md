# Kocre IT — From customer signup to managed computer

## Adopted product direction

The owner’s intended product is **one Kocre customer experience backed by the shared Personal Commands runtime**. A customer describes their needs, accepts a written offer, completes onboarding, installs Kocre Support, and sees the correct computer in their portal. The customer can then ask Atlas for help while Kocre’s backend technician uses the PC hub to investigate, perform authorized work, verify the result and maintain the service record.

This document organizes that customer journey under the [primary MSP vision](AI-NATIVE-MSP-PRIMARY-VISION.md). It records the target and the remaining integration work; it does not claim that the complete installer or fleet product is already released. The December 3 automatic-enrollment work builds on Kocre activation release [`bbcf7e32`](https://github.com/kkoly10/IT-Support-E-commerce/commit/bbcf7e32d8ad79c9f979553fcc53d2dace91baf8) and Personal Commands [`4c8fe084`](https://github.com/kkoly10/personal-commands/tree/4c8fe0846e9e402f104846b35afeae16abf5321a). Source, deployment and endpoint qualification are recorded separately in the [automatic-enrollment release record](../techdesk-pro/docs/AUTOMATIC_ENROLLMENT_RELEASE_2026-12-03.md).

## The customer journey

| Step | Customer experience | Authoritative system outcome |
| --- | --- | --- |
| 1. Sign up and describe goals | Create the account, describe the business and request the needed service. | An authenticated user belongs to the correct organization; discovery is recorded. |
| 2. Review the offer and terms | Review scope, price, exclusions and responsibilities; the designated signer accepts. | The accepted service order defines the service being onboarded. External agreement/payment evidence follows the actual commercial process. |
| 3. Activate the account and open onboarding | The account provides the accepted offer, setup steps and **Add computer**. | Accepted terms can activate the commercial account while operational support readiness remains incomplete. |
| 4. Download and install Kocre Support | Use one branded installation experience and complete required initial OS permissions. | A shared, verified runtime consumes a short-lived invitation for this organization and intended enrollment. |
| 5. See the computer connect | The portal shows the computer and truthful readiness. | The hub confirms the endpoint identity; Kocre records its exact organization/device association. Service activation completes only after the applicable checks. |
| 6. Ask for help or receive monitoring | Select the affected computer and chat with Atlas; qualified monitoring can also report an issue. | A durable job receives exact tenant, device, event and service context. |
| 7. Receive verified service | See progress, the outcome and any requested follow-up; request a person when needed. | The technician uses scoped hub access, verifies the postcondition and records evidence. Human takeover prevents another automatic action from starting. |

**Commercial account activation and operational support readiness are separate facts.** The accepted offer can make the customer account active while `support_ready` remains false. Managed and Secure readiness requires an enrolled, reachable computer and the applicable onboarding evidence. Accounts eligible for onboarding must therefore obtain setup before support is ready. We must not mark agreements, payments or readiness complete merely to demonstrate the journey. The earlier manually activated offer flow remains distinct from acceptance-driven offers; both must honor their recorded terms and readiness requirements. See [activation requirements](../techdesk-pro/lib/client-activation.js) and [setup eligibility](../techdesk-pro/lib/computer-enrollment.js).

## Where the components run

```mermaid
flowchart TD
  Portal["Customer portal and Atlas"] --> Jobs["Tenant context and durable jobs"]
  Monitoring["Qualified monitoring events"] --> Jobs
  Jobs --> Technician["Kocre AI Technician"]
  Technician --> Hub["Personal Commands hub"]
  Hub <--> Endpoint["Kocre Support on the computer"]
  Endpoint --> Evidence["Receipts and fresh observations"]
  Evidence --> Technician
  Technician --> Records["Verified outcome and service history"]
  Records --> Portal
  Human["Human supervision and takeover"] --> Jobs
```

**Centrally operated:** the portal, customer/service records, AI reasoning, durable job coordination, scoped hub authorization and evidence storage. Atlas is the customer’s front door to this service. The backend technician owns privileged work; a browser message or model-selected device ID does not grant access.

**On the customer computer:** the Kocre-branded PC runtime, device identity, native tools, connection/recovery lifecycle, local control and operation evidence. Qualified local monitoring probes can run there and report through the hub. A local model is optional; customers do not need ChatGPT, a development environment or a large model to receive ordinary service. Monitoring events feed the same central job workflow instead of creating a second competing repair controller.

The intended control path resembles the owner’s current MCP workflow because it reuses the same hub and native runtime. Production Kocre uses its own restricted application authority. Its [legacy adapter](../techdesk-pro/lib/technician/personal-commands.js) obtains the native catalog through MCP and submits calls/receipts through authenticated hub HTTP routes. The [managed-enrollment adapter](../techdesk-pro/lib/technician/personal-commands-enrollment.js) uses the dedicated integration API, binds every call to one organization/enrollment/device and supports the qualified health-diagnostics policy. Both feed the same durable worker. A separate ChatGPT connection for every customer is not required.

## One installer and an exact customer identity

“One download” means one coherent Kocre setup experience. The runtime can remain a common signed artifact; customer identity comes from a short-lived, single-use enrollment handoff. We do not need a separately compiled runtime for every customer.

The required relationship is:

> Authenticated organization + accepted onboarding context → enrollment invitation → verified PC endpoint identity → Kocre device record → purchased-service execution scope.

The installer must not contain a fleet owner credential, backend service token or reusable shared enrollment secret. It receives only the invitation needed for this enrollment; the endpoint establishes its own credential. Existing PC installations retain their identity, ownership, updater and local controls. Setup must not silently replace another connection or install a competing general-purpose agent.

Enrollment must retain an authenticated receipt mapping the invitation to its resulting device. Names, hostnames, customer-provided UUIDs and “the newest computer in the list” are not ownership proof. A lost response must be reconciled without creating another endpoint. Offboarding must revoke actual Kocre work/session authority as well as any unused invitation; an expired download link alone does not disconnect an installed computer.

## Implemented foundation and missing integration

| Area | Observed implementation | Remaining work for this journey |
| --- | --- | --- |
| Portal computer records | Assisted setup remains available. Automatic setup adds prepare/download/reconcile controls, authenticated installation proof and honest pending-disconnection status. | Automatic setup is limited to operator-marked internal test accounts until the compatible public installer is qualified. |
| PC hub and endpoint | The hub routes exact device calls, catalogs and receipts. The endpoint announces its identity and tools, polls for work and preserves native policy. | Qualify the complete fresh-customer lifecycle through Kocre, including updates, reinstall, disconnect and recovery. |
| Invitation foundation | Protocol v2 retains an immutable issuer/organization/enrollment association and the consumed endpoint receipt. The endpoint durably saves its own credential and exact request before consumption; lost responses replay that request. | Complete fresh-machine installation and interrupted/reinstall lifecycle qualification on Windows and macOS. |
| Kocre execution connection | Existing `pcs_v1_` service grants remain intact. New `pci_v1_` integration authority can issue exact enrollment invitations and provision/revoke the fixed `system.health {}` / `system.info {}` policy. Kocre records staff scope evidence and 24-hour diagnostic grants. | Qualify additional service policies individually. The new integration does not yet offer the legacy managed-file repair or unrestricted desktop control. |
| Branded bundle | The shared Windows installer source supports Kocre presentation and v2 enrollment receipts while retaining the same runtime/task/updater identity. | Build and qualify the compatible distributable from frozen source, publisher signing and fresh-machine acceptance. The existing public Windows artifact is not the new v2-qualified release; Mac packaging acceptance remains open. |
| AI technician | Durable worker jobs, bounded runbooks, receipt reconciliation, fresh verification and human handoff are implemented. | Expand real qualifications beyond health diagnostics and the one approved managed-file restoration. A visible native tool does not mean Kocre has qualified it for service. |
| Monitoring | PC has connection presence and diagnostic tools. Kocre source also contains hourly URL/SLA/ticket-volume Sentinel checks. | A qualified endpoint health/inventory event pipeline, deduplication, thresholds and recovery reporting. A heartbeat is not evidence of complete managed monitoring or security coverage. |
| Interactive desktop | PC implements native desktop observation/actions for authorized operator use. | Scoped hosted GUI authority and session/input ownership. Embedded human desktop access remains a separate qualified capability; Guacamole is an optional candidate. |

The [enrollment release record](../techdesk-pro/docs/COMPUTER_ENROLLMENT_RELEASE_2026-12-02.md) documents the real internal QA Mac adoption and its limits. It reused the installed endpoint and existing restricted binding; it was not a fresh installer trial or commercial customer activation.

## Current automatic enrollment boundary

The invitation file contains only the hub origin, protocol version, platform, expiry and exact organization/enrollment identity plus a one-use invitation. Only an explicit authenticated setup/download action returns that invitation. Routine inventories, browser retry state and URLs do not contain it. Another authorized organization member may download the same unexpired file without issuing a new invitation or becoming its original issuer.

The hub persists consumption proof and scopes diagnostic calls to the endpoint created by that invitation. Staff approval remains a separate, recorded step. An interrupted approval retains its original UUID, scope and expiry; confirmed expiration or supersession closes the old attempt before a fresh approval can be recorded. Unknown transport outcomes remain pending. Removing an account's internal-test classification also removes the execution eligibility of its integration operator grant.

Disconnect blocks future Kocre work locally first, then reconciles actual hub revocation. Until the hub confirms, the portal reports **Access blocked / disconnection pending**. Already-started work may finish; receipt reconciliation remains available. Current provider cleanup uses explicit reconciliation. There is no automatic background revocation-retry claim in this release.

The ordinary customer path stays assisted unless `KOCRE_PC_CUSTOMER_SETUP_ENABLED` is explicitly enabled after compatible installer qualification. Marking an organization as an internal test enables only the operator's bounded qualification path; it does not mark payment, external agreement or commercial support readiness complete.

## Next bounded qualification

1. **Complete the hosted internal runtime trial.** Use the existing synthetic customer, its actual accepted service order, one v2 setup file and a new isolated endpoint identity. Exercise response-loss recovery, exact verification, a recorded diagnostic grant, real health receipts and disconnection. An isolated native runtime is labeled as such.
2. **Qualify a fresh Windows installation.** Use an authorized disposable guest or spare clean computer, the frozen compatible Kocre package and normal OS permissions. Include interrupted setup, reconnect, restart/reinstall, actual local Stop/Private and uninstall. Preserve existing personal endpoint identities.
3. **Finish distribution qualification.** Verify publisher signing, installer and embedded runtime provenance, update continuity and the exact public artifact. Then enable customer self-service setup. Existing public downloads must not be presented as v2-compatible before that evidence exists.
4. **Add one useful monitoring condition.** Send a deduplicated endpoint event into the same durable jobs, with thresholds and recovery reporting.
5. **Extend repair and desktop capabilities individually.** Add service policies and verified outcomes for each new action. Preserve exact tenant/device authority, human takeover, input ownership and local controls.

This sequence implements the existing full-service architecture. Routine authorized work should not require the owner to open ChatGPT or approve every command. Native OS authentication, explicit local controls and human supervision remain authoritative.

## How to read readiness claims

Repository code, a hosted deployment, an installed endpoint release and a completed customer trial are different evidence. A Git push does not update a customer computer; an installer download does not prove installation; an online heartbeat does not prove that a repair worked. Keep each version and outcome explicit in release records.

The current Windows lifecycle uses an interactive, least-privilege task and documents an awake, signed-in, unlocked desktop for ordinary GUI work. A package property named `windowsService` does not establish pre-login operation. Retired Mesh/Tactical infrastructure is not a prerequisite for this design.

### Source evidence

- PC [service grant boundaries](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/src/service-grants.mjs), [hub routing](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/api/index.mjs) and [invitation persistence](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/schema.sql).
- PC [companion enrollment](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/agent/src/companion/connection.mjs), [endpoint worker](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/agent/src/devices/worker.mjs) and [native desktop adapter](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/src/remote-desktop-mcp.mjs).
- PC [installer foundation](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/installer/windows/PersonalCommands.nsi), [selected Windows artifact](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/public/setup/windows-development-release.json), [setup limitations](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/public/setup.html) and [Windows lifecycle](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/agent/native/windows/device-lifecycle.ps1).
- Kocre [durable technician](../techdesk-pro/lib/support/worker.js), [qualified runbooks](../techdesk-pro/lib/technician/runbooks.js), [scheduled recovery](../techdesk-pro/vercel.json), [existing Sentinel](../techdesk-pro/app/api/ai/sentinel/route.js) and [enrollment authority](../techdesk-pro/supabase/migrations/20261203043755_customer_computer_enrollment.sql).
