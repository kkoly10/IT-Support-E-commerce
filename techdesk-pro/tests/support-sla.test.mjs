import test from 'node:test'
import assert from 'node:assert/strict'
import { getFirstAgentReplyAt } from '../lib/sla.js'

test('promoted general chat and saved receipts do not satisfy a later support response', () => {
  const messages = [
    { sender_type: 'ai', is_internal_note: false, created_at: '2026-12-02T10:00:00Z' },
    { sender_type: 'system', is_internal_note: false, created_at: '2026-12-02T11:00:01Z' },
    { sender_type: 'ai', is_internal_note: true, created_at: '2026-12-02T11:00:02Z' },
  ]
  assert.equal(getFirstAgentReplyAt(messages, '2026-12-02T11:00:00Z'), null)
  messages.push({ sender_type: 'agent', is_internal_note: false, created_at: '2026-12-02T11:05:00Z' })
  assert.equal(getFirstAgentReplyAt(messages, '2026-12-02T11:00:00Z'), '2026-12-02T11:05:00Z')
})

test('legacy callers retain earliest public response behavior; invalid dates never count', () => {
  const messages = [
    { sender_type: 'ai', created_at: 'not-a-date', is_internal_note: false },
    { sender_type: 'agent', created_at: '2026-12-02T11:05:00Z', is_internal_note: false },
    { sender_type: 'ai', created_at: '2026-12-02T11:00:00Z', is_internal_note: false },
  ]
  assert.equal(getFirstAgentReplyAt(messages), '2026-12-02T11:00:00Z')
  assert.equal(getFirstAgentReplyAt(messages, '2026-12-02T11:00:00Z'), '2026-12-02T11:00:00Z')
})
