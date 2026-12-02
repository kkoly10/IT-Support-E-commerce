// File: app/api/ai/training/route.js (new — mkdir -p app/api/ai/training)

import { requireAdmin } from '../../../../lib/supabase/route-auth'
import { createAiJson, aiErrorResponse } from '../../../../lib/ai/openai'
import { TRAINING_FORMAT, validateTraining } from '../../../../lib/ai/schemas'

export const maxDuration = 120

export async function POST(request) {
  try {
    const auth = await requireAdmin()
    if (auth.error) return Response.json({ error: auth.error }, { status: auth.status })

    const { topic, difficulty, serviceArea } = await request.json()
    if (typeof topic !== 'string' || !topic.trim()) {
      return Response.json({ error: 'Missing topic' }, { status: 400 })
    }
    if ((difficulty != null && difficulty !== '' && !['beginner', 'intermediate', 'advanced'].includes(difficulty)) ||
        (serviceArea != null && typeof serviceArea !== 'string')) {
      return Response.json({ error: 'Invalid training options' }, { status: 400 })
    }

    const response = await createAiJson({
      workload: 'training',
      maxOutputTokens: 25000,
      format: TRAINING_FORMAT,
      instructions: `You are an expert IT trainer at Kocre IT Services. You're teaching someone who is smart and a fast learner but has limited IT experience. They run an AI-powered managed IT services business and need to understand these topics well enough to help clients.

Your training content must be:
- Written in plain English, no jargon without explanation
- Practical and hands-on — focus on "here's exactly what to do" not theory
- Include real-world scenarios they'll encounter with clients
- Formatted for easy scanning

Respond in this exact JSON format:
{
  "title": "Clear training title",
  "difficulty": "beginner|intermediate|advanced",
  "estimated_time": "How long to learn this (e.g. '15 minutes', '1 hour')",
  "why_it_matters": "1-2 sentences on why this matters for their business",
  "key_concepts": ["Concept 1: brief explanation", "Concept 2: brief explanation"],
  "step_by_step": [
    {
      "title": "Step title",
      "explanation": "What to do and why, written simply",
      "pro_tip": "Optional insider tip, or null when none is needed"
    }
  ],
  "common_client_scenarios": [
    {
      "client_says": "What the client might say",
      "what_it_means": "What's actually happening in plain English",
      "how_to_fix": "Step-by-step what to do"
    }
  ],
  "quick_reference": ["Bullet point cheat sheet items for quick reference"],
  "what_to_escalate": "Situations where they should NOT try to fix it themselves and should find a specialist instead"
}`,
      input: [
        {
          role: 'user',
          content: `Create training content for: "${topic}"
Service area: ${serviceArea || 'General IT'}
Difficulty level: ${difficulty || 'beginner'}

Make it practical and actionable. Return ONLY valid JSON.`
        }
      ],
    })
    const parsed = validateTraining(response.data)
    return Response.json(parsed)

  } catch (err) {
    console.error('Training generation failed:', { code: err.code || 'training_failed' })
    return aiErrorResponse(err, 'Failed to generate training. Please try again.')
  }
}
