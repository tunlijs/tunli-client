import {basename} from 'node:path'
import {Argument, Command, Option, type ParseResult} from '#commander/index'
import type {Context} from '#types/types'
import {openForegroundTunnel, publicURL} from '#proxy/openForegroundTunnel'
import {collectFiles, startServeServer} from '#serve/ServeServer'

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

export const createCommandServe = (ctx: Context, _program: Command) => {
  const cmd = new Command('serve')
    .description('Offer files or directories for download through a temporary link')
    .addArgument(new Argument('paths', 'Files or directories to offer').required().many())
    .addOption(new Option('once', 'Stop after one completed download'))
    .addOption(new Option('zip', 'Offer everything as a single .tar.gz').short('z'))

  cmd.extendUsage()
  cmd.addExample('serve report.pdf', 'Offer one file')
  cmd.addExample('serve ./photos', 'Offer a download page for a directory')
  cmd.addExample('serve ./project --zip --once', 'One archive, one download')

  cmd.action(async ({args, options}: ParseResult) => {
    let stop: (() => Promise<void>) | undefined
    try {
      if (!(args.paths as string[] | undefined)?.length) {
        throw new Error('Name at least one file or directory')
      }
      const collected = await collectFiles(args.paths as string[], options.zip === true)
      const exit = () => {void stop?.().then(() => process.exit(0))}
      let tunnel: Awaited<ReturnType<typeof openForegroundTunnel>> | undefined
      const once = options.once === true
      const server = await startServeServer(collected.files, {
        once,
        onDownload: name => {
          if (!once) {
            ctx.stdOut(`✓ Downloaded ${name}`)
          }
          else if (!tunnel?.confirmsDelivery) {
            ctx.stdOut(`✓ Sent ${name}. The link is closed to others.`)
            ctx.stdOut('  This relay cannot confirm delivery: press Ctrl+C once the download is complete.')
          }
        },
      })
      stop = async () => {
        tunnel?.disconnect()
        await server.close()
        await collected.cleanup()
      }
      tunnel = await openForegroundTunnel(ctx, server.port)
      if (once && tunnel.confirmsDelivery) {
        tunnel.events.on('response-closed', ({method, path, status, delivered}) => {
          // only the one request that actually got the file counts, not refused or unknown ones
          if (method !== 'GET' || status !== 200) return
          let requested: string
          try {requested = decodeURIComponent(path.split('?')[0]!)} catch {return}
          const name = requested.slice(server.path.length + 1)
          if (!requested.startsWith(`${server.path}/`) || !name) return
          if (delivered) {
            ctx.stdOut(`✓ Downloaded ${name}`)
            exit()
          } else if (delivered === false) {
            server.release()
            ctx.stdOut('  Download interrupted, the link stays valid')
          } else {
            ctx.stdOut(`  Connection lost after ${name} was sent. The link stays closed, press Ctrl+C to stop.`)
          }
        })
      }
      const [first] = collected.files
      const url = publicURL(tunnel.url, collected.files.length === 1
        ? `${server.path}/${encodeURIComponent(first!.name)}`
        : `${server.path}/`)
      ctx.stdOut(`✓ Serving ${collected.files.length === 1 ? first!.name : `${collected.files.length} files`}`)
      if (collected.skipped) {
        ctx.stdOut(`  ${collected.skipped} hidden files or links left out`)
      }
      ctx.stdOut(`✓ URL: ${url.href}`)
      if (collected.files.length === 1) {
        ctx.stdOut(`✓ curl -o ${shellQuote(basename(first!.name))} ${shellQuote(String(url))}`)
      }
      ctx.stdOut('Waiting for downloads... (Ctrl+C to stop)')
      process.once('SIGINT', exit)
      process.once('SIGTERM', exit)
    } catch (error) {
      await stop?.()
      ctx.stdErr(`Could not serve: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  })
  return cmd
}
