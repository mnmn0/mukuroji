import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { SWRConfig } from 'swr'
import { availabilityOutlookFixture } from '../fixtures'
import { AvailabilityOutlookFieldContainer } from './AvailabilityOutlookFieldContainer'

/** Requests the stubbed outlook endpoint has answered in the current story. */
const outlookRequests: string[] = []

/**
 * Replaces `fetch` with a stub of the outlook endpoint until the story is torn down.
 *
 * @param respond - Builds the answer to the n-th outlook request, counted from 1.
 * @returns Teardown that restores the original `fetch`.
 */
function installOutlookFetch(respond: (count: number) => Promise<Response>) {
  const originalFetch = globalThis.fetch
  outlookRequests.length = 0
  /**
   * Answers only the outlook endpoint and fails any other request.
   *
   * @param input - Requested URL.
   * @returns The stubbed response.
   */
  const stub = async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), globalThis.location.origin)
    if (!url.pathname.endsWith('/me/availability-outlook')) throw new Error(`Unexpected Storybook request: ${url.pathname}`)
    outlookRequests.push(url.search)
    return await respond(outlookRequests.length)
  }
  globalThis.fetch = stub
  return () => {
    globalThis.fetch = originalFetch
  }
}

/**
 * Builds a JSON response.
 *
 * @param status - HTTP status.
 * @param body - Response body.
 * @returns The response.
 */
function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** Storybook metadata for the availability outlook container, with the API stubbed. */
const meta = {
  title: 'Time/AvailabilityOutlookFieldContainer',
  component: AvailabilityOutlookFieldContainer,
  args: {
    accessToken: 'storybook-outlook-token',
    locale: 'ja',
    weekStart: availabilityOutlookFixture.weekStart,
  },
  decorators: [
    (Story) => (
      <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
        <Story />
      </SWRConfig>
    ),
  ],
} satisfies Meta<typeof AvailabilityOutlookFieldContainer>

export default meta

/** Story of the availability outlook container. */
type Story = StoryObj<typeof meta>

/** The outlook shows the loading line, then the week once the API answers. */
export const LoadsThenShowsWeek: Story = {
  beforeEach: () => installOutlookFetch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    return jsonResponse(200, availabilityOutlookFixture)
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('来週の見通しを読み込んでいます…')).toBeVisible()
    await waitFor(() => expect(canvas.queryByText('来週の見通しを読み込んでいます…')).toBeNull())
    await expect(canvas.queryByRole('alert')).toBeNull()
    await expect(outlookRequests).toEqual([`?weekStart=${availabilityOutlookFixture.weekStart}`])
  },
}

/** A failed read offers a reload, and the reload shows the week. */
export const RetriesAfterFailure: Story = {
  beforeEach: () => installOutlookFetch(async (count) => count === 1
    ? jsonResponse(503, { message: 'Calendar time-off request failed.' })
    : jsonResponse(200, availabilityOutlookFixture)),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const alert = await canvas.findByRole('alert')
    await userEvent.click(within(alert).getByRole('button', { name: '再読み込み' }))
    await waitFor(() => expect(canvas.queryByRole('alert')).toBeNull())
    await waitFor(() => expect(canvas.queryByText('来週の見通しを読み込んでいます…')).toBeNull())
    await expect(outlookRequests).toHaveLength(2)
  },
}
