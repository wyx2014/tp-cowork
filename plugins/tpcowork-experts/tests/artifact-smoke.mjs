/** Built Host/Gateway and browser ModuleLoader smoke; execution has its real Loader suite. */
import assert from 'node:assert/strict'
import { createRequire, isBuiltin, registerHooks } from 'node:module'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = process.env.EXPERTS_PACKAGE_ROOT ?? sourceRoot
const harness = await realpath(resolve(sourceRoot, '../../../deepseek-harness'))
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const declared = new Set([
  ...Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }),
  ...(typeof manifest.name === 'string' ? [manifest.name] : []),
])
const IMPORT_SPECIFIER_RE = /(?:^|\n)[ \t]*(?:import|export)\s+(?:[^;'"`]*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g
function barePackageName(specifier) {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file:') || specifier.startsWith('#') || isBuiltin(specifier)) {
    return null
  }
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}
// Linked desktop installs (`app-boot` routeLinked) resolve only declared peers, unlike the broad test resolver.
for (const file of await readdir(resolve(root, 'lib'))) {
  if (!file.endsWith('.js')) continue
  const code = await readFile(resolve(root, 'lib', file), 'utf8')
  for (const match of code.matchAll(IMPORT_SPECIFIER_RE)) {
    const pkg = barePackageName(match[1] ?? match[2])
    if (pkg !== null) {
      assert.ok(declared.has(pkg), `undeclared Host/artifact peer in ${file}: ${pkg}`)
    }
  }
}
const realRoot = await realpath(root)
const expertsLibPrefixes = [...new Set([root, realRoot].map(dir => {
  const url = pathToFileURL(resolve(dir, 'lib')).href
  return url.endsWith('/') ? url : `${url}/`
}))]
const isExpertsArtifact = parentURL => Boolean(parentURL && expertsLibPrefixes.some(prefix => parentURL.startsWith(prefix)))
const peers = new Map()
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const folder = resolve(directory, entry.name)
    let pkg
    try { pkg = JSON.parse(await readFile(resolve(folder, 'package.json'), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') { await collect(folder); continue } throw error }
    for (const [key, value] of Object.entries(pkg.exports ?? {})) {
      const target = typeof value === 'string' ? value : value?.import ?? value?.default
      if (target && !key.includes('*')) peers.set(pkg.name + (key === '.' ? '' : key.slice(1)), pathToFileURL(resolve(folder, target)).href)
    }
  }
}
await collect(resolve(harness, 'packages')); await collect(resolve(harness, 'vendor'))
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (isExpertsArtifact(context.parentURL)) {
      const pkg = barePackageName(specifier)
      if (pkg !== null && !declared.has(pkg)) {
        throw Object.assign(
          new Error(`Cannot find package '${pkg}' imported from ${fileURLToPath(context.parentURL)} (not declared in ${manifest.name} package.json)`),
          { code: 'ERR_MODULE_NOT_FOUND' },
        )
      }
    }
    return next(peers.get(specifier) ?? specifier, context)
  },
})
const [{ Context }, Registry, RemoteAccess, Gateway, { Peer }, Sessions, Agents, Projections, Tools, Prompt, Fs, Directory, Controller, host, teams] = await Promise.all([
  import('@deepseek-ai/cordis'), import('@deepseek-ai/dsh-typert-registry'), import('@deepseek-ai/dsh-api-remote-access'), import('@deepseek-ai/dsh-api-gateway'), import('@deepseek-ai/dsh-client-connection'),
  import('@deepseek-ai/dsh-session'), import('@deepseek-ai/dsh-agent'), import('@deepseek-ai/dsh-session-projection'),
  import('@deepseek-ai/dsh-tools'), import('@deepseek-ai/dsh-system-prompt'), import('@deepseek-ai/dsh-fs-local'), import('@deepseek-ai/dsh-working-directory'), import('@deepseek-ai/dsh-api-session-controller'),
  import(pathToFileURL(resolve(root, 'lib/host.js'))), import(pathToFileURL(resolve(root, 'lib/teams.js'))),
])
assert.equal(typeof Controller.SessionController.prototype.promptWithAdmission, 'function')
assert.equal(typeof Controller.SessionController.prototype.modelSelectionForStep, 'function')
const ctx = new Context()
try {
  for (const module of [Registry, RemoteAccess, Gateway, Sessions, Projections, Prompt, Tools, Agents, Fs, Directory]) await ctx.plugin(module.default)
  await ctx.plugin({ apply(inner) {
    // This smoke addresses no active session or workflow; those services are never executed.
    inner.provide('sessionController', { inspect: async () => ({ events: [] }) })
    inner.provide('workflowEngine', {})
    inner.provide('subagents', { getProvider: () => undefined })
    inner.provide('toolboxSkills', { inventory: async () => ({ revision: 0, complete: true, items: [] }) })
    inner.provide('toolboxMcp', { inventory: async () => ({ revision: 0, complete: true, items: [] }) })
    inner.provide('toolboxMcpRuntime', { openTask: async () => { throw new Error('experts/mcp-runtime-unavailable') } })
  } })
  const runtime = await ctx.plugin(host)
  const admission = await ctx.plugin(teams)
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const catalog = await ctx.typertGateway.invoke({ peer, namespace: 'toolboxTeams', method: 'inventory', args: {} })
  assert.deepEqual(catalog.items.map(row => row.id), ['asset-research-team', 'supply-chain-bottleneck-team'])
  assert.ok(catalog.items.every(row => row.readiness.state === 'blocked'))
  const snapshot = await ctx.typertGateway.invoke({ peer, namespace: 'experts', method: 'snapshot', args: { request: { sessionId: 'cold-empty' } } })
  assert.deepEqual(snapshot, { run: null, status: null })
  let registration
  runInNewContext(await readFile(resolve(root, 'lib/client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load(value) { registration = value } } }, TextEncoder, TextDecoder, AbortController, structuredClone,
  })
  assert.equal(registration.id, '@tpcowork/dsh-experts')
  const client = registration.factory(name => { throw new Error('Unexpected Client dependency: ' + name) })
  assert.equal(typeof client.apply, 'function')
  assert.equal(client.ExpertsPanel, undefined)
  let unmounted = false
  let restoredInput
  const effects = []
  await client.apply({
    remote: { async $mount() { return () => { unmounted = true } } },
    uiConversation: { events: { register(definition) { restoredInput = definition; return () => { restoredInput = undefined } } } },
    effect(run) { effects.push(run()) },
  })
  assert.equal(restoredInput.kind, 'tpcowork-experts-input')
  effects.forEach(dispose => dispose())
  assert.equal(unmounted, true)
  assert.equal(restoredInput, undefined)
  await admission.dispose(); await runtime.dispose()
  assert.equal(ctx.get('experts'), undefined)
  assert.equal(ctx.get('toolboxTasks'), undefined)
  assert.equal(ctx.sessionProjections.stateOf(Sessions.Session.create(Sessions.SessionId('probe')), 'tpcoworkExperts'), undefined)
  assert.equal(ctx.typert.local.list().length, 0)
  console.log('Compiled experts Host/Gateway, resources, Client ModuleLoader and unload smoke passed.')
} finally { await ctx.fiber.dispose(); hook.deregister() }
