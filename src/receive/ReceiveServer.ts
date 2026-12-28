import http, {type IncomingMessage, type ServerResponse} from 'node:http'
import {createWriteStream} from 'node:fs'
import {link, mkdir, open, realpath, stat, truncate, unlink} from 'node:fs/promises'
import {basename, join} from 'node:path'
import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {finished, Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {renderReceivePage} from '#receive/ReceivePage'

export type ReceiveServer = {port: number; path: string; close: () => Promise<void>}

type ReceiveOptions = {
  once: boolean
  maxBytes: number
  /** `file` is where the upload was saved. The sender is answered once a returned promise resolves. */
  onUpload: (name: string, bytes: number, file: string, id: string) => void | Promise<void>
  onOnceComplete: () => void
  /** `size` is undefined if the sender does not announce it. */
  onStart?: (id: string, name: string, size: number | undefined) => void
  onProgress?: (id: string, received: number) => void
  /** `final` is false if the sender may still try again. */
  onAbort?: (id: string, reason: string, final: boolean) => void
  /** An upload that was turned down before anything was received. */
  onReject?: (reason: string) => void
  /** How long a direct upload may stay silent, in ms. */
  idleTimeout?: number
}

type Upload = {
  id: string
  name: string
  size: number
  offset: number
  temp: string
  active: boolean
  updatedAt: number
  savedName?: string
  /** Name the file got, also if handling it failed afterwards. */
  storedName?: string
  /** Set once the sender asked to complete, so that a repeated request waits for the same result. */
  completion?: Promise<string> | undefined
  /** Stops the chunk that is being written and resolves once it is gone. */
  supersede?: (() => Promise<void>) | undefined
}

const CHUNK_SIZE = 4 * 1024 * 1024
const SESSION_TTL = 60 * 60 * 1000
const MAX_SESSIONS = 100
const IDLE_TIMEOUT = 5 * 60 * 1000

const send = (res: ServerResponse, status: number, data: Record<string, unknown>) => {
  if (res.destroyed) return
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'})
  res.end(`${JSON.stringify(data)}\n`)
}

/** System errors name local paths, the sender must not see those. */
const publicMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && !('code' in error) ? error.message : fallback

const detail = (error: unknown): string => error instanceof Error ? error.message : String(error)

const validName = (name: unknown): name is string =>
  typeof name === 'string' && !!name && name !== '.' && name !== '..' &&
  name === basename(name) && !/[\\/\x00-\x1f\x7f-\x9f]/u.test(name) && Buffer.byteLength(name) <= 240

const EXTENSIONS: Record<string, string> = {
  'application/json': 'json',
  'application/x-www-form-urlencoded': 'txt',
  'text/plain': 'txt',
}

/** Name for data that was posted without one, e.g. `data-20261228-141503.json`. */
const generatedName = (contentType: string | undefined): string => {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase()
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `data-${date}-${time}.${EXTENSIONS[type] ?? 'bin'}`
}

const readMetadata = async (req: IncomingMessage): Promise<unknown> => {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8192) {
      throw new Error('Metadata is too large')
    }
    parts.push(chunk)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown
}

const snapshot = (upload: Upload) => ({
  id: upload.id,
  name: upload.name,
  size: upload.size,
  offset: upload.offset,
  chunkSize: CHUNK_SIZE,
  ...(upload.savedName ? {savedName: upload.savedName} : {}),
})

