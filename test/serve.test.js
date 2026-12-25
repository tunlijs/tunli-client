import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {collectFiles, startServeServer} from '../dist/serve/ServeServer.js'

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), 'tunli-serve-test-'))
  await mkdir(join(root, 'dir', 'sub'), {recursive: true})
  await writeFile(join(root, 'outside.txt'), 'private')
  await writeFile(join(root, 'dir', 'a b.txt'), 'A')
  await writeFile(join(root, 'dir', 'sub', 'c.txt'), 'C')
  await writeFile(join(root, 'dir', '.env'), 'hidden')
  await symlink(join(root, 'outside.txt'), join(root, 'dir', 'link.txt'))
  return root
}

test('serve offers only the listed files', async () => {
  const root = await fixture()
  const {files, skipped} = await collectFiles([join(root, 'dir')], false)
  const downloads = []
  const server = await startServeServer(files, {onDownload: name => downloads.push(name)})
  const base = `http://127.0.0.1:${server.port}${server.path}`
  try {
    assert.deepEqual(files.map(file => file.name), ['a b.txt', 'sub/c.txt'])
    assert.equal(skipped, 2)
    assert.match(await (await fetch(`${base}/`)).text(), /sub\/c\.txt/)
    assert.equal(await (await fetch(`${base}/a%20b.txt`)).text(), 'A')
    assert.equal(await (await fetch(`${base}/sub/c.txt`)).text(), 'C')
    for (const name of ['.env', 'link.txt', '..%2Foutside.txt', '%2e%2e%2foutside.txt']) {
      assert.equal((await fetch(`${base}/${name}`)).status, 404, name)
    }
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/serve/wrong/a%20b.txt`)).status, 404)
    assert.deepEqual(downloads, ['a b.txt', 'sub/c.txt'])
  } finally {
    await server.close()
    await rm(root, {recursive: true, force: true})
  }
})

test('serve --zip packs the same files', async () => {
  const root = await fixture()
  const {files, cleanup} = await collectFiles([join(root, 'dir')], true)
  try {
    assert.equal(files.length, 1)
    assert.equal(files[0].name, 'dir.tar.gz')
    const listing = execFileSync('tar', ['-tzf', files[0].file]).toString().trim().split('\n').map(line => line.replace(/^\.\//, '')).filter(line => line && !line.endsWith('/')).sort()
    assert.deepEqual(listing, ['dir/a b.txt', 'dir/sub/c.txt'])
    assert.ok((await readFile(files[0].file)).length > 0)
  } finally {
    await cleanup()
    await rm(root, {recursive: true, force: true})
  }
})
