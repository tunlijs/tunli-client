import {rmSync} from 'node:fs'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

/** A temporary directory that is also removed when the process exits or is interrupted. */
export const createTempDirectory = async (prefix: string): Promise<{path: string; cleanup: () => Promise<void>}> => {
  const path = await mkdtemp(join(tmpdir(), prefix))
  const remove = () => rmSync(path, {recursive: true, force: true})
  // without a handler a signal ends the process without an 'exit' event
  const interrupt = (signal: NodeJS.Signals) => {
    // leave exiting to a command that has its own shutdown
    if (process.listenerCount(signal) <= 1) {
      process.exit(130)
    }
  }
  process.on('exit', remove)
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  process.on('SIGHUP', interrupt)
  return {
    path, cleanup: async () => {
      // remove first: until then an exit must still take care of it
      await rm(path, {recursive: true, force: true})
      process.off('exit', remove)
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
      process.off('SIGHUP', interrupt)
    }
  }
}