export const startReceiveServer = async (directory: string, options: ReceiveOptions): Promise<ReceiveServer> => {
  await mkdir(directory, {recursive: true})
  const target = await realpath(directory)
  if (!(await stat(target)).isDirectory()) {
    throw new Error('Destination is not a directory')
  }
  const path = `/receive/${randomBytes(24).toString('base64url')}`
  const uploads = new Map<string, Upload>()
  let completed = false
  let creatingOnce = false
  /** Direct uploads that are being written, resolving once their temporary file is gone. */
  const direct = new Set<Promise<void>>()

  const discard = async (upload: Upload) => {
    uploads.delete(upload.id)
    await unlink(upload.temp).catch(() => {})
  }

  /** Moves a finished temporary file into place without overwriting anything. */
  const save = async (temp: string, name: string): Promise<string> => {
    let savedName = name
    for (let index = 1; ; index++) {
      try {await link(temp, join(target, savedName)); break}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error
        }
        const dot = name.lastIndexOf('.')
        const stem = dot > 0 ? name.slice(0, dot) : name
        const ext = dot > 0 ? name.slice(dot) : ''
        savedName = `${stem} (${index})${ext}`
      }
    }
    await unlink(temp).catch(() => {})
    return savedName
  }

  /** A whole body in one request, as sent by `curl -T` or `curl -d`. */
  const receiveDirect = async (req: IncomingMessage, res: ServerResponse, name: string) => {
    const answer = (status: number, message: string) => {
      // the rest of the body is read and dropped, so that the sender gets to see the answer
      req.resume()
      send(res, status, {message})
    }
    const reject = (status: number, message: string) => {
      options.onReject?.(message)
      answer(status, message)
    }
    if (/^multipart\//i.test(req.headers['content-type'] ?? '')) {
      return reject(415, 'Forms (curl -F) are not supported, send the file with curl -T')
    }
    if (options.once && (completed || creatingOnce || uploads.size > 0)) {
      return reject(410, 'This link has already been used')
    }
    if (direct.size >= MAX_SESSIONS) {
      return reject(429, 'Too many active uploads')
    }
    if (!validName(name)) {
      return reject(400, 'Invalid file name')
    }
    const header = req.headers['content-length']
    const size = header === undefined ? undefined : Number(header)
    if (size !== undefined && size > options.maxBytes) {
      return reject(413, 'File is too large')
    }

    if (options.once) {
      creatingOnce = true
    }
    let release = () => {}
    const released = new Promise<void>(done => {release = done})
    direct.add(released)
    const id = randomUUID()
    const temp = join(target, `.tunli-upload-${id}.part`)
    let received = 0
    let tooLarge = false
    let idle: NodeJS.Timeout | undefined
    const count = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        idle?.refresh()
        received += chunk.length
        if (received > options.maxBytes) {
          tooLarge = true
          callback(new Error('File is too large'))
          return
        }
        options.onProgress?.(id, received)
        callback(null, chunk)
      },
    })
    try {
      options.onStart?.(id, name, size)
      // not `req` itself as source: a failing pipeline would destroy it before we can answer
      req.pipe(count)
      idle = setTimeout(() => count.destroy(new Error('No data received for too long')), options.idleTimeout ?? IDLE_TIMEOUT)
      req.once('close', () => {
        if (!req.complete) {
          count.destroy(new Error('Connection lost'))
        }
      })
      await pipeline(count, createWriteStream(temp, {flags: 'wx', mode: 0o600}))
      clearTimeout(idle)
      const savedName = await save(temp, name)
      completed = true
      try {
        await options.onUpload(savedName, received, join(target, savedName), id)
      } finally {
        if (options.once) {
          finished(res, () => options.onOnceComplete())
        }
      }
      send(res, 201, {savedName, size: received})
    } catch (error) {
      req.unpipe(count)
      await unlink(temp).catch(() => {})
      options.onAbort?.(id, detail(error), true)
      answer(tooLarge ? 413 : 500, publicMessage(error, 'Could not save upload'))
    } finally {
      clearTimeout(idle)
      creatingOnce = false
      direct.delete(released)
      release()
    }
  }

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL
    for (const upload of uploads.values()) {
      if (!upload.active && upload.updatedAt < cutoff) {
        if (!upload.savedName) {
          options.onAbort?.(upload.id, 'Expired', true)
        }
        void discard(upload)
      }
    }
  }, 60_000)
  cleanup.unref()

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    let url: URL
    try {url = new URL(req.url ?? '/', 'http://localhost')} catch {send(res, 400, {message: 'Invalid URL'}); return}
    if ((url.pathname === path || url.pathname === `${path}/`) && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
      })
      res.end(renderReceivePage(options.once, options.maxBytes))
      return
    }
    const rest = url.pathname === path ? '' : url.pathname.startsWith(`${path}/`) ? url.pathname.slice(path.length + 1) : undefined
    if (rest !== undefined && !rest.includes('/') && (req.method === 'PUT' || (req.method === 'POST' && rest !== 'uploads'))) {
      let name: string
      try {name = decodeURIComponent(rest)} catch {send(res, 400, {message: 'Invalid file name'}); return}
      await receiveDirect(req, res, name || generatedName(req.headers['content-type']))
      return
    }
    if (!url.pathname.startsWith(`${path}/uploads`)) {send(res, 404, {message: 'Not found'}); return}
    const suffix = url.pathname.slice(`${path}/uploads`.length)

    if (suffix === '' && req.method === 'POST') {
      if (options.once && (completed || creatingOnce || uploads.size > 0)) {
        options.onReject?.('This link has already been used')
        send(res, 410, {message: 'This link has already been used'})
        return
      }
      if ([...uploads.values()].filter(upload => !upload.savedName).length >= MAX_SESSIONS) {
        send(res, 429, {message: 'Too many active uploads'})
        return
      }
      if (options.once) {
        creatingOnce = true
      }
      try {
        let metadata: unknown
        try {metadata = await readMetadata(req)} catch {send(res, 400, {message: 'Invalid upload metadata'}); return}
        const {name, size} = metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {}
        if (!validName(name) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
          send(res, 400, {message: 'Invalid file name or size'})
          return
        }
        if (size > options.maxBytes) {
          options.onReject?.('File is too large')
          send(res, 413, {message: 'File is too large'})
          return
        }
        const id = randomBytes(24).toString('base64url')
        const temp = join(target, `.tunli-upload-${randomUUID()}.part`)
        try {
          const handle = await open(temp, 'wx', 0o600)
          await handle.close()
        } catch {send(res, 500, {message: 'Could not create upload'}); return}
        const upload: Upload = {id, name, size, offset: 0, temp, active: false, updatedAt: Date.now()}
        uploads.set(id, upload)
        options.onStart?.(id, name, size)
        send(res, 201, snapshot(upload))
      } finally {
        creatingOnce = false
      }
      return
    }

    const match = /^\/([A-Za-z0-9_-]{32})(\/complete)?$/.exec(suffix)
    if (!match) {send(res, 404, {message: 'Not found'}); return}
    const upload = uploads.get(match[1]!)
    if (!upload) {send(res, 404, {message: 'Upload session expired or not found'}); return}
    upload.updatedAt = Date.now()

    if (!match[2] && req.method === 'GET') {send(res, 200, snapshot(upload)); return}
    if (!match[2] && req.method === 'DELETE') {
      // a chunk of a sender that gave up may still hang here
      if (upload.active) {
        await upload.supersede?.()
      }
      if (upload.active) {send(res, 409, {message: 'Chunk is still uploading'}); return}
      if (upload.savedName) {send(res, 409, {message: 'Upload already completed'}); return}
      upload.active = true
      await discard(upload)
      options.onAbort?.(upload.id, 'Cancelled', true)
      send(res, 204, {})
      return
    }
    if (!match[2] && req.method === 'PUT') {
      if (upload.savedName) {send(res, 409, snapshot(upload)); return}
      // a sender only retries after giving up on its earlier attempt, which may still hang here
      if (upload.active) {
        await upload.supersede?.()
      }
      if (upload.active) {send(res, 409, {message: 'Chunk is still uploading'}); return}
      const offset = Number(req.headers['x-upload-offset'])
      const digest = req.headers['x-chunk-sha256']
      if (!Number.isSafeInteger(offset) || offset !== upload.offset) {
        send(res, 409, {...snapshot(upload), message: 'Offset mismatch'})
        return
      }
      const expected = Math.min(CHUNK_SIZE, upload.size - upload.offset)
      if (expected <= 0) {send(res, 409, {...snapshot(upload), message: 'All chunks received'}); return}
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/i.test(digest)) {
        send(res, 400, {message: 'Missing chunk checksum'})
        return
      }
      const declaredSize = Number(req.headers['content-length'])
      if (Number.isFinite(declaredSize) && declaredSize !== expected) {
        send(res, 400, {message: 'Incorrect chunk size'})
        return
      }
      upload.active = true
      let release = () => {}
      const released = new Promise<void>(done => {release = done})
      let superseded = false
      upload.supersede = () => {
        superseded = true
        req.destroy()
        return released
      }
      let bytes = 0
      const hash = createHash('sha256')
      const check = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length
          if (bytes > expected) {callback(new Error('Chunk is too large')); return}
          hash.update(chunk)
          callback(null, chunk)
        },
      })
      try {
        await pipeline(req, check, createWriteStream(upload.temp, {flags: 'r+', start: offset}))
        if (bytes !== expected) {
          throw new Error('Incomplete chunk')
        }
        if (hash.digest('hex') !== digest.toLowerCase()) {
          throw new Error('Chunk checksum mismatch')
        }
        upload.offset += bytes
        options.onProgress?.(upload.id, upload.offset)
        send(res, 200, snapshot(upload))
      } catch (error) {
        await truncate(upload.temp, upload.offset).catch(() => {})
        // not worth a message if a retry or a cancel took its place
        if (!superseded) {
          options.onAbort?.(upload.id, `interrupted (${detail(error)})`, false)
        }
        send(res, 400, {message: publicMessage(error, 'Chunk failed'), offset: upload.offset})
      } finally {
        upload.active = false
        upload.supersede = undefined
        upload.updatedAt = Date.now()
        release()
      }
      return
    }

    if (match[2] && req.method === 'POST') {
      const repeated = upload.completion !== undefined
      if (!upload.completion) {
        if (upload.active || upload.offset !== upload.size) {
          send(res, 409, {...snapshot(upload), message: 'Upload is incomplete'})
          return
        }
        upload.active = true
        upload.completion = (async () => {
          // a retry must not save a second copy
          const savedName = upload.storedName ??= await save(upload.temp, upload.name)
          completed = true
          await options.onUpload(savedName, upload.size, join(target, savedName), upload.id)
          upload.savedName = savedName
          return savedName
        })()
          .catch((error: unknown) => {
            // the next request tries again
            upload.completion = undefined
            throw error
          })
          .finally(() => {upload.active = false})
      }
      try {
        await upload.completion
        send(res, repeated ? 200 : 201, snapshot(upload))
      } catch (error) {
        if (!repeated) {
          options.onAbort?.(upload.id, detail(error), false)
        }
        send(res, 500, {message: publicMessage(error, 'Could not complete upload')})
      } finally {
        // also runs if the sender is gone by now
        if (!repeated && options.once && completed) {
          finished(res, () => options.onOnceComplete())
        }
      }
      return
    }
    send(res, 404, {message: 'Not found'})
  })

  // Node would cut off any request after 5 minutes, however large the upload is
  server.requestTimeout = 0

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {server.off('error', reject); resolve()})
    })
  } catch (error) {
    clearInterval(cleanup)
    server.close()
    throw error
  }
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Could not start upload server')
  }
  return {port: address.port, path, close: () => new Promise(resolve => {
    clearInterval(cleanup)
    server.close(() => {
      void Promise.all([...direct, ...[...uploads.values()].filter(upload => !upload.savedName).map(discard)]).then(() => resolve())
    })
    server.closeAllConnections()
  })}
}
