import {createReadStream} from 'node:fs'
import {unlink} from 'node:fs/promises'
import {resolve} from 'node:path'
import {Argument, Command, Option, type ParseResult} from '#commander/index'
import type {Context} from '#types/types'
import {openForegroundTunnel, publicURL} from '#proxy/openForegroundTunnel'
import {startReceiveServer} from '#receive/ReceiveServer'
import {createTempDirectory} from '#utils/tempFunctions'
import {printToStdout} from '#receive/printToStdout'

export const createCommandReceive = (ctx: Context, _program: Command) => {
  const cmd = new Command('receive')
    .description('Receive files and data through a temporary upload URL (browser, curl, tunli send)')
    .addArgument(new Argument('directory', 'Directory in which to save uploads (default: current directory)').default('.'))
    .addOption(new Option('stdout', 'Print received data to stdout instead of saving it'))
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

  cmd.addExample('receive --stdout | jq', 'Print posted data instead of saving it')

  cmd.action(async ({args, options}: ParseResult) => {
    const toStdout = options.stdout === true
    if (toStdout && args.directory !== '.') {
      ctx.stdErr('--stdout does not save anything, so it takes no directory')
      process.exitCode = 1
      return
    }
    // stdout belongs to the received data then
    const info = toStdout ? ctx.stdErr : ctx.stdOut
    const once = options.once === true
    const maxBytes = ((options.maxSize as number | undefined) ?? 10240) * 1024 * 1024
    let stop: (() => Promise<void>) | undefined
    let temp: Awaited<ReturnType<typeof createTempDirectory>> | undefined
    const transfers = new Map<string, {name: string; size: number | undefined; shown: number}>()
    let printing = Promise.resolve()
    try {
      temp = toStdout ? await createTempDirectory('tunli-receive-') : undefined
      const directory = temp?.path ?? resolve(args.directory as string)
      const receiver = await startReceiveServer(directory, {
        once,
        maxBytes,
        onStart: (id, name, size) => {
          transfers.set(id, {name, size, shown: 0})
          info(`↓ Receiving ${name}${size === undefined ? '' : ` (${size} bytes)`}`)
        },
        onProgress: (id, received) => {
          const transfer = transfers.get(id)
          if (!transfer?.size) return
          const percent = Math.floor(received / transfer.size * 100)
          if (percent >= transfer.shown + 10 && percent < 100) {
            transfer.shown = percent
            info(`  ${transfer.name}: ${percent}%`)
          }
        },
        onAbort: (id, reason, final) => {
          info(`✗ ${transfers.get(id)?.name ?? 'Upload'}: ${reason}`)
          if (final) {
            transfers.delete(id)
          }
        },
        onReject: reason => info(`✗ Upload rejected: ${reason}`),
        onUpload: async (name, bytes, file, id) => {
          if (toStdout) {
            // one after the other, so that parallel uploads do not get mixed up
            const printed = printing.then(() => printToStdout(createReadStream(file), process.stdout, /\.(json|txt)$/i.test(name)))
            printing = printed.catch(() => {})
            await printed
            await unlink(file).catch(() => {})
          }
          transfers.delete(id)
          info(`✓ Received ${name} (${bytes} bytes)`)
        },
        onOnceComplete: () => setTimeout(() => {void stop?.().then(() => process.exit(0))}, 2000),
      })
      let tunnel: Awaited<ReturnType<typeof openForegroundTunnel>> | undefined
      stop = async () => {
        tunnel?.disconnect()
        await receiver.close()
        await temp?.cleanup()
      }
      // the reading end of a pipe went away, e.g. `| head`
      if (toStdout) {
        process.stdout.on('error', () => {void stop?.().then(() => process.exit(0))})
      }
      tunnel = await openForegroundTunnel({...ctx, stdOut: info}, receiver.port)
      const url = publicURL(tunnel.url, receiver.path)
      info(toStdout ? '✓ Printing received data to stdout' : `✓ Receiving into ${directory}`)
      info(`✓ Upload URL: ${url.href}`)
      info(`  curl -T <file> ${url.href}/`)
      info(`  curl --json '{"hello":"world"}' ${url.href}`)
      info('Waiting for uploads... (Ctrl+C to stop)')
      process.once('SIGINT', () => {void stop?.().then(() => process.exit(0))})
      process.once('SIGTERM', () => {void stop?.().then(() => process.exit(0))})
    } catch (error) {
      await stop?.()
      await temp?.cleanup()
      ctx.stdErr(`Could not start receiver: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  })
  return cmd
}
