import {Argument, Command, type ParseResult} from '#commander/index'
import type {Context} from '#types/types'
import {parseReceiveUrl, prepareItems, sendItem} from '#send/SendClient'

export const createCommandSend = (ctx: Context, _program: Command) => {
  const cmd = new Command('send')
    .description('Send files or directories to a `tunli receive` URL')
    .addArgument(new Argument('url', 'Upload URL printed by `tunli receive`').required())
    .addArgument(new Argument('paths', 'Files or directories to send').required().many())

  cmd.extendUsage()
  cmd.addExample('send https://abc.tunli.app/receive/… report.pdf photo.jpg', 'Send two files')
  cmd.addExample('send https://abc.tunli.app/receive/… ./', 'Send the current directory as .tar.gz')

  cmd.action(async ({args}: ParseResult) => {
    let cleanup: (() => Promise<void>) | undefined
    const controller = new AbortController()
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
    const abort = () => controller.abort(new Error('Interrupted'))
    try {
      if (!(args.paths as string[] | undefined)?.length) {
        throw new Error('Nothing to send, name at least one file or directory')
      }
      const base = parseReceiveUrl(args.url as string)
      const prepared = await prepareItems(args.paths as string[])
      cleanup = prepared.cleanup
      // registered after preparing: until here a signal simply ends the process
      signals.forEach(signal => process.once(signal, abort))
      for (const item of prepared.items) {
        ctx.stdOut(`↑ ${item.name} (${item.size} bytes)`)
        let shown = 0
        const savedName = await sendItem(base, item, sent => {
          const percent = Math.floor(sent / item.size * 100)
          if (percent >= shown + 10 && percent < 100) {
            shown = percent
            ctx.stdOut(`  ${percent}%`)
          }
        }, controller.signal)
        ctx.stdOut(`✓ Sent ${savedName}`)
      }
    } catch (error) {
      ctx.stdErr(`Could not send: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    } finally {
      signals.forEach(signal => process.off(signal, abort))
      await cleanup?.()
    }
  })
  return cmd
}
