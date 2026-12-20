// Opt-in build for the locked Penguin sources. There is no incoming-bubble
// slot in this host. Adapt its view model and chat rows at compile time,
// never the installed app, the trace, the renderer DOM or the model input.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, resolve, relative } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

function one(source, before, after) {
  assert.equal(source.split(before).length, 2, 'review preview web adapter: ' + before.slice(0, 60))
  return source.replace(before, () => after)
}
const chat = 'library/session/src/web/chat/'
const adapter = {
  'packages/web/src/lib/amsp/stream-model.ts'(src) {
    const input = 'export interface UserTextItem {'
    const begin = 'model.items.push({\n          kind: "user_text",\n          id: nextId(model),\n          text: p.text,'
    return 'import { qqBubble } from "qq-preview/transcript";\n' +
      one(one(src, input, input + '\n  qq?: ReturnType<typeof qqBubble>;'), begin,
        `const qq = qqBubble(model, p);
        model.items.push({
          kind: "user_text",
          id: nextId(model),
          ...(qq ? { qq, text: qq.label + "　" + (qq.body || qq.media.map(a => a.label).join("、")) } : { text: p.text }),`)
  },
  [chat + 'message-item.tsx'](src) {
    const at = 'case "user_text": {'
    return 'import { QQHeader } from "qq-preview/header";\n' + one(src, at, at + `
      if (item.qq) {
        const { body } = item.qq;
        return (
          <MessageRow>
            <QQHeader entry={item.qq} pictures={followingImages.length > 0
              ? <SentAttachments images={followingImages.map(routedUrl)} files={[]} /> : null} />
            {body && <MessageBubble variant="user"><bdi dir="auto">{body}</bdi></MessageBubble>}
            <SentMessageMeta atMs={item.atMs} {...(body ? { copyText: body } : {})} />
          </MessageRow>
        );
      }`)
  },
  [chat + 'input-history.ts'](src) {
    return one(src, 'if (item.sender === "harness") continue;', 'if (item.qq || item.sender === "harness") continue;')
  },
  [chat + 'stopped-turn.ts'](src) {
    const at = 'if (item.kind === "user_image") {'
    return one(src, at, 'if (item.kind === "user_text" && item.qq) return null;\n    ' + at)
  },
}

export function previewAdapter(penguin) {
  const used = new Set()
  return {
    name: 'penguin-qq-preview',
    enforce: 'pre',
    resolveId(id) {
      if (id === 'qq-preview/transcript') return fileURLToPath(new URL('../preview/transcript.mjs', import.meta.url))
      if (id === 'qq-preview/header') return fileURLToPath(new URL('../preview/qq-incoming.tsx', import.meta.url))
    },
    transform(source, id) {
      const file = relative(penguin, id).replaceAll('\\', '/')
      if (!Object.hasOwn(adapter, file)) return
      used.add(file)
      return adapter[file](source.replaceAll('\r\n', '\n'))
    },
    generateBundle() {
      assert.deepEqual([...used].sort(), Object.keys(adapter).sort(), 'missing QQ preview view')
    },
  }
}

export async function previewWeb(penguin, outDir) {
  const root = resolve(penguin, 'packages/web')
  const require = createRequire(join(root, 'package.json'))
  const { build } = await import(pathToFileURL(require.resolve('vite')).href)
  const previous = process.cwd()
  try {
    process.chdir(root)
    await build({
      root, configFile: join(root, 'vite.config.ts'), envFile: false, logLevel: 'error',
      plugins: [previewAdapter(penguin)],
      build: { outDir, emptyOutDir: false },
    })
  } finally {
    process.chdir(previous)
  }
}
