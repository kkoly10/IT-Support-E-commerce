# Kocre IT — From customer signup to managed computer

## Adopted product direction

The owner’s intended product is **one Kocre customer experience backed by the shared Personal Commands runtime**. A customer describes their needs, accepts a written offer, completes onboarding, installs Kocre Support, and sees the correct computer in their portal. The customer can then ask Atlas for help while Kocre’s backend technician uses the PC hub to investigate, perform authorized work, verify the result and maintain the service record.

This document organizes that customer journey under the [primary MSP vision](AI-NATIVE-MSP-PRIMARY-VISION.md). It records the target and the remaining integration work; it does not claim that the complete installer or fleet product is already released. The source checkpoint is Kocre [PR #47 / `cc9ca753`](https://github.com/kkoly10/IT-Support-E-commerce/commit/cc9ca753e07c99096591ce96dfadbee693376d8a) and Personal Commands [`4c8fe084`](https://github.com/kkoly10/personal-commands/tree/4c8fe0846e9e402f104846b35afeae16abf5321a).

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

The intended control path resembles the owner’s current MCP workflow because it reuses the same hub and native runtime. Production Kocre uses its own restricted application authority. Its [current adapter](../techdesk-pro/lib/technician/personal-commands.js) obtains the native catalog through MCP and submits calls/receipts through authenticated hub HTTP routes. A separate ChatGPT connection for every customer is not required.

## One installer and an exact customer identity

“One download” means one coherent Kocre setup experience. The runtime can remain a common signed artifact; customer identity comes from a short-lived, single-use enrollment handoff. We do not need a separately compiled runtime for every customer.

The required relationship is:

> Authenticated organization + accepted onboarding context → enrollment invitation → verified PC endpoint identity → Kocre device record → purchased-service execution scope.

The installer must not contain a fleet owner credential, backend service token or reusable shared enrollment secret. It receives only the invitation needed for this enrollment; the endpoint establishes its own credential. Existing PC installations retain their identity, ownership, updater and local controls. Setup must not silently replace another connection or install a competing general-purpose agent.

Enrollment must retain an authenticated receipt mapping the invitation to its resulting device. Names, hostnames, customer-provided UUIDs and “the newest computer in the list” are not ownership proof. A lost response must be reconciled without creating another endpoint. Offboarding must revoke actual Kocre work/session authority as well as any unused invitation; an expired download link alone does not disconnect an installed computer.

## Implemented foundation and missing integration

| Area | Observed implementation | Remaining work for this journey |
| --- | --- | --- |
| Portal computer records | PR #47 adds assisted setup, staff-verified adoption, exact device selection, readiness and disconnect. Enrollment is separate from execution permission. | Replace the assisted handoff with recoverable automatic enrollment through an organization-bound invitation. |
| PC hub and endpoint | The hub routes exact device calls, catalogs and receipts. The endpoint announces its identity and tools, polls for work and preserves native policy. | Qualify the complete fresh-customer lifecycle through Kocre, including updates, reinstall, disconnect and recovery. |
| Invitation foundation | PC already issues expiring platform-bound invitations and atomically consumes each once. | Persist Kocre organization/enrollment/issuer association and the consumed endpoint result; add a delegated integration API and response-loss recovery. |
| Kocre execution connection | A separate `pcs_v1_` credential supports scoped listing, catalog, calls and receipts. The current qualification permits five named tools with exact arguments. | Provision, renew and revoke service authority for newly enrolled targets through a supported management contract. Current grants are static configuration and intentionally do not issue invitations. |
| Branded bundle | PC has a Windows NSIS/runtime packaging and signing foundation. | Kocre branding, the enrollment handoff and publicly qualified artifacts. The selected PC Windows download remains an unsigned development candidate; Mac setup acceptance is incomplete. |
| AI technician | Durable worker jobs, bounded runbooks, receipt reconciliation, fresh verification and human handoff are implemented. | Expand real qualifications beyond health diagnostics and the one approved managed-file restoration. A visible native tool does not mean Kocre has qualified it for service. |
| Monitoring | PC has connection presence and diagnostic tools. Kocre source also contains hourly URL/SLA/ticket-volume Sentinel checks. | A qualified endpoint health/inventory event pipeline, deduplication, thresholds and recovery reporting. A heartbeat is not evidence of complete managed monitoring or security coverage. |
| Interactive desktop | PC implements native desktop observation/actions for authorized operator use. | Scoped hosted GUI authority and session/input ownership. Embedded human desktop access remains a separate qualified capability; Guacamole is an optional candidate. |

The [enrollment release record](../techdesk-pro/docs/COMPUTER_ENROLLMENT_RELEASE_2026-12-02.md) documents the real internal QA Mac adoption and its limits. It reused the installed endpoint and existing restricted binding; it was not a fresh installer trial or commercial customer activation.

## Next bounded integration

1. **Implement the PC enrollment contract.** Authorize the Kocre integration to issue invitations for exact tenant/enrollment records, retain consumption results and expose authenticated status/reconciliation. Kocre remains the source of commercial entitlement; the hub enforces the resulting device authority.
2. **Implement dynamic service authorization.** Bind the newly enrolled endpoint to the approved service policy, with expiry/renewal and revocation. Setup readiness and active technician permission remain distinct. Never fill this gap by copying the owner’s fleet credential into Kocre.
3. **Connect the branded installer.** Reuse the existing runtime and updater, deliver the invitation without logging reusable secrets, preserve existing ownership, and report permission/readiness gaps truthfully.
4. **Qualify one complete customer trial.** One eligible account, one fresh Windows test endpoint, one installation, one verified mapping, one chat-triggered diagnostic/approved repair, independent verification and disconnect. Include wrong-tenant rejection, duplicate/expired invitation, interrupted enrollment, reconnect and uninstall. Do not claim reboot, pre-login or unattended desktop coverage until those states are tested.
5. **Add one useful monitoring condition and then broader control.** Send a deduplicated endpoint event into the same durable jobs. Extend qualified repair or GUI capabilities individually, including takeover and local Stop/Private enforcement, while preserving the single execution owner.

This sequence implements the existing full-service architecture; it does not create separate products with different autonomy destinations. Routine authorized work should not require the owner to open ChatGPT or approve each ordinary command. Native OS authentication, explicit local controls and human supervision remain authoritative.

## How to read readiness claims

Repository code, a hosted deployment, an installed endpoint release and a completed customer trial are different evidence. A Git push does not update a customer computer; an installer download does not prove installation; an online heartbeat does not prove that a repair worked. Keep each version and outcome explicit in release records.

The current Windows lifecycle uses an interactive, least-privilege task and documents an awake, signed-in, unlocked desktop for ordinary GUI work. A package property named `windowsService` does not establish pre-login operation. Retired Mesh/Tactical infrastructure is not a prerequisite for this design.

### Source evidence

- PC [service grant boundaries](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/src/service-grants.mjs), [hub routing](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/api/index.mjs) and [invitation persistence](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/schema.sql).
- PC [companion enrollment](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/agent/src/companion/connection.mjs), [endpoint worker](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/agent/src/devices/worker.mjs) and [native desktop adapter](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/src/remote-desktop-mcp.mjs).
- PC [installer foundation](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/installer/windows/PersonalCommands.nsi), [selected Windows artifact](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/public/setup/windows-development-release.json), [setup limitations](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/cloud/connection/public/setup.html) and [Windows lifecycle](https://github.com/kkoly10/personal-commands/blob/4c8fe0846e9e402f104846b35afeae16abf5321a/agent/native/windows/device-lifecycle.ps1).
- Kocre [durable technician](../techdesk-pro/lib/support/worker.js), [qualified runbooks](../techdesk-pro/lib/technician/runbooks.js), [scheduled recovery](../techdesk-pro/vercel.json), [existing Sentinel](../techdesk-pro/app/api/ai/sentinel/route.js) and [enrollment authority](../techdesk-pro/supabase/migrations/20261203043755_customer_computer_enrollment.sql).
