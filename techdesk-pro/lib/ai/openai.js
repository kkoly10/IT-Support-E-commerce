// Server-only OpenAI Responses boundary. Keep credentials and provider payloads
// out of client responses and logs. Callers own authorization and persistence.
export const DEFAULT_OPENAI_MODEL = 'gpt-6.2-sol'
const SUPPORTED_MODELS = new Set(['gpt-6.2-sol', 'gpt-6.2-astra'])
const REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh'])
const VERBOSITIES = new Set(['low', 'medium', 'high'])
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'

export class AiProviderError extends Error {
  constructor(message, { status = 502, code = 'ai_unavailable', retryable = false } = {}) {
    super(message)
    this.name = 'AiProviderError'
    this.status = status
    this.code = code
    this.retryable = retryable
  }
}

export function getAiModel(workload = 'default', override) {
  const setting = `OPENAI_MODEL_${workload.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
  const model = override || process.env[setting] || process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL
  // A model change must use verified request controls. Fail clearly rather than
  // silently forwarding unsupported parameters to an arbitrary model family.
  if (!SUPPORTED_MODELS.has(model)) {
    throw new AiProviderError('The AI model configuration needs attention.', {
      status: 503, code: 'ai_model_configuration',
    })
  }
  return model
}

export function extractResponseText(response) {
  if (response?.status !== 'completed' || response?.error) {
    throw new AiProviderError('The AI response did not finish. Please try again.', {
      code: 'ai_incomplete', retryable: true,
    })
  }
  const output = Array.isArray(response.output) ? response.output : []
  const messages = output.filter((item) => item?.type === 'message' && item.role === 'assistant')
  if (messages.some((item) => item.status && item.status !== 'completed')) {
    throw new AiProviderError('The AI response did not finish. Please try again.', {
      code: 'ai_incomplete', retryable: true,
    })
  }
  const blocks = messages.flatMap((item) => Array.isArray(item.content) ? item.content : [])
  if (blocks.some((block) => block?.type === 'refusal')) {
    throw new AiProviderError('AI assistance could not complete this request. Please contact support.', {
      code: 'ai_refused',
    })
  }
  // Ignore reasoning summaries, tool calls, and intermediate commentary. Only
  // final assistant output is eligible to be shown or persisted as a result.
  const text = messages
    .filter((item) => !item.phase || item.phase === 'final_answer')
    .flatMap((item) => Array.isArray(item.content) ? item.content : [])
    .filter((block) => block?.type === 'output_text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
  if (!text) {
    throw new AiProviderError('AI assistance returned no answer. Please try again.', {
      code: 'ai_empty_response', retryable: true,
    })
  }
  return text
}

function providerFailure(status) {
  if (status === 429) {
    return new AiProviderError('AI assistance is busy or temporarily unavailable. Please try again shortly.', {
      status: 503, code: 'ai_capacity', retryable: true,
    })
  }
  if (status === 401 || status === 403 || status === 404) {
    return new AiProviderError('AI assistance is temporarily unavailable. Please contact support.', {
      status: 503, code: 'ai_configuration',
    })
  }
  return new AiProviderError('AI assistance is temporarily unavailable. Please try again.', {
    status: 502, code: 'ai_provider_error', retryable: status >= 500,
  })
}

export async function createAiResponse({
  instructions,
  input,
  workload = 'default',
  model: modelOverride,
  reasoningEffort = process.env.OPENAI_REASONING_EFFORT || 'medium',
  verbosity = 'medium',
  maxOutputTokens = 8192,
  format,
}, { fetchImpl = globalThis.fetch, timeoutMs = 90000, logger = console } = {}) {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) {
    throw new AiProviderError('AI assistance is not configured yet. Please contact support.', {
      status: 503, code: 'ai_not_configured',
    })
  }
  const model = getAiModel(workload, modelOverride)
  if (!REASONING_EFFORTS.has(reasoningEffort) || !VERBOSITIES.has(verbosity) ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 128000) {
    throw new AiProviderError('The AI request configuration needs attention.', {
      status: 503, code: 'ai_request_configuration',
    })
  }
  const inputs = typeof input === 'string' ? [{ role: 'user', content: input }] : input
  if (!Array.isArray(inputs) || inputs.length === 0 || typeof instructions !== 'string' || !instructions.trim()) {
    throw new AiProviderError('The AI request could not be prepared.', { code: 'ai_invalid_input' })
  }
  const body = {
    model,
    // Existing workflows own their context. Do not introduce stored provider
    // conversations. This flag is not a claim of Zero Data Retention.
    store: false,
    service_tier: 'default',
    reasoning: { effort: reasoningEffort },
    text: { verbosity, ...(format ? { format } : {}) },
    max_output_tokens: maxOutputTokens,
    input: [
      {
        role: 'developer',
        content: [{
          type: 'input_text', text: instructions,
          prompt_cache_breakpoint: { mode: 'explicit' },
        }],
      },
      ...inputs,
    ],
    // Cache only the instruction prefix, not changing customer input or files.
    prompt_cache_options: { mode: 'explicit' },
  }
  const start = Date.now()
  let response
  try {
    response = await fetchImpl(OPENAI_RESPONSES_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    throw new AiProviderError(timedOut
      ? 'AI assistance took too long. Please try again.'
      : 'AI assistance could not connect. Please try again.', {
      status: timedOut ? 504 : 502,
      code: timedOut ? 'ai_timeout' : 'ai_connection', retryable: true,
    })
  }
  if (!response.ok) {
    // Provider error bodies can contain echoed request data. Do not log or
    // return them. Metadata is sufficient to locate the provider request.
    logger.error?.('openai_request_failed', {
      workload, model, status: response.status,
      request_id: response.headers?.get?.('x-request-id') || null,
      latency_ms: Date.now() - start,
    })
    throw providerFailure(response.status)
  }
  let result
  try { result = await response.json() } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new AiProviderError('AI assistance took too long. Please try again.', {
        status: 504, code: 'ai_timeout', retryable: true,
      })
    }
    throw new AiProviderError('AI assistance returned an invalid response. Please try again.', {
      code: 'ai_invalid_response', retryable: true,
    })
  }
  const usage = result?.usage || null
  logger.info?.('openai_usage', {
    workload, model: result?.model || model, response_id: result?.id || null,
    status: result?.status || 'unknown', latency_ms: Date.now() - start,
    usage,
  })
  return {
    text: extractResponseText(result),
    model: result.model || model,
    usage,
    id: result.id || null,
  }
}

export async function createAiJson(options, dependencies) {
  const response = await createAiResponse({
    ...options,
    format: options.format || { type: 'json_object' },
  }, dependencies)
  let data
  try { data = JSON.parse(response.text) } catch {
    throw new AiProviderError('AI assistance returned invalid structured output. Please try again.', {
      code: 'ai_invalid_json', retryable: true,
    })
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new AiProviderError('AI assistance returned an unexpected result. Please try again.', {
      code: 'ai_invalid_shape', retryable: true,
    })
  }
  return { ...response, data }
}

export function aiErrorResponse(error, fallback = 'AI assistance could not complete this request.') {
  if (error instanceof AiProviderError) {
    return Response.json({ error: error.message, code: error.code, retryable: error.retryable }, {
      status: error.status,
    })
  }
  return Response.json({ error: fallback }, { status: 500 })
}
