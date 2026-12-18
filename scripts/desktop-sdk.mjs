import { createRequire } from 'node:module'
import { join } from 'node:path'
import { modules } from '../preview/sdk.mjs'
import { outputOf, notices } from './worker.mjs'

// Bundle one set of imports per process. No paths from the release manifest,
// a QQ event, or a user profile are consulted to resolve these entry points.
export async function desktopSdk(root, put) {
  const penguin = join(root, 'penguin')
  const { build } = createRequire(join(penguin, 'package.json'))('esbuild')
  const inputs = {}
  const loaders = []
  for (const [group, entries] of Object.entries(modules)) {
    const contents = entries.map(([source, ...names]) => {
      const spec = source === 'smol-toml' ? source : '../../../' + source
      return 'export { ' + names.join(', ') + ' } from ' + JSON.stringify(spec)
    })
    const out = await build({
      absWorkingDir: penguin,
      stdin: { contents: contents.join('\n'), resolveDir: join(penguin, 'packages/core') },
      bundle: true,
      target: 'node24',
      format: 'esm',
      platform: 'node',
      write: false,
      metafile: true,
      keepNames: true,
      minifyWhitespace: true,
      logLevel: 'silent',
      define: {
        'process.env.WS_NO_BUFFER_UTIL': '"1"',
        'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
      },
      banner: {
        js: [
          'import {createRequire as cr} from "node:module";',
          'import {fileURLToPath as fp} from "node:url";',
          'import {dirname as dn} from "node:path";',
          'var require=cr(import.meta.url),__filename=fp(import.meta.url),__dirname=dn(__filename);',
        ].join(' '),
      },
    })
    Object.assign(inputs, outputOf(out).inputs)
    put('preview/sdk-' + group + '.mjs', out.outputFiles[0].contents)
    loaders.push('  if (section === "' + group + '") return import("./sdk-' + group + '.mjs");')
  }
  put('preview/sdk.mjs', [
    'import { verifyDesktop } from "../scripts/desktop-integrity.mjs";',
    'import { fileURLToPath } from "node:url";',
    'verifyDesktop(fileURLToPath(new URL("..", import.meta.url)));',
    'export async function sdk(_root, section) {',
    ...loaders,
    '  throw Error("unknown_sdk");',
    '}', '',
  ].join('\n'))
  put('preview/NOTICES.txt', notices(penguin, inputs))
}
