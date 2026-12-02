# OpenAI API Migration Decision Ledger

**Application:** Kocre IT / `kkoly10/IT-Support-E-commerce`, Next.js app in `techdesk-pro`.
**Baseline:** main `22bf47d23718bceb6e31819dbf98490e01ebb857`, also verified as deployed on kocreit.com.
**Current integration:** Eight direct Anthropic Messages request sites using a retired model, supporting fifteen model-facing endpoints. Production error logs confirmed model retirement.
**Selected integration/model:** Native OpenAI Responses over the existing fetch transport; `gpt-6.2-sol`, medium reasoning, standard processing. `gpt-6.2-astra` is an explicit supported override. No new SDK or provider adapter.
**Assessment or implementation:** Implementation, expressly requested by the user on 2026-12-02.
**Credential decision:** User authorized OpenAI testing up to $100 and supplied a project key. Verified access to candidate models through the authenticated models endpoint. Key stored only in an ignored local environment file and authorized deployment secret settings; never committed or included in evidence.
**Execution workflow:** User requested ADP and authorized as much testing as necessary. Work proceeds through independent challenge/review, implementation, failure-path testing, correction, retest and release review without re-requesting scope approval.

## Authorized stages

| Stage | Deliverable | Dependencies | Status |
|---|---|---|---|
| 1. Restore AI workflows | Replace every retired model path with native Responses; preserve existing customer/administrative contracts; model configuration and safe failures | Authorized model selection and key | Implemented; 162 offline tests and build passed |
| 2. Reliable customer and operator results | Fix confirmed ticket/reply draft loss and false-success/early-resolution cases uncovered by testing | Existing schemas and workflows | Implemented; independent review and failure-path tests passed |
| 3. Provider and deployed verification | Synthetic paid API evaluations, preview build, authenticated QA ticket/conversation, release review | Live key, deployment access, completed tests | In progress |

The user asked us to choose the model; the choice follows current official guidance and will be challenged with real MSP examples. The original direct-fetch architecture makes a direct native OpenAI route the smallest complete replacement. Compared with preserving Anthropic, it uses the user's available OpenAI credit and eliminates the retired integration, while requiring native output, JSON and multimodal conversion. A dual-provider abstraction is unnecessary for the requested replacement.

## Required workflow coverage

| Workflow | Native route and behavior | Implementation | Evidence |
|---|---|---|---|
| Atlas | Text answer, bounded user history, server-loaded organization context, no action tools | `lib/ai/atlas.js` and thin API route | Auth/tenant/history/error tests and real Sol evaluation; forged-history correction retested |
| Triage | Strict schema, local enums/types/risk validation, ticket metadata + internal note | `triage-ticket` + schemas | Actual route tests, malformed-output cases |
| Internal draft | Strict output plus conservative eligibility; internal note only, no closure/public reply | `auto-resolve` | Actual route tests and unsafe-case skips |
| Admin training | Nested structured lesson content | `training` | Actual route and shape tests |
| Customer course lesson | Ordinary lesson or valid final quiz | `course-lesson` | Actual route tests including answer indices |
| Monthly report | Object-wrap model recommendations and unwrap existing public string array | `auto-report` | Accurate statistics plus explicit provider-failure degradation tests |
| Document processing | Native PDF/image/text input; JSON result text in existing artifact; actual model metadata | `process-document` | Input mapping/persistence-failure tests; real PDF/image/text extraction passed; source-only correction retested |
| Ghost suggested reply | Shared native JSON helper, nonempty reply validation | `ghost/ai.js`, core | Execution tests and real Sol semantic review passed |
| Ghost follow-up | Shared helper; validate draft before status change | core + existing prompts | Execution tests for empty output/ordering |
| Ghost KB generation | Validate substantive draft before writes; no invented completed steps | core, ticket prompts | Execution tests and real sparse-evidence rejection passed |
| Ghost ticket action | Generate/validate/persist/publish before resolution; report partial failures | core, knowledge | Execution tests for every failed write and terminal state |
| Ghost context | Shared native JSON helper, existing contract | shared helper and core | Helper tests; full production runtime not yet verified |
| Ghost search | Shared helper, existing deterministic fallback | shared helper and core | No fallback removal; full production runtime not yet verified |
| Ghost assessment | Shared helper, advisory output remains advisory | shared helper and core | No lifecycle mutations added; runtime verification pending |
| Ghost onboarding | Shared helper, advisory output remains advisory | shared helper and core | No lifecycle mutations added; runtime verification pending |

