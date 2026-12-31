import { assets, base, hostStylesheets, prepareHostVault } from 'virtual:svartz/host'
import { decodeRoutePath } from '@svartz/ui/runtime'
import { error } from '@sveltejs/kit'
import type { PageServerLoad } from './$types'

// On the server alone: the browser's stylesheet registry is empty while a page hydrates, so it reads these from the page.
export const load: PageServerLoad = async ({ url }) => {
  const appPath = decodeRoutePath(url.pathname.slice(base.length) || '/')
  if (appPath === undefined) error(404)
  const pathname = appPath.endsWith('/') ? appPath : `${appPath}/`
  await prepareHostVault(pathname)
  return { svartzStylesheets: hostStylesheets(pathname).map((file) => `${assets}/${file}`) }
}
