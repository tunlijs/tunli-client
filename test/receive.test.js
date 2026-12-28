import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Script} from 'node:vm'
import {Readable, Writable} from 'node:stream'
import {startReceiveServer} from '../dist/receive/ReceiveServer.js'
import {printToStdout} from '../dist/receive/printToStdout.js'

const sha256 = body => createHash('sha256').update(body).digest('hex')

const create = async (base, name, size) => {
  const res = await fetch(`${base}uploads`, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({name, size}),
  })
  return {status: res.status, data: await res.json()}
}

const put = (base, id, offset, body, digest = sha256(body)) => fetch(`${base}uploads/${id}`, {
  method: 'PUT',
  headers: {'content-type': 'application/octet-stream', 'x-upload-offset': String(offset), 'x-chunk-sha256': digest},
  body,
})

test('chunked upload resumes at a confirmed offset and never exposes a partial file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-'))
  const received = []
  const receiver = await startReceiveServer(dir, {
    once: false,
    maxBytes: 8 * 1024 * 1024,
    onUpload: (name, bytes) => received.push({name, bytes}),
    onOnceComplete: () => {},
  })
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}/`
  try {
    assert.equal((await fetch(base.slice(0, -1))).status, 200)
    const page = await fetch(base)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /can resume/)
    assert.doesNotThrow(() => new Script(html.split('<script>')[1].split('</script>')[0]))
    assert.equal((await fetch(`http://127.0.0.1:${receiver.port}/`)).status, 404)

    const first = Buffer.alloc(4 * 1024 * 1024, 42)
    const last = Buffer.from('last chunk')
    const {status, data} = await create(base, 'archive.zip', first.length + last.length)
    assert.equal(status, 201)
    assert.equal(data.chunkSize, first.length)
    assert.equal((await put(base, data.id, 0, first)).status, 200)

    const resumed = await (await fetch(`${base}uploads/${data.id}`)).json()
    assert.equal(resumed.offset, first.length)
    assert.deepEqual((await readdir(dir)).filter(name => !name.endsWith('.part')), [])
    assert.equal((await put(base, data.id, 0, first)).status, 409)
    assert.equal((await put(base, data.id, first.length, last, '0'.repeat(64))).status, 400)
    assert.equal((await (await fetch(`${base}uploads/${data.id}`)).json()).offset, first.length)
    assert.equal((await put(base, data.id, first.length, last)).status, 200)

    const completed = await fetch(`${base}uploads/${data.id}/complete`, {method: 'POST'})
    assert.equal(completed.status, 201)
    assert.equal((await completed.json()).savedName, 'archive.zip')
    assert.deepEqual(await readFile(join(dir, 'archive.zip')), Buffer.concat([first, last]))
    assert.deepEqual(received, [{name: 'archive.zip', bytes: first.length + last.length}])

    const next = await create(base, 'archive.zip', 3)
    assert.equal((await put(base, next.data.id, 0, Buffer.from('new'))).status, 200)
    assert.equal((await fetch(`${base}uploads/${next.data.id}/complete`, {method: 'POST'})).status, 201)
    assert.equal((await readFile(join(dir, 'archive (1).zip'), 'utf8')), 'new')
    assert.equal((await create(base, '../evil', 1)).status, 400)
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})

