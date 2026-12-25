import http, {type IncomingMessage, type ServerResponse} from 'node:http'
import {mkdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createDecipheriv, randomBytes} from 'node:crypto'
import {renderSecretPage} from '#secret/SecretPage'

export type SecretServer = {port: number; path: string; key: string; close: () => Promise<void>}

type SecretOptions = {
  onSecret: (file: string) => void
  onError?: (error: Error) => void
}

const MAX_BODY = 256 * 1024
const IV_LENGTH = 12
const TAG_LENGTH = 16

const send = (res: ServerResponse, status: number, message: string) => {
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'})
  res.end(JSON.stringify({message}))
}

const readBody = async (req: IncomingMessage): Promise<Buffer | null> => {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size <= MAX_BODY) {
      parts.push(chunk)
    }
  }
  return size > MAX_BODY ? null : Buffer.concat(parts)
}

/** Returns null if the body was not encrypted with this key. */
const decrypt = (body: Buffer, key: Buffer): Buffer | null => {
  if (body.length <= IV_LENGTH + TAG_LENGTH) {
    return null
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, IV_LENGTH))
    decipher.setAuthTag(body.subarray(-TAG_LENGTH))
    return Buffer.concat([decipher.update(body.subarray(IV_LENGTH, -TAG_LENGTH)), decipher.final()])
  } catch {
    return null
  }
}

export const startSecretServer = async (directory: string, options: SecretOptions): Promise<SecretServer> => {
  const path = `/secret/${randomBytes(24).toString('base64url')}`
  const key = randomBytes(32)
  let used = false

  const server = http.createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    const pathname = (req.url ?? '/').split('?')[0]
    if (pathname !== path) {send(res, 404, 'Not found'); return}
    if (req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'",
      })
      res.end(renderSecretPage())
      return
    }
    if (req.method !== 'POST') {send(res, 405, 'Method not allowed'); return}
    try {
      const body = await readBody(req)
      if (!body) {send(res, 413, 'Text is too long'); return}
      const secret = decrypt(body, key)
      if (!secret) {send(res, 400, 'Could not decrypt. Check that you opened the full link.'); return}
      // checked and set without an await in between, so only one request can win
      if (used) {send(res, 410, 'This link has already been used'); return}
      used = true
      const file = join(directory, 'secret.txt')
      try {
        await mkdir(directory, {recursive: true, mode: 0o700})
        await writeFile(file, secret, {mode: 0o600, flag: 'wx'})
      } catch (error) {
        used = false
        throw error
      }
      send(res, 201, 'Received')
      // report right away: the sender may already be gone, the file is saved either way
      options.onSecret(file)
    } catch (error) {
      options.onError?.(error instanceof Error ? error : new Error(String(error)))
      if (!res.headersSent) {
        send(res, 500, 'Could not save the secret')
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {server.off('error', reject); resolve()})
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Could not start secret server')
  }
  return {
    port: address.port, path, key: key.toString('base64url'), close: () => new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
}
