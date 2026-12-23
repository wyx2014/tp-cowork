/** Type-check against published DSH declarations, then bundle the Host-only ESM entry. */
import { createRequire } from 'node:module';
import { readdir, readFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { resolveHubEnvironment } from '../tpcowork-toolbox/src/host/tpcoworkhub/hub-environment.ts';

const root = dirname(fileURLToPath(import.meta.url));
const harness = process.env.TPCOWORK_HARNESS_DIR
  ? resolve(process.env.TPCOWORK_HARNESS_DIR)
  : resolve(root, '../../../deepseek-harness');
const requireHarness = createRequire(resolve(harness, 'package.json'));
const ts = requireHarness('typescript');
const { build } = createRequire(requireHarness.resolve('tsx/package.json'))('esbuild');
const output = resolve(root, 'lib');
const checking = process.argv.includes('--typecheck');

const paths = {};
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue;
    const folder = resolve(directory, entry.name);
    let pkg;
    try { pkg = JSON.parse(await readFile(resolve(folder, 'package.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') { await collect(folder); continue; } throw error; }
    for (const [key, value] of Object.entries(pkg.exports ?? {})) {
      if (!value || typeof value !== 'object' || !value.types || key.includes('*')) continue;
      paths[pkg.name + (key === '.' ? '' : key.slice(1))] = [resolve(folder, value.types)];
    }
  }
}
await collect(resolve(harness, 'packages'));
await collect(resolve(harness, 'vendor'));

const file = resolve(root, 'tsconfig.json');
const config = ts.readConfigFile(file, ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, {
  paths,
  typeRoots: [resolve(harness, 'node_modules/@types')],
  rootDir: resolve(root, '..'),
  noEmit: checking,
});
const program = ts.createProgram(parsed.fileNames, parsed.options);
const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
if (diagnostics.length) {
  process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: () => root, getCanonicalFileName: path => path, getNewLine: () => '\n',
  }));
  process.exit(1);
}
if (checking) {
  console.log('Web search Host types pass.');
} else {
  const hubTable = JSON.parse(await readFile(resolve(root, '../tpcowork-toolbox/hub-environments.json'), 'utf8'));
  const hub = resolveHubEnvironment(hubTable, process.env.TPCOWORK_HUB_ENV);
  await rm(output, { recursive: true, force: true });
  program.emit();
  await mkdir(output, { recursive: true });
  await build({
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    nodePaths: [resolve(harness, 'node_modules')],
    external: ['@deepseek-ai/*'],
    tsconfig: file,
    logLevel: 'warning',
    entryPoints: [resolve(root, 'src/host.ts')],
    outfile: resolve(output, 'host.js'),
    define: {
      __TPCOWORK_HUB_ENDPOINT__: JSON.stringify(hub.endpoint),
    },
  });
  console.log(`Built @tpcowork/dsh-web-search Host (${hub.environment}).`);
}
