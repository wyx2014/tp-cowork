/** Apply the product identity before building the sibling desktop shell. */
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { harnessRoot, productRoot } from './package-command.mjs'

export function productText(text, name) {
  return text.replaceAll('DeepSeek Harness', name)
    .replaceAll('Harness Dev', name)
    .replaceAll('DSH Local Build', name)
    .replaceAll('DSH 本地构建', name)
    .replaceAll('Configure official DeepSeek models to start using Harness', `Configure DeepSeek models to start using ${name}`)
    .replaceAll('Another DSH instance', `Another ${name} instance`)
    .replaceAll('running DSH instance', `running ${name} instance`)
    .replaceAll('运行的 DSH', `运行的 ${name}`)
}

/** Keep one PNG source for native icons, the welcome wordmark, and browser icons. */
export function productSvg(icon, name, wordmark = false) {
  const label = name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  const image = `data:image/png;base64,${icon.toString('base64')}`
  return wordmark
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="48" viewBox="0 0 320 48" role="img" aria-label="${label}"><style>text{fill:#0f1115}@media(prefers-color-scheme:dark){text{fill:#f9fafb}}</style><image href="${image}" width="48" height="48"/><text x="62" y="34" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="32" font-weight="600">${label}</text></svg>\n`
    : `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256" role="img" aria-label="${label}"><image href="${image}" width="256" height="256"/></svg>\n`
}

/** The application's Zai Light and Zai Dark surfaces, used by the macOS disk-image art. */
export const installerPalette = {
  light: { background: '#f8f8f8', text: '#0d0d0d', subtle: 'rgba(13,13,13,0.6)', border: 'rgba(13,13,13,0.1)' },
  dark: { background: '#161616', text: '#f8f8f8', subtle: 'rgba(255,255,255,0.6)', border: 'rgba(255,255,255,0.1)' },
}
function escapeXml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
}

/** macOS disk-image window art: 540x380 points; the builder places the app and Applications icons over the arrow ends. */
export const dmgLayout = { width: 540, height: 380, iconSize: 96, app: { x: 140, y: 214 }, applications: { x: 400, y: 214 } }
function dmgSvg(icon, name) {
  const label = escapeXml(name)
  const { light } = installerPalette
  const { width, height, app, applications } = dmgLayout
  // Disk images are built on macOS, so the art uses its system faces.
  const font = "'PingFang SC','Helvetica Neue',Arial,sans-serif"
  const from = app.x + 70, to = applications.x - 70, y = app.y
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${light.background}"/><image href="data:image/png;base64,${icon.toString('base64')}" x="${width / 2 - 88}" y="40" width="32" height="32"/><text x="${width / 2 - 48}" y="65" font-family="${font}" font-size="24" font-weight="600" fill="${light.text}">${label}</text><text x="${width / 2}" y="106" text-anchor="middle" font-family="${font}" font-size="13" fill="${light.subtle}">将 ${label} 拖到“应用程序”文件夹以完成安装</text><text x="${width / 2}" y="126" text-anchor="middle" font-family="${font}" font-size="12" fill="${light.subtle}">Drag ${label} to Applications to install</text><path d="M${from} ${y}H${to}M${to - 10} ${y - 10}L${to} ${y}L${to - 10} ${y + 10}" fill="none" stroke="${light.text}" stroke-opacity="0.3" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`
}

async function transform(path, change) {
  const previous = await readFile(path, 'utf8')
  const next = change(previous)
  if (next !== previous) await writeFile(path, next)
}

/** Package PNG-compressed images in a standard multi-resolution Windows ICO. */
export async function windowsIcon(icon, sharp) {
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const images = await Promise.all(sizes.map(size => sharp(icon).resize(size, size).png().toBuffer()))
  const table = Buffer.alloc(6 + sizes.length * 16)
  table.writeUInt16LE(1, 2)
  table.writeUInt16LE(sizes.length, 4)
  let offset = table.length
  for (let index = 0; index < sizes.length; index++) {
    const row = 6 + index * 16
    table[row] = table[row + 1] = sizes[index] % 256
    table.writeUInt16LE(1, row + 4)
    table.writeUInt16LE(32, row + 6)
    table.writeUInt32LE(images[index].length, row + 8)
    table.writeUInt32LE(offset, row + 12)
    offset += images[index].length
  }
  return Buffer.concat([table, ...images])
}

