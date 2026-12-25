import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {open, realpath, stat} from 'node:fs/promises'
import {basename, dirname, join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {promisify} from 'node:util'
import {createTempDirectory} from '#utils/tempFunctions'

export type SendItem = {name: string; file: string; size: number}

type Snapshot = {id: string; offset: number; chunkSize: number; savedName?: string; message?: string}

const ATTEMPTS = 6

export const parseReceiveUrl = (value: string): string => {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || !/\/receive\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
    throw new Error('Expected the upload URL printed by `tunli receive`')
  }
  return `${url.origin}${url.pathname.replace(/\/?$/, '/')}`
}

/** Files are sent as they are, directories are packed into a temporary .tar.gz first. */
export const prepareItems = async (paths: string[]): Promise<{items: SendItem[]; cleanup: () => Promise<void>}> => {
  const {path: temp, cleanup} = await createTempDirectory('tunli-send-')
  try {
    const items: SendItem[] = []
    for (const [index, path] of paths.entries()) {
      const source = resolve(path)
      const info = await stat(source)
      if (info.isFile()) {
        items.push({name: basename(source), file: source, size: info.size})
      } else if (info.isDirectory()) {
        const name = `${basename(source) || 'root'}.tar.gz`
        const file = join(temp, `${index}.tar.gz`)
        // a symlinked directory would otherwise be packed as the bare link
        const real = await realpath(source)
        await promisify(execFile)('tar', ['-czf', file, '-C', dirname(real), '--', basename(real) || '.'], {
          env: {...process.env, COPYFILE_DISABLE: '1'},
        })
        items.push({name, file, size: (await stat(file)).size})
      } else {
        throw new Error(`${path} is neither a file nor a directory`)
      }
    }
    return {items, cleanup}
  } catch (error) {
    await cleanup()
    throw error
  }
}

class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly fromReceiver = true) {
    super(message)
  }
}

/** Network problems and server errors may pass, so may a chunk the receiver still considers in flight. */
const isTransient = (error: unknown): boolean => error instanceof TypeError ||
  (error instanceof RequestError && (error.status >= 500 || error.status === 409 || error.status === 400 ||
    // the relay says so while the tunnel of the receiver is reconnecting
    (error.status === 404 && !error.fromReceiver)))

const request = async (url: string, init?: RequestInit): Promise<Snapshot> => {
  const response = await fetch(url, {redirect: 'error', ...init})
  const data = await response.json().catch(() => ({})) as Snapshot
  if (!response.ok) {
    throw new RequestError(data.message ?? `Request failed (${response.status})`, response.status, data.message !== undefined)
  }
  return data
}

/** Frees the upload on the receiver, which with `--once` would otherwise stay blocked. */
const discard = async (url: string) => {
  // long enough to outlast a short reconnect of the receiver's tunnel
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await request(url, {method: 'DELETE', signal: AbortSignal.timeout(3000)})
      return
    } catch (error) {
      const relayLostTunnel = error instanceof RequestError && error.status === 404 && !error.fromReceiver
      if (error instanceof RequestError && error.status !== 409 && !relayLostTunnel) return
      await new Promise(done => setTimeout(done, 500))
    }
  }
}

/** Uploads one item with the chunked protocol of ReceiveServer and returns the name it was saved as. */
export const sendItem = async (base: string, item: SendItem, onProgress: (sent: number) => void, signal?: AbortSignal): Promise<string> => {
  const created = await request(`${base}uploads`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({name: item.name, size: item.size}),
  })
  const url = `${base}uploads/${created.id}`
  const handle = await open(item.file, 'r')
  try {
    /** Retries through short network outages: waits 1, 2, 4, 8 and 16 seconds. */
    const retry = async <T>(action: () => Promise<T>): Promise<T> => {
      for (let attempt = 1; ; attempt++) {
        try {
          signal?.throwIfAborted()
          return await action()
        } catch (error) {
          if (signal?.aborted || attempt >= ATTEMPTS || !isTransient(error)) {
            throw error
          }
          await delay(500 * 2 ** attempt, undefined, signal ? {signal} : {})
        }
      }
    }
    let offset = created.offset
    let resync = false
    while (offset < item.size) {
      await retry(async () => {
        // after a failure ask the receiver how far it got
        if (resync) {
          offset = (await request(url)).offset
        }
        resync = true
        if (offset < item.size) {
          const chunk = Buffer.alloc(Math.min(created.chunkSize, item.size - offset))
          const {bytesRead} = await handle.read(chunk, 0, chunk.length, offset)
          if (bytesRead !== chunk.length) {
            throw new Error(`${item.name} changed while sending`)
          }
          offset = (await request(url, {
            method: 'PUT',
            headers: {
              'content-type': 'application/octet-stream',
              'x-upload-offset': String(offset),
              'x-chunk-sha256': createHash('sha256').update(chunk).digest('hex'),
            },
            body: chunk,
            ...(signal && {signal}),
          })).offset
        }
        resync = false
      })
      onProgress(offset)
    }
    // completing twice is harmless, the receiver returns the saved name again
    const completed = await retry(() => request(`${url}/complete`, {method: 'POST'}))
    return completed.savedName ?? item.name
  } catch (error) {
    await discard(url)
    throw error
  } finally {
    await handle.close()
  }
}
