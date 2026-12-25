import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {startReceiveServer} from '../dist/receive/ReceiveServer.js'
import {parseReceiveUrl, prepareItems, sendItem} from '../dist/send/SendClient.js'

test('send uploads files and directories to a receiver', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tunli-send-test-'))
  const target = join(root, 'in')
  const big = randomBytes(5 * 1024 * 1024)
  await mkdir(join(root, 'folder'))
  await writeFile(join(root, 'folder', '.hidden'), 'h')
  await writeFile(join(root, 'big.bin'), big)
  await writeFile(join(root, 'empty.txt'), '')
  const receiver = await startReceiveServer(target, {once: false, maxBytes: 10 * 1024 * 1024, onUpload() {}, onOnceComplete() {}})
  const base = parseReceiveUrl(`http://127.0.0.1:${receiver.port}${receiver.path}`)
  const {items, cleanup} = await prepareItems(['big.bin', 'empty.txt', 'folder'].map(name => join(root, name)))
  try {
    for (const item of items) await sendItem(base, item, () => {})
    assert.deepEqual(await readFile(join(target, 'big.bin')), big)
    assert.equal(await readFile(join(target, 'empty.txt'), 'utf8'), '')
    execFileSync('tar', ['-xzf', join(target, 'folder.tar.gz'), '-C', target])
    assert.equal(await readFile(join(target, 'folder', '.hidden'), 'utf8'), 'h')
    assert.equal(parseReceiveUrl('https://example.com/abc/receive/xyz'), 'https://example.com/abc/receive/xyz/')
    assert.throws(() => parseReceiveUrl('https://example.com/other'))
  } finally {
    await cleanup()
    await receiver.close()
    await rm(root, {recursive: true, force: true})
  }
})
