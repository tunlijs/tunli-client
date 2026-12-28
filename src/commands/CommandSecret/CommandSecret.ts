import {existsSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {Argument, Command, type ParseResult} from '#commander/index'
import type {Context} from '#types/types'
import {openForegroundTunnel, publicURL} from '#proxy/openForegroundTunnel'
import {startSecretServer} from '#secret/SecretServer'

const LIFETIME = 60 * 60 * 1000

const timestamp = (date = new Date()) => [
  date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(),
].map(part => String(part).padStart(2, '0')).join('')

export const createCommandSecret = (ctx: Context, _program: Command) => {
  const cmd = new Command('secret')
    .description('Receive a password or other secret text through a one-time browser form')
    .addArgument(new Argument('directory', 'Directory for the received secret (default: ./tunli_secrets_<timestamp>)').default(''))

  cmd.extendUsage()
  cmd.addExample('secret', 'Print a one-time link and save what the other side enters')

  cmd.action(async ({args}: ParseResult) => {
    const directory = resolve((args.directory as string) || `tunli_secrets_${timestamp()}`)
    let stop: (() => Promise<void>) | undefined
    try {
      if (existsSync(join(directory, 'secret.txt'))) {
        throw new Error(`${join(directory, 'secret.txt')} already exists`)
      }
      const exit = (code: number) => {void stop?.().then(() => process.exit(code))}
      let expiry: ReturnType<typeof setTimeout> | undefined
      let received = false
      const receiver = await startSecretServer(directory, {
        onError: error => ctx.stdErr(`Could not save the secret: ${error.message}`),
        onSecret: file => {
          received = true
          clearTimeout(expiry)
          ctx.stdOut(`✓ Secret saved to ${file}`)
          setTimeout(() => exit(0), 2000)
        },
      })
      let tunnel: Awaited<ReturnType<typeof openForegroundTunnel>> | undefined
      stop = async () => {
        tunnel?.disconnect()
        await receiver.close()
      }
      tunnel = await openForegroundTunnel(ctx, receiver.port)
      const url = publicURL(tunnel.url, receiver.path)
      url.hash = receiver.key
      ctx.stdOut(`✓ Secret URL: ${url.href}`)
      ctx.stdOut('Valid once, for 1 hour. Waiting... (Ctrl+C to stop)')
      if (!received) {
        expiry = setTimeout(() => {
          ctx.stdErr('Link expired, nothing received.')
          exit(1)
        }, LIFETIME)
      }
      process.once('SIGINT', () => exit(0))
      process.once('SIGTERM', () => exit(0))
    } catch (error) {
      await stop?.()
      ctx.stdErr(`Could not start secret form: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  })
  return cmd
}
