// Build against installed DSH declarations without modifying its workspace or shared automation files.
import { createRequire } from 'node:module'
import { readdir, readFile, writeFile, mkdir, cp, rm, access, chmod } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { loadCiscoDeployment } from './src/host/skills/cisco-deployment.ts'
import { loadImageExtractDeployment } from './src/host/skills/image-extract-deployment.ts'
import { loadEmailDeployment } from './src/host/email/deployment.ts'
import { resolveHubEnvironment } from './src/host/tpcoworkhub/hub-environment.ts'
import { readProductVersion } from '../../scripts/product-version.mjs'
const root = dirname(fileURLToPath(import.meta.url))
const harness = process.env.TPCOWORK_HARNESS_DIR ? resolve(process.env.TPCOWORK_HARNESS_DIR) : resolve(root, '../../../deepseek-harness')
const requireHarness = createRequire(resolve(harness, 'package.json'))
const ts = requireHarness('typescript')
const { build } = createRequire(requireHarness.resolve('tsx/package.json'))('esbuild')
const output = resolve(root, 'lib')
const optionalEntries = {}
for (const module of ['tpcoworkhub', 'teams', 'web-search-step']) {
  const entry = resolve(root, `src/host/${module}/index.ts`)
  try { await access(entry); optionalEntries[module] = entry }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
const paths = {
  zod: [resolve(harness, 'node_modules/zod')],
  yaml: [resolve(harness, 'packages/skill/skill-filesystem/node_modules/yaml')],
  'postal-mime': [resolve(root, 'node_modules/postal-mime/dist/cjs/postal-mime.d.ts')],
  react: [resolve(dirname(requireHarness.resolve('@types/react/package.json')), 'index.d.ts')],
  'react-dom': [resolve(dirname(requireHarness.resolve('@types/react-dom/package.json')), 'index.d.ts')],
}
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const folder = resolve(directory, entry.name)
    let pkg
    try { pkg = JSON.parse(await readFile(resolve(folder, 'package.json'), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') { await collect(folder); continue } throw error }
    for (const [key, value] of Object.entries(pkg.exports ?? {})) {
      if (!value || typeof value !== 'object' || !value.types || key.includes('*')) continue
      paths[pkg.name + (key === '.' ? '' : key.slice(1))] = [resolve(folder, value.types)]
    }
  }
}
await collect(resolve(harness, 'packages'))
await collect(resolve(harness, 'vendor'))
const checking = process.argv.includes('--typecheck')
if (!checking) await rm(output, { recursive: true, force: true })
for (const face of ['host', 'client']) {
  const config = ts.readConfigFile(resolve(root, `tsconfig.${face}.json`), ts.sys.readFile)
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
  // Team admission shares types with experts/workbench; retain their relative tree in declarations.
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, { paths, typeRoots: [resolve(harness, 'node_modules/@types')], rootDir: resolve(root, '..'), noEmit: checking })
  const program = ts.createProgram([...parsed.fileNames, ...(face === 'host' ? Object.values(optionalEntries) : [])], parsed.options)
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
  if (diagnostics.length) {
    process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: () => root, getCanonicalFileName: path => path, getNewLine: () => '\n',
    }))
    process.exit(1)
  }
  if (!checking) program.emit()
}
if (checking) { console.log('Toolbox Host, Client and contract examples typecheck passed.'); process.exit(0) }
await mkdir(output, { recursive: true })
await cp(resolve(root, 'src/ui/floating-toast.d.ts'), resolve(output, 'types/tpcowork-toolbox/src/ui/floating-toast.d.ts'))
const imageExtractDeployment = await loadImageExtractDeployment(new URL('./', import.meta.url))
const imageExtractFile = resolve(output, 'image-extract.local.json')
await writeFile(imageExtractFile, JSON.stringify(imageExtractDeployment, null, 2) + '\n', { mode: 0o600 })
await chmod(imageExtractFile, 0o600)
const ciscoDeployment = await loadCiscoDeployment(new URL('./', import.meta.url))
const ciscoFile = resolve(output, 'cisco-call.local.json')
await writeFile(ciscoFile, JSON.stringify(ciscoDeployment, null, 2) + '\n', { mode: 0o600 })
await chmod(ciscoFile, 0o600)
console.log(`Toolbox: Cisco office phone ${ciscoDeployment.ciscoQueryUrl && ciscoDeployment.ciscoDialUrl ? 'configured' : 'not configured'}`)
const emailDeployment = await loadEmailDeployment(new URL('./', import.meta.url))
const emailDefaultsFile = resolve(output, 'email-defaults.local.json')
await writeFile(emailDefaultsFile, JSON.stringify(emailDeployment, null, 2) + '\n', { mode: 0o600 })
await chmod(emailDefaultsFile, 0o600)
console.log(`Toolbox: Email server defaults ${emailDeployment.incoming?.host || emailDeployment.imap?.host || emailDeployment.pop3?.host || emailDeployment.smtp?.host ? 'configured' : 'not configured'}`)
// The Hub this build talks to; installers pass TPCOWORK_HUB_ENV (default test), local runs use the local Hub.
const hub = resolveHubEnvironment(JSON.parse(await readFile(resolve(root, 'hub-environments.json'), 'utf8')), process.env.TPCOWORK_HUB_ENV)
console.log(`Toolbox: TP Cowork Hub ${hub.environment} (${hub.endpoint}${hub.outsourceEndpoint ? `, outsource: ${hub.outsourceEndpoint}` : ''}${hub.ssoPortalUrl ? `, ssoPortal: ${hub.ssoPortalUrl}` : ''})`)
await writeFile(resolve(output, 'hub.json'), JSON.stringify(hub, null, 2) + '\n')
const toolboxPackage = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const common = {
  bundle: true, format: 'esm', platform: 'node', target: 'node22',
  define: {
    __TPCOWORK_HUB_ENV__: JSON.stringify(hub.environment),
    __TPCOWORK_HUB_ENDPOINT__: JSON.stringify(hub.endpoint),
    __TPCOWORK_HUB_OUTSOURCE_ENDPOINT__: JSON.stringify(hub.outsourceEndpoint ?? hub.endpoint),
    __TPCOWORK_HUB_SSO_PORTAL_URL__: JSON.stringify(hub.ssoPortalUrl ?? ''),
    __TPCOWORK_BUILD_VERSION__: JSON.stringify(process.env.TPCOWORK_APP_VERSION?.trim() || process.env.DSH_DESKTOP_BUILD_VERSION?.trim() || ''),
    __TPCOWORK_PRODUCT_VERSION__: JSON.stringify(readProductVersion()),
    __TPCOWORK_PACKAGE_VERSION__: JSON.stringify(typeof toolboxPackage.version === 'string' ? toolboxPackage.version : ''),
  },
  nodePaths: [resolve(harness, 'node_modules')], external: ['@deepseek-ai/*', 'react', 'react-dom', 'react/*'],
  tsconfig: resolve(root, 'tsconfig.base.json'), logLevel: 'warning',
  alias: { zod: requireHarness.resolve('zod') },
}
await build({ ...common, entryPoints: {
  host: resolve(root, 'src/host.ts'), contracts: resolve(root, 'src/contracts/index.ts'), remote: resolve(root, 'src/remote.ts'),
  composition: resolve(root, 'src/composition.ts'),
  skills: resolve(root, 'src/host/skills/index.ts'), 'skills-remote': resolve(root, 'src/host/skills/remote.ts'),
  mcp: resolve(root, 'src/host/mcp/index.ts'), 'mcp-remote': resolve(root, 'src/host/mcp/remote.ts'),
  ...optionalEntries,
}, outdir: output, splitting: true, banner: { js: "import { createRequire as __toolboxCreateRequire } from 'node:module'; const require = __toolboxCreateRequire(import.meta.url);" } })
const client = await build({ ...common, entryPoints: [resolve(root, 'src/client.ts')],
  loader: { '.png': 'dataurl' },
  platform: 'browser', target: 'es2022', format: 'cjs', write: false,
})
await writeFile(resolve(output, 'client.js'), `window.__ModuleLoader__.load({id:'@tpcowork/dsh-toolbox',factory(require){const module={exports:{}};const exports=module.exports;\n${client.outputFiles[0].text}\nreturn module.exports;}});\n`)
await mkdir(resolve(output, 'licenses'), { recursive: true })
await cp(resolve(harness, 'node_modules/zod/LICENSE'), resolve(output, 'licenses/zod.txt'))
await cp(resolve(harness, 'LICENSE'), resolve(output, 'licenses/deepseek-harness.txt'))
await cp(resolve(root, 'src/ui/suggestions/assets/LICENSE.txt'), resolve(output, 'licenses/task-suggestion-icons.txt'))
await cp(resolve(root, 'src/ui/suggestions/assets/NOTICE.md'), resolve(output, 'licenses/task-suggestion-icons-notice.md'))
await cp(resolve(root, 'node_modules/postal-mime/LICENSE.txt'), resolve(output, 'licenses/postal-mime.txt'))
await cp(resolve(root, 'runtime-scripts/playwright-launcher.mjs'), resolve(output, 'playwright-launcher.mjs'))
await cp(resolve(root, 'resources/python/tpcowork_auth.py'), resolve(output, 'tpcowork_auth.py'))
for (const sitePackages of ['runtime/python/site-packages', 'runtime/python/Lib/site-packages', 'runtime/python/lib/python3.12/site-packages']) {
  const dir = resolve(root, sitePackages)
  try {
    await access(dir)
    await cp(resolve(root, 'resources/python/tpcowork_auth.py'), resolve(dir, 'tpcowork_auth.py'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}
await writeFile(resolve(output, 'optional-modules.json'), JSON.stringify({ schemaVersion: 1, artifacts: Object.keys(optionalEntries) }, null, 2) + '\n')
// The desktop shell only ever dynamically imports this one file through a thin, generic loader
// (DesktopTpcoworkHubPlugin); no TP Cowork Hub logic lives in the shell itself.
await build({ ...common, external: [...common.external, 'electron'],
  entryPoints: [resolve(root, 'native/tpcoworkhub-desktop.ts')], outfile: resolve(output, 'desktop/tpcoworkhub.js') })
if (process.argv.includes('--install-native')) {
  const target = resolve(root, '../../../deepseek-harness/apps/desktop/lib/tpcoworkhub')
  await mkdir(target, { recursive: true })
  await cp(resolve(output, 'desktop/tpcoworkhub.js'), resolve(target, 'desktop.js'))
}
console.log('Built @tpcowork/dsh-toolbox Host, Client and contracts.' + (process.argv.includes('--install-native') ? ' Installed desktop TP Cowork Hub assets.' : ''))
