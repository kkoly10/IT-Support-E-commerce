# Kocre IT

> **Primary architecture:** [AI-Native MSP Primary Vision](docs/AI-NATIVE-MSP-PRIMARY-VISION.md) — this is the controlling product direction unless the owner explicitly changes it.

Kocre IT is being built as a **human-supervised, AI-native managed service provider (MSP)** for small businesses.

The business model is simple: Kocre should take increasing responsibility for a customer's everyday IT environment while keeping the control plane, automation, customer experience and ordinary IT operations in-house. Specialist services that depend on large 24/7 expert teams or independent attestations are integrated through partners rather than rebuilt from scratch.

## North Star

Kocre has **one target operating mode from the beginning**:

> **Customer ticket or monitoring event → verified client/device context → AI diagnosis → runbook/tool selection → execution through Personal Commands → independent verification → ticket/customer update → human supervision or escalation when needed.**

There are no separate long-term autonomy stages. Development can test components in isolation, but the architecture is built for the final closed loop from day one. The goal is not to remove people from support; it is to let a human technician supervise many more environments while the AI Technician autonomously handles routine diagnosis, remediation, verification and documentation.

## Commercial service ladder

New customer pricing and exact scope live in the versioned service catalog; existing customers retain accepted terms until a new agreement is approved.

| Service | Current public pilot | Responsibility |
| --- | --- | --- |
| **One-Time IT Help** | $125/session | One eligible remote issue, up to 60 minutes |
| **Remote Desk** | $149/month first supported person + $49/additional; $199 setup | Helpdesk, Microsoft 365 / Google Workspace basic administration, software support and routine onboarding/offboarding |
| **Managed Desk** | $229/month first person + $99/additional; $499 setup | Remote Desk plus proactive care for one approved Windows computer per supported person |
| **Secure Desk** | $299/month first person + $129/additional; $699 setup | Managed Desk plus managed endpoint security, security-baseline work and agreed recovery oversight |
| **Cloud Care** | From $99/month per eligible small workload + provider usage | DigitalOcean/cloud administration, monitoring, backups, DNS/SSL and routine infrastructure operations |
| **Custom / Enterprise** | Written quote | Larger teams, complex environments, servers, advanced cloud/security, compliance or special coverage |

Public arithmetic is intentionally limited to **1–2 supported people**. Three or more supported people require a written quote after workload, devices, security, cloud and compliance needs are reviewed.

Third-party licenses, endpoint-security subscriptions, backup storage, cloud-provider usage, hardware, migrations, new-computer builds, rebrands and large restoration projects are separate unless a signed quote explicitly includes them.

## What Kocre should own

- Customer portal, service state and ticket workflow.
- Helpdesk and ordinary IT administration.
- Endpoint inventory, telemetry and remote control.
- Windows/Mac command execution and remediation through Personal Commands.
- Native interactive remote sessions where the enrolled endpoint and verified service scope permit them.
- Patch/update orchestration and health checks.
- Runbooks, verification and activity evidence.
- DigitalOcean/cloud administration.
- AI triage, diagnosis and supervised remediation.
- Customer-visible reporting and lifecycle operations.

## What Kocre should partner for

- **24/7 human SOC / MDR** and global threat research.
- Specialized EDR/ITDR/SIEM detection engines when economically sensible.
- Backup infrastructure/storage products where appropriate.
- GRC/compliance automation platforms.
- Independent SOC 2 auditors, C3PAOs and other required assessors.
- After-hours human NOC/help desk only when customer volume justifies it.

The architectural rule is:

> **Own what differentiates Kocre. Rent specialized expertise that is expensive or inappropriate to recreate internally.**

## AI-native platform strategy

### Runtime architecture

The **AI Technician lives in Kocre's cloud/backend**, not inside the customer endpoint and not inside the browser UI. **Atlas AI remains the customer-facing copilot** for questions, ticket intake and explanations; it does not receive unrestricted endpoint authority. Each managed client computer installs a **Kocre/Personal Commands endpoint agent** that securely connects to the Personal Commands cloud control plane. The AI Technician uses verified customer, ticket and device context to call that control plane, which routes actions to the exact enrolled endpoint and returns results for independent verification. **Customers do not need ChatGPT installed.** ChatGPT is a development/operator client today, not the future MSP runtime.

