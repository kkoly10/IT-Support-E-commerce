// File: app/api/ai/course-lesson/route.js (new — mkdir -p app/api/ai/course-lesson)

import { requireUser } from '../../../../lib/supabase/route-auth'
import { createAiJson, aiErrorResponse } from '../../../../lib/ai/openai'
import { COURSE_LESSON_FORMAT, validateCourseLesson } from '../../../../lib/ai/schemas'

export const maxDuration = 120

export async function POST(request) {
  try {
    const auth = await requireUser()
    if (auth.error) return Response.json({ error: auth.error }, { status: auth.status })

    const { courseTitle, lessonNumber, totalLessons, category } = await request.json()
    if (typeof courseTitle !== 'string' || !courseTitle.trim() ||
        !Number.isInteger(lessonNumber) || !Number.isInteger(totalLessons) ||
        lessonNumber < 1 || totalLessons < lessonNumber ||
        (category != null && typeof category !== 'string')) {
      return Response.json({ error: 'Invalid or missing lesson details' }, { status: 400 })
    }

    const isLastLesson = lessonNumber === totalLessons

    const response = await createAiJson({
      workload: 'course_lesson',
      maxOutputTokens: 25000,
      format: COURSE_LESSON_FORMAT,
      instructions: `You are creating employee training content for a business IT training platform called Kocre IT Services Academy. The content should be professional, practical, and easy to understand for non-technical employees.

Write lesson ${lessonNumber} of ${totalLessons} for the course "${courseTitle}" (category: ${category || 'General IT'}).

${isLastLesson ? 'This is the FINAL lesson. Include a comprehensive quiz at the end.' : 'This is a regular lesson.'}

Respond in this exact JSON format:
{
  "lesson_title": "Clear lesson title",
  "lesson_number": ${lessonNumber},
  "content": [
    {
      "type": "text",
      "heading": "Section heading",
      "title": null,
      "body": "Clear, practical explanation. Use simple language. 2-3 paragraphs max per section."
    },
    {
      "type": "tip",
      "heading": null,
      "title": null,
      "body": "A practical tip or best practice"
    },
    {
      "type": "warning",
      "heading": null,
      "title": null,
      "body": "Important warning or common mistake to avoid"
    },
    {
      "type": "example",
      "heading": null,
      "title": "Real-World Example",
      "body": "A relatable workplace scenario"
    }
  ],
  "key_takeaways": ["3-4 bullet point takeaways from this lesson"],
  ${isLastLesson ? `"quiz": [
    {
      "question": "Clear question text",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correct": 0,
      "explanation": "Why this answer is correct"
    }
  ]` : `"quiz": null`}
}

${isLastLesson ? 'Include 5-8 quiz questions covering the entire course, not just this lesson. Mix difficulty levels.' : ''}
Return ONLY valid JSON.`,
      input: [
        {
          role: 'user',
          content: `Generate lesson ${lessonNumber} of ${totalLessons} for "${courseTitle}". Make it practical and engaging.`
        }
      ],
    })
    const parsed = validateCourseLesson(response.data, { lessonNumber, isLastLesson })
    return Response.json(parsed)

  } catch (err) {
    console.error('Course lesson generation failed:', { code: err.code || 'course_lesson_failed' })
    return aiErrorResponse(err, 'Failed to generate the lesson. Please try again.')
  }
}