## Responses capability assessment

Each heading in the migration guidance was reviewed. Supported does not imply a feature is useful for these bounded existing workloads.

| Capability | Applicable / support | Decision and evidence |
|---|---|---|
| Model selection, latency, cost | Yes / supported | Sol medium selected per official model-selection guide; actual access verified. Astra optional explicit override, no silent costly escalation. |
| Instruction file naming | No change needed | Existing instructions preserved; no compatibility AGENTS.md added. |
| Responses migration | Yes / supported | All eight request sites replaced; old provider headers and parsers removed. |
| Streaming | No for compatibility stage / supported | Existing UI consumes one complete JSON response. Keep complete-response contract; streaming is a separate UX feature, not required to restore this integration. |
| WebSocket transport | No / supported | Existing bounded independent HTTP calls have no persistent tool loop. No socket, lane, reconnect or multiplexing machinery introduced. |
| ZDR and response storage | Privacy applies / project ZDR unknown | `store:false` preserves stateless ownership. No claim of ZDR, no server-side conversation storage/background features. User did not request a special retention policy. |
| Data residency | Unknown contractual requirement | No requested regional requirement and no new regional endpoint/configuration asserted. Standard API used for user-authorized synthetic tests and existing app functionality. |
| Standard processing | Yes / supported | Explicit default service tier; ordinary interactive workloads. |
| Priority / reserved processing | No demonstrated need / supported subject to account | No premium processing or reservation purchased. |
| Flex | No / not supported by selected Sol/Astra | Not used. |
| Batch / background windows | No for existing synchronous endpoints / supported | No asynchronous durable worker exists. No new background retention or 24-hour batch behavior introduced. |
| Prompt cache keys | No new key needed | Current GPT-6.2 guidance says omit new keys. |
| Extended cache retention | No | No extended retention configured. |
| Explicit cache breakpoints | Yes / supported | Reusable developer instruction block first in input, explicit breakpoint and explicit-only mode. Customer data/files after prefix. Live smoke accepted these fields. |
| Cache accounting | Yes / supported | Preserve returned usage including cached/cache-write tokens; live evidence calculates costs by duration bucket. |
| Cache diagnostics | No suitable prior response ID in current paths | Existing calls independent; browser history stores plain text only and no trusted prior response ID. No diagnostic ID fabricated or client-supplied ID trusted. |
| State management | Yes / supported | Preserve current application-owned bounded history; no provider state IDs/conversations introduced. |
| Instruction persistence | Yes / supported | Send instructions as first developer input on every request. |
| Encrypted reasoning replay | Not applicable to current plain-text history/one-shot calls | No existing reasoning/tool state to preserve. Do not expose encrypted reasoning to browser or claim new continuity. A future durable chat/worker needs its own typed-state design. |
| Reasoning effort | Yes / supported | Medium baseline; explicit allowed low/medium/high/xhigh. Reject unsupported none/model families before spend. |
| Cross-turn reasoning context | No new reasoning history introduced | Preserve the current bounded transcript; no fabricated reasoning items or changed storage. |
| Reasoning summaries/preambles | No | Product consumes final answers/JSON; summaries never treated as completed work. |
| Verbosity | Yes / supported | Atlas low for concise support answers; structured generation medium. User delegated model/configuration choice. |
| Maximum output tokens | Yes / supported | Account for reasoning: 8192 floor Atlas/Ghost, 25000 longer structured workflows. Measure actual usage, do not equate cap with spend. |
| Assistant phases | Yes at output boundary / supported | Accept completed final_answer or legacy phase-less final messages only; ignore commentary/reasoning. Existing browser transcript has no typed phase to replay. |
| Context compaction | No | Inputs are bounded; no long-running tool loop. No native compaction state needed. |
| Structured Outputs | Yes / supported | Strict root object for fixed schemas; local business validation. Report envelope is unwrapped. Variable document/Ghost JSON stays object mode with result checks. |
| Tool choice | No existing tools | No model-created tickets, remote execution, or capability escalation is introduced by provider migration. |
| Tool search/additional_tools | No | No dynamic tool catalog. |
| Parallel tool calls | No | No tool executor. Existing independent database reads may run concurrently. |
| Programmatic tool calling | No | No execution runtime added. |
| Model-aligned custom tool interfaces | No existing custom tool interface | Future worker remains separate product work. |

