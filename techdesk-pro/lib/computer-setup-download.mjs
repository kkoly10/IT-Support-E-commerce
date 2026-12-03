const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

// A connection file is delivered only after an explicit authenticated action.
// Never put it in a URL, routine inventory response, or saved retry payload.
export function computerSetupDownload(installation, { organizationId, enrollmentId, platform, now = Date.now() }) {
  const invalid = () => { throw new Error('The connection file could not be verified. Retry the same setup request.') }
  if (!installation || installation.protocolVersion !== 2 || !uuid.test(organizationId || '') || !uuid.test(enrollmentId || '') ||
    installation.organizationId !== organizationId || installation.enrollmentId !== enrollmentId || installation.platform !== platform ||
    !['win32', 'darwin'].includes(platform) || typeof installation.invitation !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(installation.invitation) || !Number.isSafeInteger(installation.expiresAt) || installation.expiresAt <= now) invalid()
  let origin
  try { origin = new URL(installation.url) } catch { invalid() }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash || !['', '/'].includes(origin.pathname)) invalid()
  const contents = {
    protocolVersion: 2, url: origin.origin, invitation: installation.invitation,
    expiresAt: installation.expiresAt, platform, organizationId, enrollmentId,
  }
  return { filename: `kocre-support-${enrollmentId}.pcdevice`, content: JSON.stringify(contents, null, 2) + '\n' }
}

export function saveComputerSetupDownload(installation, context) {
  const file = computerSetupDownload(installation, context)
  const objectUrl = URL.createObjectURL(new Blob([file.content], { type: 'application/json' }))
  try {
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = file.filename
    link.hidden = true
    document.body.appendChild(link)
    try { link.click() } finally { link.remove() }
  } finally {
    // Allow the browser to begin the download before releasing the short-lived
    // object URL. The invitation is never written to browser storage.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
  }
}
