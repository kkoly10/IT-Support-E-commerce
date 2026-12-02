import { supportHandlers } from '../../../../../lib/support/runtime.js'
export async function GET(request, { params }) { return supportHandlers.readTicket(request, (await params).id) }
