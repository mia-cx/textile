import type { Grants } from './config.ts'
import { mcpRequest, RelayError } from './relay.ts'

const PROTOCOL = '2025-06-18'

/** What `discord_workflow_list` says, as far as the CLI reads it. */
export interface Listing {
  readonly workflows: ReadonlyArray<{
    readonly name: string
    readonly enabled: { readonly revision: number; readonly grants: Grants } | null
  }>
  /** The bot's most recent changes, newest first. */
  readonly changes: ReadonlyArray<{
    readonly workflowName: string | null
    readonly action: string
    readonly revision: number | null
  }>
}

/** What publishing and enabling a revision answer. */
export interface Revision {
  readonly revision: number
  readonly route: string | null
  readonly schedules: ReadonlyArray<string>
  readonly grants: Grants
}

/** Call one of Textile's tools as the bot of `botToken`. A refusal carries the tool's own words. */
export const callTool = async <A>(
  botToken: string,
  name: string,
  args: object,
  timeoutMs?: number,
): Promise<A> => {
  const [answer] = await mcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    PROTOCOL,
    { botToken, timeoutMs },
  )
  const result = answer?.result as
    | {
        readonly isError?: boolean
        readonly content: ReadonlyArray<{ readonly text: string }>
        readonly structuredContent: {
          readonly data: A
          readonly error?: { readonly message: string; readonly suggestion?: string }
        }
      }
    | undefined
  if (result === undefined) {
    throw new RelayError(answer?.error?.message ?? 'Textile gave no answer.')
  }
  if (!result.isError) return result.structuredContent.data
  const { error } = result.structuredContent ?? {}
  throw new RelayError(
    error === undefined
      ? (result.content[0]?.text ?? 'Textile gave no reason.')
      : [error.message, error.suggestion].filter(Boolean).join('\n'),
  )
}
