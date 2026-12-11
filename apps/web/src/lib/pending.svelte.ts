import type { SubmitFunction } from '@sveltejs/kit'

/**
 * A page's changes in flight, for `use:enhance={changes.submit}`: while one is, `busy` holds, so its buttons can't be
 * pressed twice. Each change updates the page as an unenhanced form would.
 */
export const pending = () => {
  let busy = $state(false)
  const submit: SubmitFunction = () => {
    busy = true
    return async ({ update }) => {
      await update()
      busy = false
    }
  }
  return {
    get busy() {
      return busy
    },
    submit,
  }
}
