import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Script} from 'node:vm'
import {startSecretServer} from '../dist/secret/SecretServer.js'

const encrypt = async (rawKey, text) => {
  const key = await crypto.subtle.importKey('raw', Buffer.from(rawKey, 'base64url'), 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, new TextEncoder().encode(text))
  return Buffer.concat([iv, Buffer.from(data)])
}

test('secret form accepts one encrypted text and stores it privately', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tunli-secret-'))
  const directory = join(root, 'out')
  let saved
  const server = await startSecretServer(directory, {onSecret: file => {saved = file}})
  const url = `http://127.0.0.1:${server.port}${server.path}`
  const post = body => fetch(url, {method: 'POST', body})
  try {
    const page = await (await fetch(url)).text()
    new Script(page.split('<script>')[1].split('</script>')[0])
    assert.ok(!page.includes(server.key))

    assert.equal((await post('plaintext is rejected, it is not encrypted')).status, 400)
    assert.equal((await post(await encrypt(Buffer.alloc(32).toString('base64url'), 'x'))).status, 400)
    await assert.rejects(stat(directory))

    const text = 'pässword\nsecond line'
    assert.equal((await post(await encrypt(server.key, text))).status, 201)
    assert.equal(await readFile(join(directory, 'secret.txt'), 'utf8'), text)
    assert.equal((await stat(directory)).mode & 0o777, 0o700)
    assert.equal((await stat(join(directory, 'secret.txt'))).mode & 0o777, 0o600)
    assert.equal((await post(await encrypt(server.key, 'again'))).status, 410)
    assert.equal(saved, join(directory, 'secret.txt'))
  } finally {
    await server.close()
    await rm(root, {recursive: true, force: true})
  }
})
