import type { SubmitFunction } from '$app/forms'

/**
 * A page's changes in flight, for `use:enhance={changes.submit}`: while one is, `busy` holds, so its buttons can't be
 * pressed twice. Each change updates the page where it is: going on to the form's `?/action` address, as SvelteKit would,
 * drops the open table, revision, or page of values from the URL.
 */
export const pending = () => {
  let busy = $state(false)
  const submit: SubmitFunction = () => {
    busy = true
    return async ({ update }) => {
      await update({ navigate: false })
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
