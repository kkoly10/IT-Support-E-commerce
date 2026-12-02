import { supportHandlers } from '../../../../../lib/support/runtime.js'
export async function GET(request, { params }) { return supportHandlers.read(request, (await params).id) }
