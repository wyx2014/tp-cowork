import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const harness = process.env.TPCOWORK_HARNESS_DIR
  ? resolve(process.env.TPCOWORK_HARNESS_DIR)
  : fileURLToPath(new URL('../../../deepseek-harness/', import.meta.url))
const requireHarness = createRequire(resolve(harness, 'package.json'))
const ts = requireHarness('typescript') as typeof import('typescript')
const { standardDecoratorPlugin } = await import(pathToFileURL(resolve(harness, 'vitest.shared.ts')).href) as {
  standardDecoratorPlugin: () => unknown
}
const paths = ts.readConfigFile(resolve(harness, 'tsconfig.base.json'), ts.sys.readFile).config.compilerOptions.paths as Record<string, string[]>
const alias = Object.entries(paths).map(([key, values]) => ({
  find: new RegExp('^' + key.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace('*', '(.*)') + '$'),
  replacement: resolve(harness, values[0]!).replace('*', '$1'),
}))

export default {
  resolve: { alias },
  plugins: [standardDecoratorPlugin()],
  test: { include: ['tests/*.spec.{ts,tsx}'], environment: 'node', pool: 'threads', maxWorkers: 1 },
}
