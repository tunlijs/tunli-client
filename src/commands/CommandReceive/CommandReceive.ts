import {resolve} from 'node:path'
import {Argument, Command, Option, type ParseResult} from '#commander/index'
import type {Context} from '#types/types'
import {openForegroundTunnel, publicURL} from '#proxy/openForegroundTunnel'
import {startReceiveServer} from '#receive/ReceiveServer'

export const createCommandReceive = (ctx: Context, _program: Command) => {
  const cmd = new Command('receive')
    .description('Receive files through a temporary browser upload page')
    .addArgument(new Argument('directory', 'Directory in which to save uploads (default: current directory)').default('.'))
    .addOption(new Option('once', 'Stop after one successful upload'))
    .addOption(new Option('max-size', 'Maximum size per file in MB (default: 10240)').argument('MB').parse(value => {
      const mb = Number(value)
      if (!Number.isSafeInteger(mb) || mb < 1 || mb > Math.floor(Number.MAX_SAFE_INTEGER / 1024 / 1024)) {
        throw new Error('Expected a positive whole number of MB')
      }
      return mb
    }))

  cmd.extendUsage()
  cmd.addExample('receive', 'Start a temporary upload page for the current directory')
  cmd.addExample('receive ~/uploads', 'Start a temporary upload page for ~/uploads')
  cmd.addExample('receive ~/uploads --once', 'Stop after one successful upload')
  cmd.addExample('receive ~/uploads --max-size 4096', 'Allow files up to 4096 MB')

  cmd.action(async ({args, options}: ParseResult) => {
    const directory = resolve(args.directory as string)
    const once = options.once === true
    const maxBytes = ((options.maxSize as number | undefined) ?? 10240) * 1024 * 1024
    let stop: (() => Promise<void>) | undefined
    try {
      const receiver = await startReceiveServer(directory, {
        once,
        maxBytes,
        onUpload: (name, bytes) => ctx.stdOut(`✓ Received ${name} (${bytes} bytes)`),
        onOnceComplete: () => setTimeout(() => {void stop?.().then(() => process.exit(0))}, 2000),
      })
      let tunnel: Awaited<ReturnType<typeof openForegroundTunnel>> | undefined
      stop = async () => {
        tunnel?.disconnect()
        await receiver.close()
      }
      tunnel = await openForegroundTunnel(ctx, receiver.port)
      const url = publicURL(tunnel.url, receiver.path)
      ctx.stdOut(`✓ Receiving into ${directory}`)
      ctx.stdOut(`✓ Upload URL: ${url}`)
      ctx.stdOut('Waiting for uploads... (Ctrl+C to stop)')
      process.once('SIGINT', () => {void stop?.().then(() => process.exit(0))})
      process.once('SIGTERM', () => {void stop?.().then(() => process.exit(0))})
    } catch (error) {
      await stop?.()
      ctx.stdErr(`Could not start receiver: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  })
  return cmd
}
