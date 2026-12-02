import { supportHandlers } from '../../../../../../lib/support/runtime.js'
export const runtime = 'nodejs'
export const maxDuration = 300
export async function POST(request, { params }) { return supportHandlers.action(request, (await params).id) }
