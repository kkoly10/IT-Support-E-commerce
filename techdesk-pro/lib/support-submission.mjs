// A request is committed when save succeeds. Optional work must never turn
// that success into a retry of the insert. This coordinator lives for one form
// instance; database-level idempotency would be needed across page reloads.
export function createTicketSubmission({ save, afterSave }) {
  let pending = null
  let committed = null

  return function submit(input) {
    if (pending) return pending
    if (committed) return Promise.resolve(committed)

    pending = (async () => {
      const ticket = await save(input)
      if (!ticket?.id) throw new Error('The support request could not be confirmed. Please check your requests before retrying.')
      committed = { ticket }

      try {
        const details = await afterSave?.(ticket, input)
        committed = { ...details, ticket }
      } catch (error) {
        // The caller can still open the saved request if optional follow-up
        // work fails (including a rejected post-create AI fetch).
        committed = { ...committed, postSaveError: error }
      }

      return committed
    })().finally(() => { pending = null })

    return pending
  }
}

// Preserve the exact draft until the database acknowledges the write. A
// transport failure can be ambiguous, so do not claim it definitely failed.
export async function submitSupportReply({ draft, save }) {
  try {
    const { error } = await save(draft.trim())
    if (error) {
      return {
        sent: false,
        draft,
        error: 'Your reply could not be sent. Your draft is still here; please try again.',
      }
    }
    return { sent: true, draft: '', error: null }
  } catch {
    return {
      sent: false,
      draft,
      error: 'We could not confirm whether your reply was sent. Your draft is still here; check the conversation before retrying.',
    }
  }
}
