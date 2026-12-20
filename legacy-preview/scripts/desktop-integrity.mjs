import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

// Compare the actual distribution with a local receipt. Paths to open come
// from the directory itself, never the contents of a supplied receipt.
// Checksums detect incomplete copies; they do not authenticate a publisher.
export function inventory(root) {
  const files = Object.create(null)
  let bytes = 0, count = 0
  function visit(relative) {
    const path = join(root, relative)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (!/^[@A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name) || ++count > 6000)
          throw Error('invalid_desktop_path')
        visit(relative ? relative + '/' + name : name)
      }
      return
    }
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024 ||
        (bytes += stat.size) > 384 * 1024 * 1024) throw Error('invalid_desktop_file')
    if (relative !== 'desktop.json')
      files[relative] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  visit('')
  return { ...files }
}

export function verifyDesktop(root) {
  const files = inventory(root)
  const receipt = JSON.parse(readFileSync(join(root, 'desktop.json')))
  if (receipt.schema !== 1 || receipt.mode !== 'preview' || !isDeepStrictEqual(files, receipt.files))
    throw Error('incomplete_desktop')
  return receipt
}
