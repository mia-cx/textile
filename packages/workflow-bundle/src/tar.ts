const BLOCK = 512
const decoder = new TextDecoder()

/** A NUL-terminated header field. */
const text = (bytes: Uint8Array, start: number, length: number) => {
  const field = bytes.subarray(start, start + length)
  const end = field.indexOf(0)
  return decoder.decode(end === -1 ? field : field.subarray(0, end))
}

const octal = (bytes: Uint8Array, start: number, length: number) =>
  Number.parseInt(text(bytes, start, length).trim() || '0', 8)

/** A pax header's `path` record, which names the entry after it. */
const paxPath = (data: Uint8Array) => {
  for (const record of decoder.decode(data).split('\n')) {
    const match = /^\d+ path=(.*)$/s.exec(record)
    if (match?.[1] !== undefined) return match[1]
  }
  return undefined
}

/**
 * A package tarball's regular files, by path inside the package. npm packs everything under one
 * top-level directory, `package/` by convention, which is dropped as npm drops it. Links and paths
 * that climb out are skipped, as npm's extraction skips them.
 */
export const untar = (bytes: Uint8Array): Map<string, Uint8Array> => {
  const files = new Map<string, Uint8Array>()
  let longName: string | undefined
  for (let offset = 0; offset + BLOCK <= bytes.length; ) {
    const header = bytes.subarray(offset, offset + BLOCK)
    if (header.every((byte) => byte === 0)) break
    const size = octal(header, 124, 12)
    // Anything else would move backwards through the archive, or nowhere.
    if (!(size >= 0)) throw new Error('a file in its tarball has no valid size.')
    const type = String.fromCharCode(header[156] ?? 0)
    const data = bytes.subarray(offset + BLOCK, offset + BLOCK + size)
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK
    // pax extended headers and GNU long names name the entry that follows.
    if (type === 'x') {
      longName = paxPath(data) ?? longName
      continue
    }
    if (type === 'L') {
      longName = text(data, 0, data.length)
      continue
    }
    const prefix = text(header, 257, 6) === 'ustar' ? text(header, 345, 155) : ''
    const name =
      longName ?? (prefix === '' ? text(header, 0, 100) : `${prefix}/${text(header, 0, 100)}`)
    longName = undefined
    if (type !== '0' && type !== '\0' && type !== '7') continue
    const parts = name
      .split('/')
      .slice(1)
      .filter((part) => part !== '' && part !== '.')
    if (parts.length === 0 || parts.includes('..')) continue
    files.set(parts.join('/'), data)
  }
  return files
}
