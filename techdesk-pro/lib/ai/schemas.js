import { AiProviderError } from './openai.js'

const text = { type: 'string' }
const nullableText = { type: ['string', 'null'] }
const boolean = { type: 'boolean' }
const confidence = { type: 'number', minimum: 0, maximum: 1 }
const difficulty = { type: 'string', enum: ['easy', 'medium', 'advanced'] }
const strings = (minItems = 1, maxItems) => ({
  type: 'array', items: text, minItems, ...(maxItems ? { maxItems } : {}),
})
const object = (properties) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})
const format = (name, schema) => ({ type: 'json_schema', name, strict: true, schema })

export const TRIAGE_FORMAT = format('ticket_triage', object({
  ai_category: { type: 'string', enum: [
    'helpdesk', 'accounts_access', 'email_collaboration', 'microsoft_365',
    'google_workspace', 'saas_admin', 'portal_account', 'billing_scope',
    'device_guidance', 'other',
  ] },
  ai_priority_recommendation: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
  ai_difficulty: difficulty,
  ai_estimated_time: text,
  ai_access_needed: boolean,
  ai_can_auto_resolve: boolean,
  ai_confidence: confidence,
  ai_project_flag: boolean,
  ai_escalation_needed: boolean,
  ai_summary: text,
}))

export const AUTO_RESOLVE_FORMAT = format('ticket_draft', object({
  can_resolve: boolean,
  confidence,
  auto_reply: text,
  admin_note: text,
  difficulty,
  estimated_time: text,
}))

export const TRAINING_FORMAT = format('it_training', object({
  title: text,
  difficulty: { type: 'string', enum: ['beginner', 'intermediate', 'advanced'] },
  estimated_time: text,
  why_it_matters: text,
  key_concepts: strings(),
  step_by_step: {
    type: 'array', minItems: 1,
    items: object({ title: text, explanation: text, pro_tip: nullableText }),
  },
  common_client_scenarios: {
    type: 'array', minItems: 1,
    items: object({ client_says: text, what_it_means: text, how_to_fix: text }),
  },
  quick_reference: strings(),
  what_to_escalate: text,
}))

export const COURSE_LESSON_FORMAT = format('course_lesson', object({
  lesson_title: text,
  lesson_number: { type: 'integer', minimum: 1 },
  content: {
    type: 'array', minItems: 1,
    items: object({
      type: { type: 'string', enum: ['text', 'tip', 'warning', 'example'] },
      heading: nullableText,
      title: nullableText,
      body: text,
    }),
  },
  key_takeaways: strings(3, 4),
  quiz: { anyOf: [
    { type: 'null' },
    { type: 'array', minItems: 5, maxItems: 8, items: object({
      question: text,
      options: strings(4, 4),
      correct: { type: 'integer', minimum: 0, maximum: 3 },
      explanation: text,
    }) },
  ] },
}))

// Responses Structured Outputs requires a root object. The report route
// unwraps this envelope to preserve its existing recommendations array.
export const REPORT_FORMAT = format('monthly_recommendations', object({
  recommendations: strings(3, 5),
}))

// Validate the schema subset used above locally as well. A provider boundary
// or mock returning valid JSON must not turn wrong types into persisted facts.
function matchesSchema(value, schema) {
  if (schema.anyOf) return schema.anyOf.some((option) => matchesSchema(value, option))
  if (Array.isArray(schema.type)) {
    return schema.type.some((type) => matchesSchema(value, { ...schema, type }))
  }
  if (schema.enum && !schema.enum.includes(value)) return false
  switch (schema.type) {
    case 'null': return value === null
    case 'boolean': return typeof value === 'boolean'
    case 'string': return typeof value === 'string'
    case 'integer':
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) &&
        (schema.type !== 'integer' || Number.isInteger(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) &&
        (schema.maximum === undefined || value <= schema.maximum)
    case 'array':
      return Array.isArray(value) &&
        (schema.minItems === undefined || value.length >= schema.minItems) &&
        (schema.maxItems === undefined || value.length <= schema.maxItems) &&
        value.every((item) => matchesSchema(item, schema.items))
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        schema.required.every((key) => Object.hasOwn(value, key)) &&
        Object.keys(value).every((key) => Object.hasOwn(schema.properties, key)) &&
        Object.entries(schema.properties).every(([key, property]) => matchesSchema(value[key], property))
    default: return false
  }
}

function invalidShape() {
  throw new AiProviderError('AI assistance returned invalid structured content. Please try again.', {
    code: 'ai_invalid_shape', retryable: true,
  })
}

function validate(data, outputFormat) {
  if (!matchesSchema(data, outputFormat.schema)) invalidShape()
  return data
}

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0

export function validateTriage(data) {
  validate(data, TRIAGE_FORMAT)
  if (!nonempty(data.ai_summary) || !nonempty(data.ai_estimated_time)) invalidShape()
  return data
}

export function validateAutoResolve(data) {
  validate(data, AUTO_RESOLVE_FORMAT)
  if (!nonempty(data.admin_note) || !nonempty(data.estimated_time)) invalidShape()
  return data
}

export function validateTraining(data) {
  validate(data, TRAINING_FORMAT)
  if (!nonempty(data.title) || !nonempty(data.why_it_matters) ||
      !data.key_concepts.every(nonempty) || !data.quick_reference.every(nonempty) ||
      !data.step_by_step.every((step) => nonempty(step.title) && nonempty(step.explanation)) ||
      !data.common_client_scenarios.every((item) =>
        nonempty(item.client_says) && nonempty(item.what_it_means) && nonempty(item.how_to_fix))) invalidShape()
  return data
}

export function validateCourseLesson(data, { lessonNumber, isLastLesson } = {}) {
  validate(data, COURSE_LESSON_FORMAT)
  if (!nonempty(data.lesson_title) || (lessonNumber !== undefined && data.lesson_number !== lessonNumber) ||
      !data.key_takeaways.every(nonempty) ||
      !data.content.every((item) => nonempty(item.body) &&
        (item.type !== 'text' || nonempty(item.heading)) &&
        (item.type !== 'example' || nonempty(item.title))) ||
      (isLastLesson === true && !Array.isArray(data.quiz)) ||
      (isLastLesson === false && data.quiz !== null) ||
      (data.quiz && !data.quiz.every((item) => nonempty(item.question) &&
        nonempty(item.explanation) && item.options.every(nonempty)))) invalidShape()
  return data
}

export function validateReport(data) {
  validate(data, REPORT_FORMAT)
  if (!data.recommendations.every(nonempty)) invalidShape()
  return data
}
