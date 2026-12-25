import http, {type ServerResponse} from 'node:http'
import {execFile} from 'node:child_process'
import {createReadStream} from 'node:fs'
import {mkdir, readdir, stat, symlink} from 'node:fs/promises'
import {basename, dirname, extname, join, resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
import {Readable, Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {promisify} from 'node:util'
import {createTempDirectory} from '#utils/tempFunctions'

export type SharedFile = {name: string; file: string; size: number}
export type ServeServer = {
  port: number
  path: string
  /** With `once`: makes the link usable again, because the download did not arrive. */
  release: () => void
  close: () => Promise<void>
}

type Collected = {files: SharedFile[]; skipped: number; cleanup: () => Promise<void>}

/**
 * Builds the fixed list of what may be downloaded. Explicitly named paths are always included,
 * hidden files and symlinks found inside directories are not.
 */
export const collectFiles = async (paths: string[], zip: boolean): Promise<Collected> => {
  const files: SharedFile[] = []
  const roots: string[] = []
  let skipped = 0

  const add = async (name: string, file: string) => {
    files.push({name, file, size: (await stat(file)).size})
  }
  const walk = async (directory: string, prefix: string) => {
    const entries = await readdir(directory, {withFileTypes: true})
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(directory, entry.name)
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) {
        skipped++
      }
      else if (entry.isDirectory()) {
        await walk(file, `${prefix}${entry.name}/`)
      }
      else if (entry.isFile()) {
        await add(`${prefix}${entry.name}`, file)
      }
    }
  }

  for (const path of paths) {
    const source = resolve(path)
    const info = await stat(source)
    const label = basename(source) || 'root'
    let name = label
    const extension = info.isFile() ? extname(label) : ''
    const stem = label.slice(0, label.length - extension.length)
    for (let index = 1; roots.includes(name); index++) name = `${stem} (${index})${extension}`
    roots.push(name)
    if (info.isFile()) {
      await add(name, source)
    }
    else if (info.isDirectory()) {
      await walk(source, paths.length > 1 ? `${name}/` : '')
    }
    else {
      throw new Error(`${path} is neither a file nor a directory`)
    }
  }
  if (!files.length) {
    throw new Error('Nothing to serve')
  }
  if (!zip) {
    return {files, skipped, cleanup: async () => {}}
  }

  const {path: temp, cleanup} = await createTempDirectory('tunli-serve-')
  try {
    // pack exactly the collected files, so the archive follows the same rules as the listing:
    // mirror them as links in a staging directory and let tar follow those
    const single = paths.length === 1
    const label = basename(resolve(paths[0]!)) || 'root'
    const isDirectory = single && (await stat(resolve(paths[0]!))).isDirectory()
    const archiveName = `${single ? label : 'files'}.tar.gz`
    const archive = join(temp, 'archive.tar.gz')
    const staging = join(temp, 'content')
    for (const file of files) {
      const target = join(staging, isDirectory ? label : '', file.name)
      await mkdir(dirname(target), {recursive: true})
      await symlink(file.file, target)
    }
    await promisify(execFile)('tar', ['-czhf', archive, '-C', staging, '.'], {env: {...process.env, COPYFILE_DISABLE: '1'}})
    return {files: [{name: archiveName, file: archive, size: (await stat(archive)).size}], skipped, cleanup}
  } catch (error) {
    await cleanup()
    throw error
  }
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

const encodePath = (name: string) => name.split('/').map(encodeURIComponent).join('/')

const renderListing = (files: SharedFile[]) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Download files · tunli</title><style>
:root{font-family:system-ui,-apple-system,sans-serif;color-scheme:light dark}
body{max-width:680px;margin:0 auto;padding:6vh 24px}ul{list-style:none;padding:0}
li{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid #8885;word-break:break-all}
span{color:#777;white-space:nowrap}
</style></head><body><h1>Download files</h1><ul>${files.map(file =>
  `<li><a href="./${escapeHtml(encodePath(file.name))}" download>${escapeHtml(file.name)}</a><span>${(file.size / 1024 / 1024).toFixed(1)} MB</span></li>`,
).join('')}</ul></body></html>`

export const startServeServer = async (files: SharedFile[], options: {onDownload: (name: string) => void; once?: boolean}): Promise<ServeServer> => {
  const path = `/serve/${randomBytes(24).toString('base64url')}`
  const byName = new Map(files.map(file => [file.name, file]))

  // with `once` the single download is reserved as soon as it starts
  let taken = false

  const notFound = (res: ServerResponse) => {
    res.writeHead(404, {'content-type': 'text/plain'})
    res.end('Not found')
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('cache-control', 'no-store')
    if (req.method !== 'GET' && req.method !== 'HEAD') {res.writeHead(405); res.end(); return}
    let pathname: string
    try {pathname = decodeURIComponent((req.url ?? '/').split('?')[0]!)} catch {notFound(res); return}
    if (pathname === path) {
      // relative links need the trailing slash
      res.writeHead(302, {location: `./${path.slice(path.lastIndexOf('/') + 1)}/`})
      res.end()
      return
    }
    if (pathname === `${path}/`) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      })
      res.end(renderListing(files))
      return
    }
    // only exact names from the list, never a path on disk built from the request
    const file = pathname.startsWith(`${path}/`) ? byName.get(pathname.slice(path.length + 1)) : undefined
    if (!file) {notFound(res); return}
    let reserved = false
    try {
      const size = (await stat(file.file)).size
      if (options.once && req.method === 'GET') {
        if (taken) {res.writeHead(410); res.end('This link has already been used'); return}
        taken = reserved = true
      }
      const fallback = basename(file.name).replace(/[^\x20-\x7e]|["\\]/g, '_')
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': size,
        // let nginx in front of the relay pass the data on at the pace of the downloader
        'x-accel-buffering': 'no',
        'content-disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(basename(file.name))}`,
      })
      if (req.method === 'HEAD') {res.end(); return}
      let sent = 0
      // never more than announced, even if the file grows meanwhile
      const source = size ? createReadStream(file.file, {end: size - 1}) : Readable.from([])
      const count = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          sent += chunk.length
          // a shrunk file must not look like a complete download
          callback(null, chunk)
        },
        flush(callback) {callback(sent === size ? null : new Error('File changed while sending'))},
      })
      await pipeline(source, count, res)
      options.onDownload(file.name)
    } catch {
      if (reserved) {
        taken = false
      }
      if (!res.headersSent) {
        notFound(res)
      }
      else {
        res.destroy()
      }
    }
  })

  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {server.off('error', reject); done()})
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Could not start download server')
  }
  return {port: address.port, path, release: () => {taken = false}, close: () => new Promise(done => {
    server.close(() => done())
    server.closeAllConnections()
  })}
}