**Control path:** Portal/ticket or monitoring event → Kocre AI Technician → Personal Commands cloud broker → enrolled endpoint agent → inspect/remediate → verify → ticket/portal update → human escalation when needed.

Personal Commands is the long-term Kocre control plane. Its job is to evolve from powerful remote computer control into fleet-grade MSP automation:

1. Model clients, sites, users, devices, cloud workloads and service entitlements.
2. Continuously ingest endpoint/cloud telemetry.
3. Turn telemetry into actionable events rather than noisy raw alerts.
4. Execute deterministic runbooks with exact customer/device binding.
5. Connect tickets and alerts to AI diagnosis.
6. Let AI perform routine remediation under human supervision.
7. Independently verify every material result.
8. Write outcomes back to tickets and the client portal.
9. Escalate novel, consequential or low-confidence cases to humans.
10. Integrate SOC, backup and compliance partners into the same workflow.

## Current product state

The [December 2, 2026 release](techdesk-pro/docs/ATLAS_TECHNICIAN_RELEASE_2026-12-02.md) established the bounded Atlas support and technician loop in production. Atlas preserves organization-shared conversations, promotes clear support issues into real tickets, and supports human handoff, customer confirmation and same-ticket reopening. Durable Supabase jobs, operation receipts and a scheduled Vercel worker connect authorized work to Personal Commands.

Real qualification covers **one explicitly authorized QA Mac**, health observations, and restoration of **one exact managed configuration file**. The hosted repair used one approved write and a separate fresh read before resolving its ticket. Scheduled health checks reported observations without claiming a repair. The restricted service credential grants no shell, remote UI, enrollment, fleet administration or arbitrary file contents. See the release record for the actual deployments, evidence and limits.

The current development branch adds receipt-only recovery when a terminal predecessor job leaves an uncertain device operation. Its [recovery qualification record](techdesk-pro/docs/ATLAS_RECOVERY_RELEASE_2026-12-02.md) documents 335 application checks, 39 native PostgreSQL groups and four live boundary canaries on the same Mac, each independently audited as one native write followed by fresh readback. These cases used a test-only owner MCP connection and disposable local PostgreSQL; they do not requalify scoped HTTP admission, Vercel host termination or endpoint reboot. The hosted migration was verified at `2026-12-03T01:28:42.154Z`; application deployment was still pending at that release checkpoint. The [database release evidence](techdesk-pro/docs/SUPPORT_RECOVERY_DATABASE_RELEASE.json) records the installed source, role grants and preserved state. The [implementation contract](docs/ATLAS_TECHNICIAN_IMPLEMENTATION.md) and [SQL contract](techdesk-pro/docs/SUPPORT_SQL_CONTRACT.md) distinguish source qualification from hosted release.

The repository also contains authentication, organizations/workspaces, contacts, onboarding, agreements, documents, access requests, service requests, settings and monitoring-related foundations. Remaining acceptance work includes fleet reliability across Windows and Mac, real application repairs, reboot/reconnect behavior, new-customer agent distribution and enrollment, commercial onboarding and service entitlement flows, monitoring incident deduplication, customer reporting, billing actions, backup-provider wiring and security-provider incident flow. A bounded real repair does not establish readiness for those broader services.

Do not confuse an existing page with a finished service. The product should represent every feature as one of:

- **Ready and usable**
- **Included but setup required**
- **Kocre is working on it**
- **Available on another plan**
- **Provider/stale/error state with a truthful explanation**
- **Historical record after service ends**

## Retired infrastructure

The former Mesh and Tactical servers are retired. They are not prerequisites for the customer workflow, enrollment or technician execution. Historical integration fields and pages do not establish that those services are available. Personal Commands remains the endpoint provider; future monitoring providers feed the same durable event and job layer after their own qualification.

## Product discipline

Every major feature should answer at least one of these questions:

- Does this help Kocre observe a client environment?
- Does it help diagnose a problem?
- Does it let Kocre safely remediate something?
- Does it verify the outcome?
- Does it improve human supervision or escalation?
- Does it give the customer truthful visibility?
- Does it reduce technician labor per managed endpoint?
- Does it make the AI-native MSP loop more complete?

If the answer is no, it is probably not a priority.
