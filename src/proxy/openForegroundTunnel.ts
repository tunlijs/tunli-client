import type {Context} from '#types/types'
import {resolveConfig} from '#commands/CommandConfig/utils/resolveConfig'
import {validateProfileConfig} from '#config/validations/validateProfileConfig'
import {AppEventEmitter} from '#cli-app/AppEventEmitter'
import {createProxy} from '#proxy/Proxy'

/** Appends a local path, keeping the prefix that relays with path based tunnel URLs need. */
export const publicURL = (base: URL, path: string): URL => {
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/$/, '')}${path}`
  return url
}

/** Opens a tunnel to a local HTTP server inside this process (no daemon) and resolves once it is connected. */
export const openForegroundTunnel = async (ctx: Context, port: number): Promise<{
  url: URL
  events: AppEventEmitter
  confirmsDelivery: boolean
  disconnect: () => void
}> => {
  const config = resolveConfig(ctx, {profile: ''}, 'save')
  config.update({protocol: 'http', host: '127.0.0.1', port})
  const validated = await validateProfileConfig(ctx, config)
  const events = new AppEventEmitter()
  const proxy = await createProxy(validated, events)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Tunnel connection timed out')), 20000)
      events.once('connect', () => {clearTimeout(timer); resolve()})
      events.once('connect_error', (error: Error) => {clearTimeout(timer); reject(error)})
    })
  } catch (error) {
    proxy.disconnect()
    throw error
  }
  const url = new URL(validated.proxy.proxyURL)
  url.search = ''
  url.hash = ''
  return {url, events, confirmsDelivery: proxy.confirmsDelivery, disconnect: () => proxy.disconnect()}
}
