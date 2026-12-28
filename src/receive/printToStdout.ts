import type {Readable, Writable} from 'node:stream'

// control characters that could reprogram a terminal; tab and line breaks stay
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu

const write = (out: Writable, data: Buffer | string) => new Promise<void>((resolve, reject) => {
  out.write(data, error => error ? reject(error) : resolve())
})

/**
 * Passes data through unchanged into a pipe or file. A terminal gets it without control characters.
 * `endLine` adds a missing final line break, so that the next upload starts on its own line.
 */
export const printToStdout = async (source: Readable, out: Writable & {isTTY?: boolean}, endLine: boolean): Promise<void> => {
  if (!out.isTTY) {
    let lastByte: number | undefined
    for await (const chunk of source) {
      lastByte = (chunk as Buffer).at(-1) ?? lastByte
      await write(out, chunk as Buffer)
    }
    if (endLine && lastByte !== undefined && lastByte !== 0x0a) {
      await write(out, '\n')
    }
    return
  }
  source.setEncoding('utf8')
  let last = '\n'
  for await (const chunk of source) {
    const text = (chunk as string).replace(CONTROL, '')
    if (text) {
      last = text.slice(-1)
      await write(out, text)
    }
  }
  if (last !== '\n') {
    await write(out, '\n')
  }
}
