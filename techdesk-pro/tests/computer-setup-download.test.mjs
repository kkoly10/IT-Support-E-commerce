import test from 'node:test'
import assert from 'node:assert/strict'
import { computerSetupDownload } from '../lib/computer-setup-download.mjs'

const organizationId = '11111111-1111-4111-8111-111111111111'
const enrollmentId = '22222222-2222-4222-8222-222222222222'
const context = { organizationId, enrollmentId, platform: 'win32', now: 1800000000000 }
const installation = { protocolVersion: 2, url: 'https://connection.example.test', invitation: 'a'.repeat(43), expiresAt: context.now + 3600000, platform: 'win32', organizationId, enrollmentId }

test('connection download binds the file to the selected organization, enrollment and operating system', () => {
  const file = computerSetupDownload(installation, context)
  assert.equal(file.filename, `kocre-support-${enrollmentId}.pcdevice`)
  assert.deepEqual(JSON.parse(file.content), installation)
  for (const changed of [{ organizationId: enrollmentId }, { enrollmentId: organizationId }, { platform: 'darwin' }]) {
    assert.throws(() => computerSetupDownload({ ...installation, ...changed }, context), /could not be verified/)
  }
})

test('expired or malformed connection replies cannot become installable files', () => {
  for (const changed of [{ expiresAt: context.now }, { expiresAt: String(installation.expiresAt) }, { invitation: 'bad' }, { invitation: 'a'.repeat(42) }, { invitation: 'a'.repeat(44) }, { protocolVersion: 1 }, { url: 'http://connection.example.test' }, { url: 'https://user:password@connection.example.test' }, { url: 'https://connection.example.test/?token=private' }, { url: 'https://connection.example.test/#private' }, { url: 'https://connection.example.test/other' }]) {
    assert.throws(() => computerSetupDownload({ ...installation, ...changed }, context), /could not be verified/)
  }
})

test('the file contains only the connection contract and never extra server credentials or diagnostics', () => {
  const file = computerSetupDownload({ ...installation, serviceToken: 'private-server-credential', debug: { secret: 'private-log' } }, context)
  assert.deepEqual(JSON.parse(file.content), installation)
  assert.equal(file.content.includes('private-server-credential'), false)
  assert.equal(file.content.includes('private-log'), false)
})
