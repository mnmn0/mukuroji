import { expect, test } from 'bun:test'
import { deliverStreamBatch, requireLocalOrigin } from './transport'

test('local workers reject remote, credentialed, and ambiguous AWS origins', () => {
  for (const value of ['https://localhost:4566', 'http://example.com', 'http://localhost.evil.test',
    'http://user:password@localhost:4566', 'http://localhost:4566/path', 'http://localhost:4566?target=remote']) {
    expect(() => requireLocalOrigin(value)).toThrow()
  }
  expect(requireLocalOrigin('http://127.0.0.1:4567/')).toBe('http://127.0.0.1:4567')
})

test('stream fan-out retains the batch after a partial failure and replays it before checkpointing', async () => {
  let checkpoint = '10'
  let calls = 0
  const event = { Records: [{ dynamodb: { SequenceNumber: '11' } }, { dynamodb: { SequenceNumber: '12' } }] }
  const first = async () => { calls += 1; return { batchItemFailures: [] } }
  await expect(deliverStreamBatch(event, [first, async () => ({ batchItemFailures: [{ itemIdentifier: '11' }] })])
    .then((value) => { checkpoint = value ?? checkpoint })).rejects.toThrow()
  expect(checkpoint).toBe('10')
  checkpoint = await deliverStreamBatch(event, [first, async () => ({ batchItemFailures: [] })]) ?? checkpoint
  expect(checkpoint).toBe('12')
  expect(calls).toBe(2)
})