test('once permits a cancelled session to be replaced and closes after completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-'))
  let completed = 0
  const receiver = await startReceiveServer(dir, {
    once: true,
    maxBytes: 4,
    onUpload: () => {},
    onOnceComplete: () => completed++,
  })
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}/`
  try {
    assert.equal((await create(base, 'large', 5)).status, 413)
    const contenders = await Promise.all([create(base, 'cancelled', 3), create(base, 'other', 3)])
    assert.deepEqual(contenders.map(result => result.status).sort((a, b) => a - b), [201, 410])
    const cancelled = contenders.find(result => result.status === 201)
    assert.equal((await create(base, 'second', 3)).status, 410)
    assert.equal((await fetch(`${base}uploads/${cancelled.data.id}`, {method: 'DELETE'})).status, 204)
    const accepted = await create(base, 'small', 3)
    assert.equal((await put(base, accepted.data.id, 0, Buffer.from('yes'))).status, 200)
    assert.equal((await fetch(`${base}uploads/${accepted.data.id}/complete`, {method: 'POST'})).status, 201)
    assert.equal((await create(base, 'other', 2)).status, 410)
    assert.equal((await readFile(join(dir, 'small'), 'utf8')), 'yes')
    assert.equal(completed, 1)
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})

test('a retried chunk replaces the attempt that is still hanging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-stale-'))
  const receiver = await startReceiveServer(dir, {once: false, maxBytes: 1024, onUpload() {}, onOnceComplete() {}})
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}/`
  try {
    const {data} = await create(base, 'a.txt', 4)
    // sends half a chunk and then nothing
    const stale = fetch(`${base}uploads/${data.id}`, {
      method: 'PUT', duplex: 'half', headers: {'x-upload-offset': '0', 'x-chunk-sha256': sha256('abcd')},
      body: new ReadableStream({start(controller) {controller.enqueue(new TextEncoder().encode('ab'))}}),
    }).catch(() => null)
    await new Promise(done => setTimeout(done, 200))
    assert.equal((await put(base, data.id, 0, 'abcd')).status, 200)
    await stale

    // cancelling works while a chunk hangs
    const other = (await create(base, 'b.txt', 4)).data
    const hanging = fetch(`${base}uploads/${other.id}`, {
      method: 'PUT', duplex: 'half', headers: {'x-upload-offset': '0', 'x-chunk-sha256': sha256('abcd')},
      body: new ReadableStream({start(controller) {controller.enqueue(new TextEncoder().encode('ab'))}}),
    }).catch(() => null)
    await new Promise(done => setTimeout(done, 200))
    assert.equal((await fetch(`${base}uploads/${other.id}`, {method: 'DELETE'})).status, 204)
    await hanging
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})

test('a single request uploads a file or data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-direct-'))
  const events = []
  const receiver = await startReceiveServer(dir, {
    once: false, maxBytes: 8, onOnceComplete() {},
    onStart: (id, name) => events.push(`start ${name}`),
    onUpload: name => events.push(`done ${name}`),
    onAbort: (id, reason) => events.push(`abort ${reason}`),
  })
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}`
  try {
    const named = await fetch(`${base}/my%20file.txt`, {method: 'PUT', body: 'hello'})
    assert.equal(named.status, 201)
    assert.deepEqual(await named.json(), {savedName: 'my file.txt', size: 5})
    assert.equal(await readFile(join(dir, 'my file.txt'), 'utf8'), 'hello')

    const posted = await fetch(base, {method: 'POST', headers: {'content-type': 'application/json'}, body: '{"a":1}'})
    assert.match((await posted.json()).savedName, /^data-\d{8}-\d{6}\.json$/)

    assert.equal((await fetch(base, {method: 'POST', body: 'far too large'})).status, 413)
    // without a content-length the limit applies while receiving
    const stream = new ReadableStream({start(controller) {
      controller.enqueue(new TextEncoder().encode('far too large'))
      controller.close()
    }})
    assert.equal((await fetch(base, {method: 'POST', body: stream, duplex: 'half'})).status, 413)
    assert.equal((await fetch(`${base}/%2E%2E%2Fevil`, {method: 'PUT', body: 'x'})).status, 400)
    assert.equal((await readdir(dir)).length, 2)
    assert.deepEqual(events.slice(0, 2), ['start my file.txt', 'done my file.txt'])
    assert.equal(events.at(-1), 'abort File is too large')
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})

test('once accepts a single direct upload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-direct-once-'))
  let completed = 0
  const receiver = await startReceiveServer(dir, {once: true, maxBytes: 8, onUpload() {}, onOnceComplete: () => completed++})
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}`
  try {
    assert.equal((await fetch(`${base}/a`, {method: 'PUT', body: 'a'})).status, 201)
    assert.equal((await fetch(`${base}/b`, {method: 'PUT', body: 'b'})).status, 410)
    assert.equal((await create(`${base}/`, 'c', 1)).status, 410)
    assert.equal(completed, 1)
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})

