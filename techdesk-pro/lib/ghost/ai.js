import { createAiJson } from '../ai/openai.js'

export async function askAiJson({ system, userContent, model, maxTokens = 1200 }) {
  const { data } = await createAiJson({
    workload: 'ghost',
    instructions: system,
    input: [{ role: 'user', content: userContent }],
    model,
    // Responses budgets include reasoning as well as the visible JSON.
    maxOutputTokens: Math.max(8192, maxTokens * 2),
  })
  return data
}
