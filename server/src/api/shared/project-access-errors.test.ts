import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { ProjectDataError } from '../../modules/directory'
import { toProjectDataErrorResponse } from './project-access'

test('reports a schedule baseline switched during a Work Item edit as a reloadable conflict', async () => {
  const app = new Hono()
  app.get('/', (c) => toProjectDataErrorResponse(c, new ProjectDataError(
    409,
    'ScheduleBaselineChanged',
    'The Project schedule baseline changed during the update. Reload and try again.',
  )))

  const response = await app.request('/')

  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({
    code: 'ScheduleBaselineChanged',
    message: 'The Project schedule baseline changed during the update. Reload and try again.',
  })
})

test('reports DynamoDB throttling, which DynamoDB returns as 400, as a retryable 503', async () => {
  const app = new Hono()
  app.get('/', (c) => toProjectDataErrorResponse(c, new ProjectDataError(
    400,
    'ProvisionedThroughputExceededException',
    'Rate of requests exceeds the allowed throughput.',
  )))

  const response = await app.request('/')

  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({
    code: 'ProjectDataThrottled',
    message: 'Project data is temporarily busy.',
  })
})
