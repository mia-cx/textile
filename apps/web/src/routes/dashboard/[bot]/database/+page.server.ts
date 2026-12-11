import { fail } from '@sveltejs/kit'
import { type BotAnswer, dashboardApi, dashboardQuery } from '$lib/server/dashboard'
import type { Actions, PageServerLoad } from './$types'

/** A table as the page lists it: its name and the SQL that made it. */
interface Table {
  readonly name: string
  readonly sql: string
}

/** A page of a table's rows, and whether more follow it. */
interface RowsPage {
  readonly rows: ReadonlyArray<Record<string, unknown>>
  readonly more: boolean
}

/**
 * The bot's database: its tables, and with `?table=<name>`, a page of that table's rows (`&offset=<n>`). Before the bot
 * has a database, or when it can't be read, the page says why instead.
 */
export const load: PageServerLoad = async ({ locals, cookies, params, url, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  const bot = `bots/${encodeURIComponent(params.bot)}`
  const [{ bot: owner }, catalog] = await Promise.all([
    dashboardApi<BotAnswer>(locals, cookies, `${bot}/workflows`),
    dashboardQuery<{ readonly tables: ReadonlyArray<Table>; readonly more: boolean }>(
      locals,
      cookies,
      `${bot}/database`,
    ),
  ])
  if ('refused' in catalog)
    return { bot: owner, unavailable: catalog.refused, tables: [], moreTables: false, table: null }
  const { tables, more: moreTables } = catalog.answer
  const chosen = tables.find((table) => table.name === url.searchParams.get('table'))
  if (chosen === undefined)
    return { bot: owner, unavailable: null, tables, moreTables, table: null }
  const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset') ?? 0)) || 0)
  const page = await dashboardQuery<RowsPage>(
    locals,
    cookies,
    `${bot}/database/tables/${encodeURIComponent(chosen.name)}?offset=${offset}`,
  )
  return {
    bot: owner,
    unavailable: null,
    tables,
    moreTables,
    table: {
      ...chosen,
      offset,
      rows: 'answer' in page ? page.answer.rows : [],
      more: 'answer' in page && page.answer.more,
      refused: 'refused' in page ? page.refused : null,
    },
  }
}

/**
 * Run SQL from the console. A read answers at once; a write answers with its preview, which `commit` runs with the
 * preview's token, so nothing changes until the person confirms exactly what will run.
 */
export const actions: Actions = {
  query: async ({ locals, cookies, params, request }) => {
    const sql = String((await request.formData()).get('sql') ?? '').trim()
    if (sql === '') return fail(400, { sql, refused: 'Write some SQL to run.' })
    const result = await dashboardQuery(
      locals,
      cookies,
      `bots/${encodeURIComponent(params.bot)}/database/query`,
      { sql },
    )
    return 'refused' in result
      ? fail(422, { sql, refused: result.refused })
      : { sql, answer: result.answer }
  },
  commit: async ({ locals, cookies, params, request }) => {
    const form = await request.formData()
    const sql = String(form.get('sql') ?? '')
    const previewToken = String(form.get('previewToken') ?? '')
    const result = await dashboardQuery(
      locals,
      cookies,
      `bots/${encodeURIComponent(params.bot)}/database/query`,
      { sql, previewToken },
    )
    return 'refused' in result
      ? fail(422, { sql, refused: result.refused })
      : { sql, answer: result.answer }
  },
}
