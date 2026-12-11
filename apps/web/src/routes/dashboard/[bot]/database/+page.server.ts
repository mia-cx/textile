import { fail } from '@sveltejs/kit'
import { type BotAnswer, dashboardApi, dashboardQuery } from '$lib/server/dashboard'
import type { Actions, PageServerLoad } from './$types'

/** How many rows a page of a table holds, as the auth server pages them. */
const ROWS_PER_PAGE = 50

/** A table as the page lists it: its name and the SQL that made it. */
interface Table {
  readonly name: string
  readonly sql: string
}

/**
 * The bot's database: its tables, and with `?table=<name>`, a page of that table's rows (`&offset=<n>`). Before the bot
 * has a database, or when it can't be read, the page says why instead.
 */
export const load: PageServerLoad = async ({ locals, cookies, params, url, setHeaders }) => {
  setHeaders({ 'cache-control': 'private, no-store' })
  const bot = `bots/${encodeURIComponent(params.bot)}`
  const [{ bot: owner }, tables] = await Promise.all([
    dashboardApi<BotAnswer>(locals, cookies, `${bot}/workflows`),
    dashboardQuery(locals, cookies, `${bot}/database`),
  ])
  if ('refused' in tables || !tables.answer.ran) {
    return {
      bot: owner,
      unavailable: 'refused' in tables ? tables.refused : null,
      tables: [],
      table: null,
    }
  }
  const listed = (tables.answer.statements[0]?.rows ?? []).map(
    (row): Table => ({ name: String(row.name), sql: String(row.sql ?? '') }),
  )
  const name = url.searchParams.get('table')
  const chosen = listed.find((table) => table.name === name)
  if (chosen === undefined) return { bot: owner, unavailable: null, tables: listed, table: null }
  const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset') ?? 0)) || 0)
  const page = await dashboardQuery(
    locals,
    cookies,
    `${bot}/database/tables/${encodeURIComponent(chosen.name)}?offset=${offset}`,
  )
  const rows = 'answer' in page && page.answer.ran ? (page.answer.statements[0]?.rows ?? []) : []
  return {
    bot: owner,
    unavailable: null,
    tables: listed,
    table: {
      ...chosen,
      offset,
      rows,
      more: rows.length === ROWS_PER_PAGE,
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
