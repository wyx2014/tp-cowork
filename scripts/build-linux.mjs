/** Build a standalone Linux x64 Debian package on a native Linux host. */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { harnessRoot, npmCli, productRoot, runCommand } from './package-command.mjs'
import { builtHub, resolveSkillHubUpdateUrl, standaloneBuildVersion } from './build-windows.mjs'
import { prepareDesktopBranding } from './desktop-branding.mjs'
import { COMPUTER_USE_BUNDLE } from './packaged-computer-use.mjs'
import { readProductVersion } from './product-version.mjs'

/** Refuse incomplete or ambiguous output so an old package cannot masquerade as this build. */
export async function linuxInstallerNames(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const names = entries.filter(entry => entry.isFile() && entry.name.endsWith('.deb')).map(entry => entry.name)
  if (names.length !== 1) throw new Error(`TP Cowork: expected one .deb package, found ${names.length}`)
  return names
}

/** Copy verified packages with streaming checksums, Linux YAML manifest, and exact source revisions. */
export async function collectLinuxInstallers(source, output, revisions) {
  const names = await linuxInstallerNames(source)
  await mkdir(output, { recursive: true })
  for (const name of names) {
    const sha256 = createHash('sha256')
    const sha512 = createHash('sha512')
    let size = 0
    for await (const bytes of createReadStream(join(source, name))) {
      sha256.update(bytes)
      sha512.update(bytes)
      size += bytes.length
    }
    const sha512Base64 = sha512.digest('base64')
    await copyFile(join(source, name), join(output, name))
    await writeFile(join(output, `${name}.sha256`), `${sha256.digest('hex')}  ${name}\n`)
    if (typeof revisions?.version === 'string' && revisions.version) {
      const channel = revisions.version.includes('-') ? 'nightly' : 'latest'
      const manifest = [
        `version: ${revisions.version}`,
        'files:',
        `  - url: ${name}`,
        `    sha512: ${sha512Base64}`,
        `    size: ${size}`,
        `path: ${name}`,
        `sha512: ${sha512Base64}`,
        `releaseDate: '${new Date().toISOString()}'`,
        '',
      ].join('\n')
      await writeFile(join(output, `${channel}-linux.yml`), manifest)
    }
  }
  await writeFile(join(output, 'build-info.json'), JSON.stringify({ schemaVersion: 1, ...revisions, installers: names }, null, 2) + '\n')
  return names
}