test('forms, silent senders and local errors are turned down', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-reject-'))
  const rejected = []
  const receiver = await startReceiveServer(dir, {
    once: false, maxBytes: 1024, idleTimeout: 200, onOnceComplete() {},
    onUpload() {throw Object.assign(new Error('EACCES: /secret/path'), {code: 'EACCES'})},
    onReject: reason => rejected.push(reason),
  })
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}`
  try {
    const form = new FormData()
    form.set('file', new Blob(['x']), 'x.txt')
    assert.equal((await fetch(base, {method: 'POST', body: form})).status, 415)
    assert.equal(rejected.length, 1)

    const failed = await fetch(`${base}/a`, {method: 'PUT', body: 'a'})
    assert.equal(failed.status, 500)
    assert.deepEqual(await failed.json(), {message: 'Could not save upload'})

    const silent = await fetch(`${base}/b`, {
      method: 'PUT', duplex: 'half',
      body: new ReadableStream({start(controller) {controller.enqueue(new TextEncoder().encode('b'))}}),
    })
    assert.equal(silent.status, 500)
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})

test('a repeated complete waits for the data to be handled, once ends without its sender', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-pending-'))
  let release
  const handled = new Promise(done => {release = done})
  let completed = 0
  const receiver = await startReceiveServer(dir, {
    once: true, maxBytes: 1024, onUpload: () => handled, onOnceComplete: () => completed++,
  })
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}/`
  try {
    const {data} = await create(base, 'a', 1)
    await put(base, data.id, 0, 'a')
    const url = `${base}uploads/${data.id}/complete`
    const gaveUp = new AbortController()
    const first = fetch(url, {method: 'POST', signal: gaveUp.signal}).catch(() => null)
    await new Promise(done => setTimeout(done, 100))
    gaveUp.abort()
    await first
    let answered = false
    const second = fetch(url, {method: 'POST'}).then(res => {answered = true; return res})
    await new Promise(done => setTimeout(done, 100))
    assert.equal(answered, false)
    assert.equal(completed, 0)
    release()
    assert.equal((await (await second).json()).savedName, 'a')
    await new Promise(done => setTimeout(done, 50))
    assert.equal(completed, 1)
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})

const printed = async (chunks, endLine, isTTY = false) => {
  const out = []
  const sink = new Writable({write(chunk, _encoding, callback) {out.push(chunk); callback()}})
  sink.isTTY = isTTY
  await printToStdout(Readable.from(chunks.map(chunk => Buffer.from(chunk))), sink, endLine)
  return Buffer.concat(out).toString('utf8')
}

test('printing keeps pipes intact, ends lines of text and cleans terminal output', async () => {
  assert.equal(await printed(['a\rb'], false), 'a\rb')
  assert.equal(await printed(['first'], true), 'first\n')
  assert.equal(await printed(['first\n'], true), 'first\n')
  assert.equal(await printed([], true), '')
  assert.equal(await printed(['a\u001b[31m\r\u009bb'], false, true), 'a[31mb\n')
})

test('a failed completion can be retried without a second copy, an aborted upload leaves nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tunli-receive-retry-'))
  const aborted = []
  let attempts = 0
  const receiver = await startReceiveServer(dir, {
    once: false, maxBytes: 1024, onOnceComplete() {},
    onUpload() {
      if (++attempts === 1) {
        throw new Error('not yet')
      }
    },
    onAbort: (id, reason, final) => aborted.push({reason, final}),
  })
  const base = `http://127.0.0.1:${receiver.port}${receiver.path}/`
  try {
    const {data} = await create(base, 'a', 1)
    await put(base, data.id, 0, 'a')
    const complete = () => fetch(`${base}uploads/${data.id}/complete`, {method: 'POST'})
    assert.equal((await complete()).status, 500)
    assert.equal((await complete()).status, 201)
    assert.deepEqual(await readdir(dir), ['a'])

    assert.equal((await fetch(`${base}%C2%9Bx`, {method: 'PUT', body: 'x'})).status, 400)

    const gaveUp = new AbortController()
    const direct = fetch(`${base}b`, {
      method: 'PUT', duplex: 'half', signal: gaveUp.signal,
      body: new ReadableStream({start(controller) {controller.enqueue(new TextEncoder().encode('b'))}}),
    }).catch(() => null)
    await new Promise(done => setTimeout(done, 200))
    gaveUp.abort()
    await direct
    await new Promise(done => setTimeout(done, 200))
    assert.deepEqual(aborted.at(-1), {reason: 'Connection lost', final: true})
    assert.deepEqual(await readdir(dir), ['a'])
  } finally {
    await receiver.close()
    await rm(dir, {recursive: true, force: true})
  }
})
