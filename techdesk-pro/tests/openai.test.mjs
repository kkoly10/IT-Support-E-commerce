import test from 'node:test'
import assert from 'node:assert/strict'
import { AiProviderError, createAiResponse, createAiJson, extractResponseText, getAiModel, aiErrorResponse } from '../lib/ai/openai.js'

const originalKey = process.env.OPENAI_API_KEY
test.before(() => { process.env.OPENAI_API_KEY = 'test-key-not-a-real-secret' })
test.after(() => {
  if (originalKey === undefined) delete process.env.OPENAI_API_KEY
  else process.env.OPENAI_API_KEY = originalKey
})
const completed = (text, extras = {}) => ({
  id: 'resp_test', model: 'gpt-6.2-sol', status: 'completed',
  output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10 },
  ...extras,
})
const options = { instructions: 'Return the answer as requested.', input: 'A synthetic question.', workload: 'test' }
const quiet = { info() {}, error() {} }

test('Responses request uses the selected model, native controls and stateless storage, with no legacy headers', async () => {
  const logs = []
  let sent
  const response = await createAiResponse(options, {
    fetchImpl: async (url, init) => {
      sent = { url, ...init, body: JSON.parse(init.body) }
      return Response.json(completed('Useful answer'))
    }, logger: { info: (...args) => logs.push(args) },
  })
  assert.equal(sent.url, 'https://api.openai.com/v1/responses')
  assert.equal(sent.body.model, 'gpt-6.2-sol')
  assert.equal(sent.body.store, false)
  assert.equal(sent.body.service_tier, 'default')
  assert.equal(sent.body.reasoning.effort, 'medium')
  assert.equal(sent.body.text.verbosity, 'medium')
  assert.equal(sent.body.max_output_tokens, 8192)
  assert.equal(sent.body.input[0].role, 'developer')
  assert.equal(sent.body.input[1].content, options.input)
  assert.equal(sent.headers['x-api-key'], undefined)
  assert.equal(sent.headers['anthropic-version'], undefined)
  assert.equal(sent.body.temperature, undefined)
  assert.equal(response.text, 'Useful answer')
  assert.deepEqual(response.usage, completed('').usage)
  assert.equal(JSON.stringify(logs).includes(options.input), false)
  assert.equal(JSON.stringify(logs).includes('test-key'), false)
})

test('model/workload overrides and permitted reasoning are explicit; incompatible models fail before spend', async () => {
  const previous = process.env.OPENAI_MODEL_TEST
  process.env.OPENAI_MODEL_TEST = 'gpt-6.2-astra'
  try {
    assert.equal(getAiModel('test'), 'gpt-6.2-astra')
    assert.equal(getAiModel('test', 'gpt-6.2-sol'), 'gpt-6.2-sol')
    let called = false
    const fetchImpl = async (_, init) => {
      called = true
      const body = JSON.parse(init.body)
      assert.equal(body.model, 'gpt-6.2-astra')
      assert.equal(body.reasoning.effort, 'low')
      return Response.json(completed('Answer', { model: 'gpt-6.2-astra' }))
    }
    await createAiResponse({ ...options, reasoningEffort: 'low' }, { fetchImpl, logger: quiet })
    assert.equal(called, true)
    called = false
    await assert.rejects(createAiResponse({ ...options, model: 'retired-or-unsupported' }, { fetchImpl }), { code: 'ai_model_configuration' })
    await assert.rejects(createAiResponse({ ...options, reasoningEffort: 'none' }, { fetchImpl }), { code: 'ai_request_configuration' })
    assert.equal(called, false)
  } finally {
    if (previous === undefined) delete process.env.OPENAI_MODEL_TEST
    else process.env.OPENAI_MODEL_TEST = previous
  }
})

