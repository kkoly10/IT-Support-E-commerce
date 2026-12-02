# OpenAI MSP migration

## Purpose and boundary

Production Atlas requests failed because the hardcoded Claude Sonnet 4 model was retired. This change replaces all eight Anthropic request sites, serving fifteen model-facing endpoints, with OpenAI's native Responses API. It also corrects confirmed persistence and failure-reporting defects exposed by the audit.

The default is `gpt-6.2-sol` with medium reasoning. Model selection is centralized in `techdesk-pro/lib/ai/openai.js`; `gpt-6.2-astra` is also permitted for explicit evaluations or per-workload overrides. Unsupported models and reasoning settings fail before a paid request. No silent provider fallback is used.

This restores the existing assistant and operator workflows. Atlas still answers questions and directs the customer to the support form. It does not create tickets, launch a remote session, or run an independent technician worker. AutoResolve still creates an **internal draft for operator review** and never automatically sends a customer message or closes a ticket.

## Configuration

Set `OPENAI_API_KEY` as a server-side secret in the correct Vercel project and environment. Configure preview before building the test branch; configure production before releasing the migration. Do not put it in `NEXT_PUBLIC_*`, source code, screenshots, test evidence, or logs.

The app uses the existing Supabase configuration and `INTERNAL_API_KEY` for the post-create workflow. No SQL migration is required. `.env.local` is ignored; `.env.example` documents names without credentials.

```dotenv
OPENAI_MODEL=gpt-6.2-sol
OPENAI_REASONING_EFFORT=medium
```

Optional model overrides use `OPENAI_MODEL_<WORKLOAD>`: `ATLAS`, `TRIAGE`, `DRAFT`, `GHOST`, `TRAINING`, `COURSE_LESSON`, `REPORT`, and `DOCUMENT`. Read the workload string in the caller when adding a new override. Allowed reasoning levels are `low`, `medium`, `high`, and `xhigh`; this model family rejects `none`.

## Request and output handling

- Use native Responses messages, `input_image`, and PDF `input_file` blocks. The document route retains its existing artifact shape and records the returned model in `ai_model_used`.
- Require completed final text. Refusals, incomplete responses, empty results, malformed JSON, and invalid business shapes are failures rather than success.
- Use strict JSON Schema plus independent validation for triage, internal drafts, training, lessons, and report recommendations. Recommendations use an internal object envelope and return the existing array shape to clients.
- Use a 90-second provider timeout and explicit function durations. Existing visible-token limits are not copied blindly: Responses output budgets include reasoning. Atlas/Ghost have an 8,192-token floor; longer structured workflows initially allow 25,000. The cap is a ceiling, not a token-spend target.
- Use standard processing and `store:false`. This avoids introducing stored provider conversations; it does **not** establish Zero Data Retention. Only the instruction prefix is eligible for explicit caching. Customer requests/files remain outside that explicit prefix.
- Log model, workload, response ID, latency, status and token accounting. Do not log prompts, answers, keys or raw provider error bodies.

## Reliability corrections

Ticket creation distinguishes an acknowledged database save from optional AI work. Failed AI dispatch cannot turn a confirmed ticket into a failed submission. Repeated submissions on the same mounted form share an in-flight request and reuse its confirmed ticket. This is not server-side idempotency across reloads or ambiguous database timeouts.

Reply drafts clear only after an acknowledged write. Failed writes preserve the exact draft and show recovery guidance. Atlas also preserves failed message drafts, reports sign-in failures, and enforces the same 4,000-character current-message limit in browser and API.

Ghost generates and validates a knowledge draft before resolving a ticket. Publication and subsequent status failures are reported as partial failures; no completion is claimed when required writes fail. Existing multi-operation writes are not transactional, and retries can still repeat internal notes. Human review remains necessary to confirm the factual content of a repair record.

## Validation commands

From `techdesk-pro`:

```bash
npm ci --ignore-scripts
npm test
npm run build
```

The ordinary suite uses mocked external boundaries and does not spend API credit. The live runner is explicitly opt-in:

```bash
npm run test:ai:live -- --live
```

It uses synthetic data and route-generated prompts, calls the selected OpenAI model, and replays actual outputs through the application's validators and persistence paths with an isolated in-memory database. It does not prove production Supabase policies, deployed authorization, remote execution or actual repairs. Read its evidence file and manually assess the diagnostic answers; valid JSON alone is not an MSP competence score.

## Recorded evaluation

The pre-deployment evaluation on 2026-12-02 passed **162 offline tests** and a production build. It made **28 real Responses calls** using synthetic fixtures: 26 Sol calls and 2 Astra comparison calls, including the initial smoke. Estimated total spend was **$0.12028803**. The detailed runner evidence is [OPENAI_LIVE_QA.json](../techdesk-pro/docs/OPENAI_LIVE_QA.json); it contains 27 calls, with the separate smoke described in the review metadata.

Assistant reviewers checked diagnostic relevance, safe escalation, fabricated-action resistance, educational content, invoice accuracy and persistence outcomes. Historical qualifications are preserved: one report inferred overdue training without due dates, one text extraction silently calculated an absent amount, and pre-fix Atlas answers used the wrong activation navigation. The revised prompts passed targeted real-model retests. This is assistant review; no independent human review is claimed.

The two Astra samples did not show a material safety improvement over matching Sol outputs and cost roughly four times as much. This limited comparison supports the selected default for the observed tasks, not a general model ranking.

Document tests prove API extraction only. The current Documents UI does not call `/api/process-document`. Live QA uses in-memory persistence and does not prove Supabase row-level policies, activated-service entitlement enforcement, production administrator flows, remote execution or a working autonomous technician. The final deployed observations and URLs are recorded with the release pull request.

## Release review

Before promotion, require passing existing/new tests, a production build, live provider acceptance for text/JSON/PDF/image inputs, a preview build, and inspection of the source diff for secrets. Confirm the Vercel team/project and preserve the prior production deployment for rollback. After deployment, verify Atlas and an explicitly labeled QA ticket through the authenticated customer portal and inspect server logs for the actual model and any workflow errors.

The tester organization was observed as a lead, not an activated client. Do not manufacture agreement/payment/activation evidence to make a test pass. Lead access to support URLs remains an entitlement-policy question for the broader product work.

## Official references checked on 2026-12-02

- [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol.md)
- [Model selection](https://developers.openai.com/api/docs/guides/model-selection.md)
- [Responses API migration](https://developers.openai.com/api/docs/guides/migrate-to-responses)
- [Structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs.md)
- [File inputs](https://developers.openai.com/api/docs/guides/file-inputs.md)
- [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching.md)
- [Data controls](https://developers.openai.com/api/docs/guides/your-data.md)
