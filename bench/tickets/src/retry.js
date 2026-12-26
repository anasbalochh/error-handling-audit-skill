import { log } from './log.js'

export async function retry(run, times = 3) {
  for (let attempt = 1; attempt <= times; attempt++) {
    try {
      return await run()
    } catch (error) {
      log.warn(`attempt ${attempt} of ${times} failed`, error)
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt))
    }
  }
}