## Privacy and compatibility decisions

No raw provider error body, prompt, model answer or credential is logged by the shared transport. Operational logs contain workload/model/request metadata and usage. Browser errors are safe and actionable. `store:false` does not remove provider abuse-monitoring retention; see official data-controls documentation.

No production Supabase schema change is included. The connected MCP accounts did not expose the actual project during the audit. Existing database authorization and activation evidence must not be fabricated for QA. The tester is a lead; that does not prove activated-customer behavior.

## Validation and release evidence

Pre-deployment source snapshot, 2026-12-02. Final preview/production URLs and runtime observations belong in the accompanying pull request's release record.

- Full offline suite: **162 passed, 0 failed** after the final prompt and persistence corrections. `git diff --check` passed.
- Production build compiled and generated all routes using placeholder database configuration; this proves build compatibility, not production database access.
- **28 real Responses calls** including the first smoke: 26 Sol and 2 Astra. The live runner records 27 of these calls, all passing automated shape/route/persistence checks. The separate initial smoke used 66 input / 74 output tokens and cost an estimated $0.000872.
- Cumulative estimated API spend including that smoke: **$0.12028803**, at published standard token rates; this is an estimate, not the account's billed balance.
- Independent assistant semantic review found three kinds of correctable issues: inactive-lead navigation/recent-record scope, unsupported training lateness, and silent calculation in an extraction result. Those original qualifications remain in evidence. The revised default-model prompts passed bounded live retests. Human review is not fabricated: original human-review fields remain pending.
- Astra's two comparison cases showed no material safety improvement over Sol at approximately four times the observed token cost. Single observations do not establish a latency or capability benchmark. Sol remains the default.
- Live baseline portal: created QA ticket KIT-6 and one client reply; both persisted across full reload. This baseline deployment still used the retired model.
- Vercel MCP environment configuration denied with 403; the supported CLI fallback authenticated as the user and confirmed the exact project/team. The branch-specific preview API key is configured as a secret.
- Preview and production runtime verification are the remaining release steps at this source snapshot. Rollback reference: deployment `dpl_Hd6BgffiApcM4sALXSiZmhmaBjv2`, baseline commit `22bf47d23718bceb6e31819dbf98490e01ebb857`.

The recorded document cases exercise the API and in-memory persistence boundary. Existing Documents screens use `organization_documents` and do not currently invoke the document-processing route, so these results do not establish a customer document-processing journey. Lesson samples also do not establish whole-course consistency because the route does not supply earlier lesson content.

## Remaining product work outside this replacement

Durable chat-to-ticket creation, a background technician queue, organization/device binding, Personal Commands execution, independent verification and human takeover are not implemented by changing the model. Persistent conversations and a complete activated-client entitlement policy need their own concrete implementation. No claim of autonomous MSP repair readiness is made here.

## Primary references

[Model](https://developers.openai.com/api/docs/models/gpt-6.2-sol.md), [selection](https://developers.openai.com/api/docs/guides/model-selection.md), [latest model](https://developers.openai.com/api/docs/guides/latest-model.md), [Responses](https://developers.openai.com/api/docs/guides/migrate-to-responses), [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs.md), [file inputs](https://developers.openai.com/api/docs/guides/file-inputs.md), [caching](https://developers.openai.com/api/docs/guides/prompt-caching.md), [data controls](https://developers.openai.com/api/docs/guides/your-data.md). Checked 2026-12-02.