export async function macIcon(icon, sharp) {
  const sizes = [128, 256, 512, 1024]
  const chunks = await Promise.all(sizes.map(async (size, index) => {
    const png = await sharp(icon).resize(size, size).png().toBuffer()
    const header = Buffer.alloc(8)
    header.write(['ic07', 'ic08', 'ic09', 'ic10'][index])
    header.writeUInt32BE(png.length + 8, 4)
    return Buffer.concat([header, png])
  }))
  const header = Buffer.alloc(8)
  header.write('icns')
  header.writeUInt32BE(8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4)
  return Buffer.concat([header, ...chunks])
}

function developmentBrand(text) {
  if (text.includes("CFBundleIconFile: 'tpcowork.icns'")) return text
  return text.replace('existsSync, readFileSync, rmSync, writeFileSync', 'copyFileSync, existsSync, readFileSync, rmSync, writeFileSync')
    .replace('JSON.stringify({ ...options, launcher, plist:', "JSON.stringify({ ...options, launcher, icon: createHash('sha256').update(readFileSync(join(options.appRoot, 'resources', 'icon.icns'))).digest('hex'), plist:")
    .replace("execFileSync('/usr/bin/ditto', [source, bundle])", "execFileSync('/usr/bin/ditto', [source, bundle])\n    copyFileSync(join(options.appRoot, 'resources', 'icon.icns'), join(bundle, 'Contents', 'Resources', 'tpcowork.icns'))")
    .replace('const values = {', "const values = {\n      CFBundleIconFile: 'tpcowork.icns',")
}