test('only completed final text is accepted; intermediate reasoning and commentary do not become the result', () => {
  const response = completed('', { output: [
    { type: 'reasoning', summary: [{ text: 'Hidden or summarized reasoning' }] },
    { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Working...' }] },
    { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed', content: [
      { type: 'output_text', text: 'First part' }, { type: 'output_text', text: 'Second part' },
    ] },
  ] })
  assert.equal(extractResponseText(response), 'First part\nSecond part')
  for (const status of ['incomplete', 'failed', 'in_progress']) {
    assert.throws(() => extractResponseText({ ...response, status }), { code: 'ai_incomplete' })
  }
  assert.throws(() => extractResponseText(completed('partial', { output: [{ type: 'message', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'partial' }] }] })), { code: 'ai_incomplete' })
  assert.throws(() => extractResponseText(completed('', { output: {} })), { code: 'ai_empty_response' })
  assert.throws(() => extractResponseText(completed('', { output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'No' }] }] })), { code: 'ai_refused' })
})

test('structured results reject malformed/scalar/array output and preserve native schema configuration', async () => {
  const schema = { type: 'json_schema', name: 'answer', strict: true, schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } }
  const result = await createAiJson({ ...options, format: schema }, {
    logger: quiet,
    fetchImpl: async (_, init) => {
      assert.deepEqual(JSON.parse(init.body).text.format, schema)
      return Response.json(completed('{"answer":"yes"}'))
    },
  })
  assert.deepEqual(result.data, { answer: 'yes' })
  for (const text of ['not JSON', '```json\n{}\n```', 'null', 'false', '12', '[]']) {
    await assert.rejects(createAiJson(options, { logger: quiet, fetchImpl: async () => Response.json(completed(text)) }), AiProviderError)
  }
})

test('provider failures are bounded and safe; raw bodies and credential values never reach callers or logs', async () => {
  const logs = []
  for (const status of [400, 401, 403, 404, 429, 500, 503]) {
    try {
      await createAiResponse(options, { logger: { error: (...args) => logs.push(args) }, fetchImpl: async () => new Response('secret echoed request body', { status }) })
      assert.fail('Provider failure must throw')
    } catch (error) {
      assert.ok(error instanceof AiProviderError)
      const publicResult = await aiErrorResponse(error).json()
      assert.equal(JSON.stringify(publicResult).includes('secret'), false)
      assert.ok(error.status >= 500)
    }
  }
  assert.equal(JSON.stringify(logs).includes('secret'), false)
  for (const name of ['TimeoutError', 'AbortError', 'TypeError']) {
    await assert.rejects(createAiResponse(options, { logger: quiet, fetchImpl: async () => { const e = new Error('sensitive network detail'); e.name = name; throw e } }), { code: name === 'TypeError' ? 'ai_connection' : 'ai_timeout' })
  }
  await assert.rejects(createAiResponse(options, { logger: quiet, fetchImpl: async () => new Response('<html>broken</html>') }), { code: 'ai_invalid_response' })
  for (const name of ['TimeoutError', 'AbortError']) {
    await assert.rejects(createAiResponse(options, { logger: quiet, fetchImpl: async () => ({
      ok: true, json: async () => { const e = new Error('body timed out'); e.name = name; throw e },
    }) }), { code: 'ai_timeout', status: 504 })
  }
})

test('missing key stops before network and unknown internal failures use a safe fallback', async () => {
  const saved = process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEY
  try {
    await assert.rejects(createAiResponse(options, { fetchImpl: async () => assert.fail('must not call provider') }), { code: 'ai_not_configured' })
  } finally { process.env.OPENAI_API_KEY = saved }
  assert.deepEqual(await aiErrorResponse(new Error('private data'), 'Safe failure').json(), { error: 'Safe failure' })
})

test('native PDF and image inputs are forwarded intact', async () => {
  const input = [{ role: 'user', content: [
    { type: 'input_file', filename: 'qa.pdf', file_data: 'data:application/pdf;base64,cWE=' },
    { type: 'input_image', image_url: 'data:image/png;base64,cWE=', detail: 'high' },
    { type: 'input_text', text: 'Summarize these synthetic files.' },
  ] }]
  await createAiResponse({ ...options, input }, { logger: quiet, fetchImpl: async (_, init) => {
    assert.deepEqual(JSON.parse(init.body).input[1], input[0])
    return Response.json(completed('Summary'))
  } })
})