/** Extract the Debian package and execute its bundled runtime before collecting it. */
async function verifyLinuxInstallers(source, product, env, variant) {
  const [deb] = await linuxInstallerNames(source)
  // Ubuntu 22.04's xdg-user-dir does not quote XDG_CONFIG_HOME in its file check.
  const scratch = await mkdtemp(join(tmpdir(), 'tpcowork-linux-'))
  const smoke = async application => {
    await runCommand(join(application, product.artifactPrefix), ['--expose-internals',
      join(productRoot, variant === 'basic' ? 'scripts/smoke-linux-basic-product.mjs' : 'scripts/smoke-windows-product.mjs'), join(application, 'resources'),
      join(productRoot, variant === 'standard' ? 'desktop-product.linux.json' : 'desktop-product.json')], {
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    })
    if (variant !== 'full') {
      await runCommand(process.execPath, [join(productRoot, 'scripts/smoke-linux-ui.mjs'),
        join(application, product.artifactPrefix), join(scratch, 'deb-home'),
        join(productRoot, '.desktop-build/linux-ui', 'deb'),
        join(productRoot, variant === 'basic' ? 'desktop-product.linux-basic.json' : 'desktop-product.linux.json')], { env })
    }
  }
  try {
    const architecture = (await runCommand('dpkg-deb', ['--field', join(source, deb), 'Architecture'], { env, capture: true })).trim()
    if (architecture !== 'amd64') throw new Error(`TP Cowork: unexpected DEB architecture ${architecture}`)
    const packageName = (await runCommand('dpkg-deb', ['--field', join(source, deb), 'Package'], { env, capture: true })).trim()
    if (packageName !== product.artifactPrefix) throw new Error(`TP Cowork: unexpected DEB package ${packageName}`)
    const extracted = join(scratch, 'deb')
    await runCommand('dpkg-deb', ['--extract', join(source, deb), extracted], { env })
    const applications = (await readdir(join(extracted, 'opt')))
      .map(name => join(extracted, 'opt', name))
      .filter(path => existsSync(join(path, product.artifactPrefix)) && existsSync(join(path, 'resources/app.asar')))
    if (applications.length !== 1) throw new Error('TP Cowork: DEB must contain exactly one application')
    if (!existsSync(join(applications[0], 'resources/icon.png'))) {
      throw new Error(`${product.productName}: DEB lacks the packaged runtime window/tray icon`)
    }
    if (variant !== 'full') {
      const desktopEntryPath = join(extracted, 'usr/share/applications', `${product.artifactPrefix}.desktop`)
      if (!existsSync(desktopEntryPath)) {
        throw new Error(`${product.productName}: DEB lacks /usr/share/applications/${product.artifactPrefix}.desktop`)
      }
      const entry = await readFile(desktopEntryPath, 'utf8')
      if (!entry.includes(`Name=${product.displayName ?? product.productName}\n`)) {
        throw new Error(`${product.productName}: desktop menu has unexpected Name`)
      }
      const command = entry.match(/^Exec=(?:"([^"]+)"|(\S+))/mu)
      const executable = command?.[1] ?? command?.[2]
      const expected = `/opt/${basename(applications[0])}/${product.artifactPrefix}`
      if (executable !== expected && executable !== product.artifactPrefix) {
        throw new Error(`${product.productName}: desktop menu does not point to ${expected}`)
      }
      if (!entry.includes(`\nIcon=${product.artifactPrefix}\n`)) throw new Error(`${product.productName}: desktop menu has no product icon`)
      if (!entry.includes(`\nStartupWMClass=${product.artifactPrefix}\n`)) {
        throw new Error(`${product.productName}: desktop menu StartupWMClass must match ${product.artifactPrefix}`)
      }
      for (const size of [48, 128, 256]) {
        if (!existsSync(join(extracted, `usr/share/icons/hicolor/${size}x${size}/apps/${product.artifactPrefix}.png`))) {
          throw new Error(`${product.productName}: DEB lacks the ${size}px menu icon`)
        }
      }
      const control = join(scratch, 'control')
      await runCommand('dpkg-deb', ['--control', join(source, deb), control], { env })
      if (!(await readFile(join(control, 'postinst'), 'utf8')).includes('desktop-shortcut')) {
        throw new Error(`${product.productName}: DEB does not create the desktop shortcut`)
      }
    }
    await smoke(applications[0])
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function buildLinux(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv.filter(value => value !== '--'), options: {
    check: { type: 'boolean', default: false }, plan: { type: 'boolean', default: false }, 'build-version': { type: 'string' },
    variant: { type: 'string' },
  } })
  const variant = values.variant ?? process.env.PACKAGE_VARIANT ?? 'standard'
  const configs = { full: 'desktop-product.json', basic: 'desktop-product.linux-basic.json', standard: 'desktop-product.linux.json' }
  if (!Object.hasOwn(configs, variant)) throw new Error('TP Cowork: Linux variant must be standard, full or basic')
  const config = join(productRoot, configs[variant])
  const product = JSON.parse(await readFile(config, 'utf8'))
  const excludedBundles = [COMPUTER_USE_BUNDLE]
  if (values.plan) {
    console.log(JSON.stringify({ product: product.productName, variant, bundles: product.bundles, excludedBundles, appId: product.appId,
      target: 'linux-x64', runner: 'ubuntu-22.04',
      formats: ['deb'], output: 'dist/installers', deployment: 'standalone',
      verification: variant !== 'full'
        ? 'Extract the DEB, verify the exact selected plugins, launch the real GUI with Chromium sandbox enabled and capture screenshots'
        : 'Extract the DEB and execute bundled Electron, product bundles and offline Python',
      compatibility: 'Kylin Desktop x86_64 requires installation and UI verification on the actual OS' }, null, 2))
    return
  }
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('TP Cowork: Linux 打包需要 Linux x64；请运行 GitHub Actions 的 Build Linux Packages。')
  if ((process.env.PACKAGE_DEPLOYMENT ?? 'standalone') !== 'standalone') throw new Error('TP Cowork: Linux currently supports standalone packaging only')
  const productVersion = readProductVersion(productRoot)
  const env = { ...process.env, TPCOWORK_NPM_CLI: npmCli(), DSH_TELEMETRY_DISABLED: '1',
    DSH_DESKTOP_PRODUCT_NAME: product.productName, DSH_DESKTOP_ARTIFACT_PREFIX: product.artifactPrefix,
    DSH_DESKTOP_PRODUCT_VERSION: productVersion,
    // The menu shows displayName; productName keeps naming the data folder (~/.config/<productName>).
    ...(product.displayName ? { DSH_DESKTOP_DISPLAY_NAME: product.displayName } : {}),
    DSH_DESKTOP_HOMEPAGE: 'https://github.com/wyx2014/tp-cowork' }
  await runCommand(process.execPath, [join(productRoot, 'scripts/check-worktree.mjs')], { env })
  const native = JSON.parse(await readFile(join(harnessRoot, 'apps/desktop/package.json'), 'utf8'))
  const harnessVersion = native.version
  const version = standaloneBuildVersion({ ...env, PACKAGE_BUILD_VERSION: values['build-version'] ?? env.PACKAGE_BUILD_VERSION ?? 'release' }, productVersion)
  const updateUrl = await resolveSkillHubUpdateUrl(env, 'linux-x64')
  const updateChannel = env.DSH_DESKTOP_UPDATE_CHANNEL?.trim() || (version.includes('-') ? 'nightly' : 'latest')
  const buildEnv = {
    ...env,
    TPCOWORK_APP_VERSION: version,
    ...(updateUrl ? { DSH_DESKTOP_UPDATE_URL: updateUrl, DSH_DESKTOP_UPDATE_CHANNEL: updateChannel } : {}),
  }
  await runCommand('pnpm', ['install', '--frozen-lockfile'], { cwd: harnessRoot, env: buildEnv })
  if (!values.check) await prepareDesktopBranding({ configFile: config })
  const artifacts = join(harnessRoot, 'apps/desktop/.desktop-build/targets/linux-x64/unsigned-artifacts')
  const output = join(productRoot, 'dist/installers')
  if (!values.check) {
    await rm(artifacts, { recursive: true, force: true })
    await rm(output, { recursive: true, force: true })
  }
  await runCommand('pnpm', ['run', 'package:desktop:linux:x64:unsigned', '--product', config, '--standalone', '--deb-only',
    '--build-version', version, ...(values.check ? ['--check'] : [])], { cwd: harnessRoot, env: buildEnv })
  if (values.check) return
  await verifyLinuxInstallers(artifacts, product, buildEnv, variant)
  const revision = async cwd => (await runCommand('git', ['rev-parse', 'HEAD'], { cwd, env: buildEnv, capture: true })).trim()
  const names = await collectLinuxInstallers(artifacts, output, {
    productCommit: await revision(productRoot), harnessCommit: await revision(harnessRoot), version, productVersion, harnessVersion,
    platform: 'linux', arch: 'x64', variant, productName: product.productName, bundles: product.bundles,
    deployment: 'standalone', unsigned: true,
    buildHost: { platform: process.platform, arch: process.arch }, guiSmokeVerified: variant !== 'full', kylinMachineVerified: false,
    excludedBundles, ...(product.bundles.includes('@tpcowork/dsh-toolbox') ? await builtHub() : {}),
  })
  if (variant !== 'full') {
    const name = variant === 'basic' ? 'diagnose-linux-basic.sh' : 'diagnose-linux.sh'
    const template = await readFile(join(productRoot, 'scripts/diagnose-linux-basic.sh'), 'utf8')
    const bytes = Buffer.from(template.replaceAll('diagnose-linux-basic.sh', name)
      .replaceAll('TP Cowork Basic', product.productName).replaceAll('tpcowork-basic', product.artifactPrefix))
    await writeFile(join(output, name), bytes, { mode: 0o755 })
    await writeFile(join(output, `${name}.sha256`), `${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`)
  }
  console.log(`TP Cowork: verified Linux packages: ${names.join(', ')}`)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await buildLinux().catch(error => { console.error(error.stack); process.exitCode = 1 })
}