/** Filter the Windows caption's Application popup using its current localized labels. */
function windowsApplicationMenu(text) {
  return text.replace(/name === (['"])application\1 \? applicationItems\(\)(?!\.filter\()/u, expression =>
    `${expression}.filter(item => ![currentDesktopLocale().messages.checkUpdatesMenu, currentDesktopLocale().messages.cliCommandMenu].includes(item.label ?? ''))`
    + ".filter((item, index, items) => item.type !== 'separator' || (index > 0 && index < items.length - 1 && items[index - 1]?.type !== 'separator'))")
}

/** Use the locally generated ICO so packaging does not download a PNG conversion tool. */
function windowsPackagingIcon(text) {
  const original = "    win: {\n      icon: env.DSH_DESKTOP_PRODUCT_ICON ?? fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)),"
  const branded = "    win: {\n      icon: fileURLToPath(new URL('../resources/icon-windows.ico', import.meta.url)),"
  if (!text.includes(original) && !text.includes(branded)) throw new Error('Missing Windows packaging icon configuration')
  return text.replace(original, branded)
}

/** Verify electron-builder declares the `dsh` protocol scheme (used by macOS Info.plist and Linux `.desktop`). */
export function assertDesktopProtocolConfig(text) {
  if (!/protocols\s*:\s*\[\s*\{[^\]]*schemes\s*:\s*\[[^\]]*['"]dsh['"]/su.test(text)) {
    throw new Error('Missing dsh:// protocol scheme configuration in electron-builder-config.mjs')
  }
}

/** Ensure Windows NSIS installs register `dsh://` with `"%1"` and clean it up on non-upgrade uninstall. */
export function windowsProtocolRegistration(text) {
  const installBlock = [
    '  ; Register the dsh:// URL protocol at install time so portal cold-launch passes the URI via "%1".',
    '  WriteRegStr SHELL_CONTEXT "Software\\Classes\\dsh" "" "URL:${PRODUCT_NAME}"',
    '  WriteRegStr SHELL_CONTEXT "Software\\Classes\\dsh" "URL Protocol" ""',
    '  WriteRegStr SHELL_CONTEXT "Software\\Classes\\dsh\\DefaultIcon" "" \'"$appExe",0\'',
    '  WriteRegStr SHELL_CONTEXT "Software\\Classes\\dsh\\shell\\open\\command" "" \'"$appExe" "%1"\'',
  ].join('\n')
  const uninstallSnippet = [
    '  ${ifNot} ${isUpdated}',
    '    DeleteRegKey SHELL_CONTEXT "Software\\Classes\\dsh"',
    '  ${endIf}',
  ].join('\n')
  let next = text
  if (next.includes('Software\\Classes\\dsh')) {
    if (!/Software\\Classes\\dsh\\shell\\open\\command["']?[^\r\n]*"%1"/iu.test(next)) {
      throw new Error('Windows installer.nsh registers dsh:// without passing "%1"')
    }
    return next
  }
  if (!/!macro\s+customInstall\b/u.test(next)) {
    throw new Error('Missing Windows NSIS customInstall macro in installer.nsh')
  }
  next = next.replace(/(!macro\s+customInstall\b[\s\S]*?)(\r?\n!macroend\b)/u, `$1\n${installBlock}$2`)
  if (/!macro\s+customUnInstall\b/u.test(next)) {
    next = next.replace(/(!macro\s+customUnInstall\b[\s\S]*?)(\r?\n!macroend\b)/u, `$1\n${uninstallSnippet}$2`)
  } else {
    next = next.replace(/\s*$/u, `\n\n!macro customUnInstall\n${uninstallSnippet}\n!macroend\n`)
  }
  return next
}

/** Ensure Windows NSIS silent `/S --updated` upgrades relaunch the updated app (without duplicating `--force-run`). */
export function windowsSilentUpdateRelaunch(text) {
  const relaunchBlock = [
    '  ; Relaunch TP Cowork after a silent `/S --updated` upgrade without duplicating `--force-run`.',
    '  ${if} ${Silent}',
    '  ${andIf} ${isUpdated}',
    '  ${andIfNot} ${isForceRun}',
    '    HideWindow',
    '    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"',
    '  ${endIf}',
  ].join('\n')
  if (text.includes('${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"')) return text
  if (!/!macro\s+customInstall\b/u.test(text)) {
    throw new Error('Missing Windows NSIS customInstall macro in installer.nsh')
  }
  return text.replace(/(!macro\s+customInstall\b[\s\S]*?)(\r?\n!macroend\b)/u, `$1\n${relaunchBlock}$2`)
}

/**
 * Harden the assisted installer's finish-page "Run TP Cowork" relaunch while keeping the stock MUI finish page intact.
 * Prefers `$INSTDIR\${APP_EXECUTABLE_FILENAME}` over a possibly missing Start menu shortcut and falls back on error.
 */
export function windowsFinishPageRelaunch(text) {
  if (/!macro\s+customFinishPage\b/u.test(text)) return text
  const block = [
    '',
    '!macro customFinishPage',
    '  !ifndef HIDE_RUN_AFTER_FINISH',
    '    Function StartApp',
    '      ${if} ${isUpdated}',
    '        StrCpy $1 "--updated"',
    '      ${else}',
    '        StrCpy $1 ""',
    '      ${endif}',
    '      StrCpy $2 "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"',
    '      ${if} ${FileExists} "$2"',
    '        ${if} ${UAC_IsAdmin}',
    '          ${StdUtils.ExecShellAsUser} $0 "$2" "open" "$1"',
    '          ${if} $0 != "ok"',
    '          ${andIf} $0 != "fallback"',
    '          ${andIf} $launchLink != ""',
    '          ${andIf} $launchLink != "$2"',
    '            ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"',
    '          ${endIf}',
    '          ${if} $0 != "ok"',
    '          ${andIf} $0 != "fallback"',
    '            ${if} $1 != ""',
    '              Exec \'"$2" $1\'',
    '            ${else}',
    '              Exec \'"$2"\'',
    '            ${endIf}',
    '          ${endIf}',
    '        ${else}',
    '          ClearErrors',
    '          ${if} $1 != ""',
    '            Exec \'"$2" $1\'',
    '          ${else}',
    '            Exec \'"$2"\'',
    '          ${endIf}',
    '          ${if} ${Errors}',
    '          ${andIf} $launchLink != ""',
    '          ${andIf} $launchLink != "$2"',
    '            ClearErrors',
    '            ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"',
    '          ${endIf}',
    '        ${endIf}',
    '      ${else}',
    '        ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"',
    '      ${endIf}',
    '    FunctionEnd',
    '',
    '    !define MUI_FINISHPAGE_RUN',
    '    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"',
    '  !endif',
    '  !insertmacro MUI_PAGE_FINISH',
    '!macroend',
    '',
  ].join('\n')
  return `${text.replace(/\s*$/u, '')}\n${block}`
}

/** Product builds run this before the framework compiler and runtime inventories. */
export async function prepareDesktopBranding({ harness = harnessRoot, product = productRoot, configFile = 'desktop-product.json', imageProcessor } = {}) {
  const config = JSON.parse(await readFile(resolve(product, configFile), 'utf8'))
  const name = config.productName
  // What people read (menus, tray, dialogs, window titles); productName keeps naming the data folder and package.
  const display = config.displayName ?? name
  const icon = await readFile(resolve(product, config.icon))
  // macOS does not mask app icons, so its source carries the Dock's standard margin.
  const macSource = config.macIcon ? await readFile(resolve(product, config.macIcon)) : icon
  const desktop = join(harness, 'apps/desktop')
  const sharp = imageProcessor ?? createRequire(join(harnessRoot, 'apps/desktop/package.json'))('sharp')
  // The source is high resolution for the Dock and Linux; embedded and window icons use smaller renditions.
  const icon512 = await sharp(icon).resize(512, 512).png().toBuffer()
  const icon256 = await sharp(icon).resize(256, 256).png().toBuffer()
  const ico = await windowsIcon(icon, sharp)
  const textFiles = [
    'apps/desktop/src/locale.ts', 'apps/desktop/src/main.ts',
    'apps/desktop/scripts/development-app.ts', 'apps/desktop/scripts/electron-builder-config.mjs',
    'apps/desktop/scripts/installer.nsh',
    'scripts/client-build-environment.ts', 'apps/web/index.html', 'apps/web/vite.config.ts',
    'packages/client/locale/src/locales/en.ts', 'packages/client/locale/src/locales/zh.ts',
  ]
  for (const file of textFiles) {
    await transform(join(harness, file), text => {
      if (file === 'apps/desktop/scripts/installer.nsh') return windowsFinishPageRelaunch(windowsSilentUpdateRelaunch(windowsProtocolRegistration(text)))
      if (file === 'apps/desktop/src/main.ts') {
        const anchor = 'app.setAppLogsPath()'
        const isolateHome = "if (process.env.DSH_HOME === undefined) process.env.DSH_HOME = join(app.getPath('userData'), 'harness')"
        if (!text.includes(anchor)) throw new Error('Linux Basic: missing Desktop startup anchor')
        text = text.replaceAll(`${isolateHome}\n`, '')
        if (config.bundles.length === 0 || config.appId === 'com.tparuyi.tpcowork.dsh.linux') text = text.replace(anchor, `${isolateHome}\n${anchor}`)
      }
      if (file === 'apps/desktop/scripts/electron-builder-config.mjs') {
        assertDesktopProtocolConfig(text)
        text = windowsPackagingIcon(text)
      }
      text = text.replaceAll('TP Cowork Basic', 'DeepSeek Harness').replaceAll('TP Cowork Linux', 'DeepSeek Harness')
        .replaceAll('TP Cowork', 'DeepSeek Harness').replaceAll('TP CoWork', 'DeepSeek Harness')
      // The packaging default names the installed folder and data directory, so it keeps the product name.
      return productText(file.endsWith('development-app.ts') ? developmentBrand(text)
      : file.endsWith('/main.ts') ? windowsApplicationMenu(text) : text, file.endsWith('electron-builder-config.mjs') ? name : display)
      .replaceAll('com.deepseek.harness.dev.', `${config.appId}.dev.`)
      .replace(/label:(\s*)darwin \? app\.name/g, 'label:$1darwin ? currentDesktopLocale().messages.aboutProduct')
    })
  }
  const manifestPath = join(desktop, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.productName = name
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const webManifestPath = join(harness, 'apps/web/public/manifest.webmanifest')
  const webManifest = JSON.parse(await readFile(webManifestPath, 'utf8'))
  webManifest.name = webManifest.short_name = display
  await writeFile(webManifestPath, JSON.stringify(webManifest, null, 2) + '\n')
  const images = [
    ['apps/desktop/resources/icon.png', icon512],
    ['apps/desktop/resources/icon-windows.png', icon512],
    ['apps/desktop/resources/icon-windows.ico', ico],
    ['apps/desktop/resources/icon-macos.png', await sharp(macSource).resize(1024, 1024).png().toBuffer()],
    ['apps/desktop/resources/icon.icns', await macIcon(macSource, sharp)],
    ['apps/desktop/resources/tray-windows.ico', ico],
    ['apps/desktop/renderer/assets/welcome-brand.svg', productSvg(icon256, display, true)],
    ['apps/web/public/favicon.svg', productSvg(icon256, display)],
    ['apps/web/public/favicon-dark.svg', productSvg(icon256, display)],
    // The startup cover shows the logo at 96 CSS pixels; twice that stays sharp on high-density displays.
    ['apps/web/public/startup-logo.png', await sharp(icon).resize(192, 192).png().toBuffer()],
  ]
  // Linux menus and desktops look icons up by standard hicolor size; the packager installs one file per size.
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
    images.push([`apps/desktop/resources/linux-icons/${size}x${size}.png`, await sharp(icon).resize(size, size).png().toBuffer()])
  }
  // electron-builder pairs name@2x.png with name.png into one Retina disk-image background.
  for (const scale of [1, 2]) {
    images.push([`apps/desktop/resources/dmg-background${scale === 2 ? '@2x' : ''}.png`,
      await sharp(Buffer.from(dmgSvg(icon512, display)), { density: 72 * scale }).png().toBuffer()])
  }
  for (const [file, content] of images) {
    await mkdir(dirname(join(harness, file)), { recursive: true })
    await writeFile(join(harness, file), content)
  }
  return { productName: name, appId: config.appId, icons: images.length }
}

/** Build a local preview from existing artifacts without modifying the sibling checkout. */
export async function stageBrandedDesktop(destination = join(productRoot, '.desktop-build/branded-desktop')) {
  const desktop = join(harnessRoot, 'apps/desktop')
  for (const directory of ['lib', 'renderer', 'resources']) {
    await cp(join(desktop, directory), join(destination, directory), { recursive: true, filter: path => !path.endsWith('.map') && !path.startsWith(join(desktop, 'lib/types')) })
  }
  const config = JSON.parse(await readFile(join(productRoot, 'desktop-product.json'), 'utf8'))
  const manifest = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'))
  manifest.productName = config.productName
  await writeFile(join(destination, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  for (const entry of await readdir(join(destination, 'lib'), { withFileTypes: true })) {
    if (entry.isFile() && /\.(?:c?js)$/u.test(entry.name)) {
      await transform(join(destination, 'lib', entry.name), text => productText(windowsApplicationMenu(text), config.productName)
        .replace(/label:(\s*)darwin \? app\.name/g, 'label:$1darwin ? currentDesktopLocale().messages.aboutProduct'))
    }
  }
  const icon = await readFile(resolve(productRoot, config.icon))
  const macSource = config.macIcon ? await readFile(resolve(productRoot, config.macIcon)) : icon
  const sharp = createRequire(join(desktop, 'package.json'))('sharp')
  await writeFile(join(destination, 'renderer/assets/welcome-brand.svg'), productSvg(await sharp(icon).resize(256, 256).png().toBuffer(), config.productName, true))
  const icon512 = await sharp(icon).resize(512, 512).png().toBuffer()
  for (const file of ['icon.png', 'icon-windows.png']) await writeFile(join(destination, 'resources', file), icon512)
  await writeFile(join(destination, 'resources/icon-macos.png'), await sharp(macSource).resize(1024, 1024).png().toBuffer())
  await writeFile(join(destination, 'resources/tray-windows.ico'), await windowsIcon(icon, sharp))
  await cp(join(destination, 'resources/tray-windows.ico'), join(destination, 'resources/icon-windows.ico'))
  await writeFile(join(destination, 'resources/icon.icns'), await macIcon(macSource, sharp))
  return destination
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes('--stage')) console.log(await stageBrandedDesktop())
  else console.log(JSON.stringify(await prepareDesktopBranding()))
}
