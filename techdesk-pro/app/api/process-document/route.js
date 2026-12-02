// File: app/api/process-document/route.js (new — create folder: mkdir -p app/api/process-document)

import { createClient } from '@supabase/supabase-js'
import { requireAdmin, assertResourceOrg } from '../../../lib/supabase/route-auth'
import { createAiJson, AiProviderError, aiErrorResponse } from '../../../lib/ai/openai'

export const maxDuration = 120

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

const PROCESSING_PROMPTS = {
  invoice_extraction: `You are an invoice processing AI. Extract the following from this document:
- Vendor/Company name
- Invoice number
- Invoice date
- Due date
- Line items (description, quantity, unit price, total)
- Subtotal, tax, and total amount
- Payment terms

Use only values explicitly present in the source document. Return JSON null for any absent or unreadable field. Do not calculate or infer missing values. In particular, leave an unprinted line-item total null even if quantity, unit price, or subtotal makes it calculable; leave an unprinted due date null even when payment terms are given. Preserve printed amounts rather than replacing them with recalculated values.

Return the data as structured JSON.`,

  form_processing: `You are a form processing AI. Extract all fields and their values from this document.
Return the data as structured JSON with field names as keys and their values.`,

  document_summary: `You are a document summarization AI. Provide:
- A concise summary (2-3 paragraphs)
- Key points (bullet list)
- Any action items or important dates mentioned
- Document type/category

Return as structured JSON.`,

  data_entry: `You are a data entry AI. Extract all structured data from this document that could be entered into a spreadsheet.
Return as JSON with:
- headers: array of column names
- rows: array of arrays with the data
- notes: any relevant context`,
}

export async function POST(request) {
  let jobId = null
  let authorizedJob = false
  try {
    const auth = await requireAdmin()
    if (auth.error) return Response.json({ error: auth.error }, { status: auth.status })

    ;({ jobId } = await request.json())
    if (!jobId) {
      return Response.json({ error: 'Missing jobId' }, { status: 400 })
    }

    const { data: job, error: jobErr } = await supabase
      .from('document_jobs')
      .select('*')
      .eq('id', jobId)
      .single()

    if (jobErr || !job) {
      return Response.json({ error: 'Job not found' }, { status: 404 })
    }

    // Tie the job to the caller's org. A no-op for global (staff) admins, but
    // keeps this from becoming an IDOR if access is ever widened beyond staff.
    const orgErr = assertResourceOrg(job.organization_id, auth.profile)
    if (orgErr) return Response.json({ error: orgErr.error }, { status: orgErr.status })
    authorizedJob = true

    const { error: startError } = await supabase
      .from('document_jobs')
      .update({ status: 'processing', error_message: null })
      .eq('id', jobId)
    if (startError) throw new Error('Could not mark the document job as processing.')

    const startTime = Date.now()

    const fileContents = []
    for (const filePath of job.input_files || []) {
      const { data: fileData, error: dlErr } = await supabase.storage
        .from('document-jobs')
        .download(filePath)

      // A result from only some requested files must not be marked complete.
      if (dlErr || !fileData) throw new Error('An input file could not be downloaded. Please try again.')

      // Strip newlines/dashes so a crafted filename can't fake a
      // `--- File: ... ---` separator inside the prompt context.
      const fileName = filePath.split('/').pop().replace(/[\r\n]/g, ' ').replace(/-{3,}/g, '—')
      const mimeType = fileData.type || 'application/octet-stream'

      if (mimeType.startsWith('image/') || mimeType === 'application/pdf') {
        const buffer = await fileData.arrayBuffer()
        const base64 = Buffer.from(buffer).toString('base64')

        if (mimeType === 'application/pdf') {
          fileContents.push({
            type: 'input_file',
            filename: fileName,
            file_data: `data:application/pdf;base64,${base64}`,
            detail: 'high',
          })
        } else {
          fileContents.push({
            type: 'input_image',
            image_url: `data:${mimeType};base64,${base64}`,
            detail: 'high',
          })
        }
      } else {
        const text = await fileData.text()
        fileContents.push({
          type: 'input_text',
          text: `--- File: ${fileName} ---\n${text}`
        })
      }
    }

    if (fileContents.length === 0) {
      const { error: emptyError } = await supabase
        .from('document_jobs')
        .update({
          status: 'failed',
          error_message: 'No valid files could be processed',
        })
        .eq('id', jobId)
      if (emptyError) throw new Error('Could not record the missing-input failure.')

      return Response.json({ error: 'No valid files' }, { status: 400 })
    }

    const systemPrompt = PROCESSING_PROMPTS[job.job_type] || PROCESSING_PROMPTS.document_summary

    const input = [
      {
        role: 'user',
        content: [
          ...fileContents,
          {
            type: 'input_text',
            text: job.description
              ? `Additional instructions: ${job.description}\n\nProcess this document now.`
              : 'Process this document now.'
          }
        ]
      }
    ]

    const aiResult = await createAiJson({
      workload: 'document',
      maxOutputTokens: 25000,
      instructions: systemPrompt,
      input,
      format: { type: 'json_object' },
    })
    if (!aiResult.data || typeof aiResult.data !== 'object' ||
        Array.isArray(aiResult.data) || Object.keys(aiResult.data).length === 0) {
      throw new AiProviderError('AI assistance returned no document result. Please try again.', {
        code: 'ai_invalid_shape', retryable: true,
      })
    }

    const processingTime = Date.now() - startTime

    const outputPath = `${job.organization_id}/results/${jobId}.json`
    const outputData = JSON.stringify({
      job_id: jobId,
      job_type: job.job_type,
      processed_at: new Date().toISOString(),
      processing_time_ms: processingTime,
      result: aiResult.text,
    }, null, 2)

    const { error: uploadError } = await supabase.storage
      .from('document-jobs')
      .upload(outputPath, new Blob([outputData], { type: 'application/json' }), { upsert: true })
    if (uploadError) throw new Error('The document result could not be saved. Please try again.')

    const { error: completeError } = await supabase
      .from('document_jobs')
      .update({
        status: 'completed',
        output_files: [outputPath],
        ai_model_used: aiResult.model,
        processing_time_ms: processingTime,
        completed_at: new Date().toISOString(),
        error_message: null,
      })
      .eq('id', jobId)
    if (completeError) throw new Error('The document result was saved, but the job could not be marked complete.')

    return Response.json({ success: true, jobId })

  } catch (err) {
    console.error('Document processing failed:', { code: err.code || 'document_failed' })

    if (authorizedJob) {
      try {
        const { error: failedError } = await supabase
          .from('document_jobs')
          .update({
            status: 'failed',
            error_message: err instanceof AiProviderError
              ? err.message
              : 'Document processing could not be completed. Please try again.',
          })
          .eq('id', jobId)
        if (failedError) console.error('Could not record document job failure.')
      } catch {
        console.error('Could not record document job failure.')
      }
    }

    return aiErrorResponse(err, 'Document processing could not be completed. Please try again.')
  }
}
