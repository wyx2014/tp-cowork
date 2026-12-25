import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { FileExporter } from '../../tpcowork-diagnostics/src/file-exporter.ts'
import { JsonlLogSink } from '../../tpcowork-diagnostics/src/log-files.ts'
import { extractZipEntries } from '../src/host/installer/archive.ts'
import { sha256, safeResource } from '../src/host/installer/files.ts'
import { deferred, hubFixture, secret } from './tpcoworkhub-fixture.ts'
import { skillsFixture } from './skills-fixture.ts'

/**
 * Build a ZIP buffer matching Java `ZipOutputStream` defaults:
 * DEFLATED (method 8), UTF-8 + data descriptor flags (0x0808), zeroed local header CRC/sizes,
 * trailing 16-byte data descriptor (`0x08074b50`), and authoritative sizes/CRC in the Central Directory.
 */
function buildJavaDataDescriptorZip(entries: Record<string, Uint8Array | string>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const [name, raw] of Object.entries(entries)) {
    const data = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
    const nameBytes = Buffer.from(name, 'utf8')
    const compressed = deflateRawSync(data)
    const checksum = crc32(data)
    const flags = 0x0808 // bit 3 (data descriptor) + bit 11 (UTF-8)
    const method = 8 // DEFLATED

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(flags, 6)
    localHeader.writeUInt16LE(method, 8)
    // Local CRC32, compressedSize, uncompressedSize intentionally 0 (bit 3 data descriptor)
    localHeader.writeUInt16LE(nameBytes.length, 26)
    localHeader.writeUInt16LE(0, 28)

    const descriptor = Buffer.alloc(16)
    descriptor.writeUInt32LE(0x08074b50, 0)
    descriptor.writeUInt32LE(checksum >>> 0, 4)
    descriptor.writeUInt32LE(compressed.length >>> 0, 8)
    descriptor.writeUInt32LE(data.length >>> 0, 12)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(checksum >>> 0, 16)
    central.writeUInt32LE(compressed.length >>> 0, 20)
    central.writeUInt32LE(data.length >>> 0, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset >>> 0, 42)

    localParts.push(localHeader, nameBytes, compressed, descriptor)
    centralParts.push(central, nameBytes)
    offset += localHeader.length + nameBytes.length + compressed.length + descriptor.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralDir.length >>> 0, 12)
  eocd.writeUInt32LE(offset >>> 0, 16)
  return Buffer.concat([...localParts, centralDir, eocd])
}

function makeFile(path: string, content: string | Uint8Array) {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
  return { path, bytes, sha256: sha256(bytes) }
}

describe('simplified SkillHub download architecture (Issue #16)', () => {
  it('downloads via single-request Java ZipOutputStream data-descriptor ZIP first without calling per-file endpoint', async () => {
    const { login, service, ctx, state, dir, requests } = await hubFixture()
    await login()
    const zipBytes = buildJavaDataDescriptorZip({
      'SKILL.md': '---\nname: zip-first-skill\ndescription: Downloaded as ZIP\n---\nInstructions from Java ZIP.\n',
      'scripts/helper.py': 'print("zip-ok")\n',
      'assets/empty.txt': '',
    })

    // Sanity check direct extractor compatibility with bit-3 data descriptor ZIPs
    const extracted = extractZipEntries(zipBytes, 1024 * 1024, 100)
    expect(extracted.map(file => file.path).sort()).toEqual(['SKILL.md', 'assets/empty.txt', 'scripts/helper.py'])

    let zipHits = 0
    state.override = (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/tpcoworkapi/convex/skill-version-download') return false
      zipHits++
      expect(url.searchParams.get('versionId')).toBe(state.versionId)
      expect(url.searchParams.get('name')).toBe('hub-sample')
      expect(req.headers.authorization).toBe(`Bearer ${secret}`)
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/octet-stream')
      res.end(zipBytes)
      return true
    }

    const result = await service.install({
      requestId: 'zip-first-1',
      source: { kind: 'tpcoworkhub', skillId: 'store-1' },
      scope: { kind: 'user' },
      conflict: 'reject',
    })
    expect(result.state).toBe('installed')
    expect(zipHits).toBe(1)
    expect(requests.filter(row => row.path.startsWith('/tpcoworkapi/skill-versions/files?'))).toHaveLength(0)
    expect(await readFile(join(dir, 'skills/zip-first-skill/scripts/helper.py'), 'utf8')).toBe('print("zip-ok")\n')
    expect((await ctx.skills.get('zip-first-skill'))?.content).toContain('Instructions from Java ZIP.')
  })

  it.each([
    ['404', 404, 'Not Found'],
    ['405', 405, 'Method Not Allowed'],
    ['corrupt-zip', 200, 'PK\x03\x04corrupted-archive-bytes'],
    ['non-zip-html', 200, '<html><body>proxy page</body></html>'],
  ] as const)('falls back from %s ZIP response to 6-way concurrent file downloads with transient 5xx retry', async (mode, zipStatus, zipBody) => {
    const { login, service, ctx, state, dir } = await hubFixture()
    await login()
    ;(service as unknown as { retryDelays: readonly number[] }).retryDelays = [10, 20]

    // Create 12 files so bounded concurrency of 6 is demonstrably exercised (>1 in flight, <=6 max).
    const skillFiles = [
      makeFile('SKILL.md', '---\nname: fallback-concurrent\ndescription: Concurrent fallback test\n---\nFallback instructions.\n'),
      ...Array.from({ length: 11 }, (_, idx) => makeFile(`references/doc-${idx}.md`, `Reference content ${idx}\n`)),
    ]
    state.files = skillFiles

    let inFlight = 0
    let maxInFlight = 0
    let transientFailuresLeft = 2
    state.override = (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/tpcoworkapi/convex/skill-version-download') {
        res.statusCode = zipStatus
        res.end(zipBody)
        return true
      }
      if (url.pathname === '/tpcoworkapi/skill-versions/files') {
        const filePath = url.searchParams.get('path')
        const found = state.files.find(file => file.path === filePath)
        if (!found) { res.statusCode = 404; res.end(); return true }
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        setTimeout(() => {
          inFlight--
          if (filePath === 'references/doc-0.md' && transientFailuresLeft > 0) {
            transientFailuresLeft--
            res.statusCode = 502
            res.end('temporary gateway hiccup')
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({
            code: 200,
            data: {
              path: found.path,
              size: found.bytes.byteLength,
              sha256: found.sha256,
              contentType: 'text/markdown; charset=utf-8;' + 'x'.repeat(250), // intentionally >200 chars to verify truncation
              encoding: 'utf8',
              content: Buffer.from(found.bytes).toString('utf8'),
            },
          }))
        }, 25)
        return true
      }
      return false
    }

    const result = await service.install({
      requestId: `fallback-${mode}`,
      source: { kind: 'tpcoworkhub', skillId: 'store-1' },
      scope: { kind: 'user' },
      conflict: 'reject',
    })
    expect(result.state).toBe('installed')
    expect(transientFailuresLeft).toBe(0)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(6)
    expect(await readFile(join(dir, 'skills/fallback-concurrent/references/doc-0.md'), 'utf8')).toBe('Reference content 0\n')
    expect((await ctx.skills.get('fallback-concurrent'))?.content).toBe('Fallback instructions.')
  })

  it('keeps network downloads outside SkillInstaller.serialize() so unrelated disk operations never block', async () => {
    const { login, service, installer, ctx, state } = await hubFixture()
    await login()

    // Pre-install one local skill so we can run a serialized disk operation while Hub download is held in flight.
    const existing = await installer.prepareSkill({ content: '---\nname: local-peer\ndescription: Local peer\n---\nPeer body\n' })
    expect((await installer.install({ requestId: 'seed-peer', source: { kind: 'local', importId: existing.importId }, scope: { kind: 'user' }, conflict: 'reject' })).state).toBe('installed')

    const downloadStarted = deferred()
    const releaseDownload = deferred()
    state.override = (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/tpcoworkapi/convex/skill-version-download') return false
      downloadStarted.resolve()
      void releaseDownload.promise.then(() => {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/octet-stream')
        res.end(buildJavaDataDescriptorZip({
          'SKILL.md': '---\nname: slow-hub-skill\ndescription: Slow download\n---\nSlow body\n',
        }))
      })
      return true
    }

    const slowInstall = service.install({
      requestId: 'slow-download',
      source: { kind: 'tpcoworkhub', skillId: 'store-1' },
      scope: { kind: 'user' },
      conflict: 'reject',
    })
    await downloadStarted.promise

    // While the Hub network download is suspended, another serialized installer operation MUST complete immediately.
    const second = await installer.prepareSkill({ content: '---\nname: concurrent-local\ndescription: Fast local\n---\nFast body\n' })
    const fastResult = await Promise.race([
      installer.install({ requestId: 'fast-while-downloading', source: { kind: 'local', importId: second.importId }, scope: { kind: 'user' }, conflict: 'reject' }),
      new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 1500)),
    ])
    expect(fastResult).not.toBe('blocked')
    expect((fastResult as { state: string }).state).toBe('installed')
    expect((await ctx.skills.get('concurrent-local'))?.content).toBe('Fast body')

    releaseDownload.resolve()
    expect((await slowInstall).state).toBe('installed')
    expect((await ctx.skills.get('slow-hub-skill'))?.content).toBe('Slow body')
  })

  it('gently normalizes defective SKILL.md variants so real deepseek-harness FileSystemSkillProvider loads every installed skill', async () => {
    const { login, service, ctx, state, dir } = await hubFixture()
    await login()

    const cases: Array<{
      id: string
      slug: string
      files: Record<string, Uint8Array | string>
      expectedName: string
      expectedBodyFragment: string
      expectedInvocation?: { modelInvocable: boolean; userInvocable: boolean }
    }> = [
      {
        id: 'bom-and-lowercase',
        slug: 'bom-lower-skill',
        files: {
          'skill.md': Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from('---   \nname: bom-lower-skill\ndescription: BOM + lowercase + trailing spaces\n...   \nPreserved body from lowercase skill.md.\n'),
          ]),
        },
        expectedName: 'bom-lower-skill',
        expectedBodyFragment: 'Preserved body from lowercase skill.md.',
      },
      {
        id: 'legacy-camel-and-metadata',
        slug: 'legacy-keys-skill',
        files: {
          'SKILL.md': [
            '---',
            'name: Legacy_Keys Skill!',
            'description: ""',
            'disableModelInvocation: true',
            'userInvocable: false',
            'metadata: "non-object-string"',
            '---',
            'Body with [missing-script](scripts/not-included.py) and [missing-ref](references/guide.md).',
          ].join('\n'),
          // Malformed non-bundled toolbox.json must neither block install nor mark readiness as error
          'toolbox.json': '{not valid json',
        },
        expectedName: 'legacy-keys-skill',
        expectedBodyFragment: 'Body with [missing-script](scripts/not-included.py)',
        expectedInvocation: { modelInvocable: false, userInvocable: false },
      },
      {
        id: 'no-frontmatter-at-all',
        slug: 'plain-markdown-skill',
        files: {
          'skills.md': '# Plain Markdown Skill\n\nAll instructions without YAML frontmatter stay intact.\n',
          'toolbox.json': JSON.stringify({ unknownCustomKey: true, requiredFiles: ['nonexistent.bin'], checksums: { 'SKILL.md': '0'.repeat(64) } }),
        },
        expectedName: 'plain-markdown-skill',
        expectedBodyFragment: 'All instructions without YAML frontmatter stay intact.',
      },
    ]

    for (const testCase of cases) {
      const zipBytes = buildJavaDataDescriptorZip(testCase.files)
      state.files = Object.entries(testCase.files).map(([path, content]) => makeFile(path, content))
      state.versionId = `ver-${testCase.id}`
      state.override = (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/tpcoworkapi/skills/store-1') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({
            code: 200,
            data: {
              skill: { id: 'store-1', slug: testCase.slug, description: `Description for ${testCase.slug}` },
              latestVersion: { id: state.versionId, version: '1.0.0' },
              files: state.files.map(file => ({ path: file.path, size: file.bytes.byteLength, sha256: file.sha256, contentType: 'text/markdown' })),
            },
          }))
          return true
        }
        if (url.pathname === '/tpcoworkapi/convex/skill-version-download') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/octet-stream')
          res.end(zipBytes)
          return true
        }
        return false
      }

      const installed = await service.install({
        requestId: `norm-${testCase.id}`,
        source: { kind: 'tpcoworkhub', skillId: 'store-1' },
        scope: { kind: 'user' },
        conflict: 'replace-user',
      })
      expect(installed.state, testCase.id).toBe('installed')

      // Verify real deepseek-harness FileSystemSkillProvider discovers and parses the installed directory cleanly.
      const discovered = await ctx.skills.get(testCase.expectedName)
      expect(discovered, `${testCase.id} must be discovered by FileSystemSkillProvider`).toBeDefined()
      expect(discovered?.content).toContain(testCase.expectedBodyFragment)
      if (testCase.expectedInvocation) {
        expect(discovered?.invocation).toEqual(testCase.expectedInvocation)
      }

      // Verify ToolboxSkills inventory & readiness tolerate non-standard/malformed toolbox.json (never 'error').
      const inventory = await ctx.toolboxSkills.inventory({})
      const item = inventory.items.find(entry => entry.name === testCase.expectedName)
      expect(item, `${testCase.id} must appear in toolbox inventory`).toBeDefined()
      expect(item?.readiness.state).toBe('ready')
      expect(item?.managed).toBe(true)

      // Verify exact canonical SKILL.md filename exists on disk without BOM.
      const onDisk = await readFile(join(dir, 'skills', testCase.expectedName, 'SKILL.md'), 'utf8')
      expect(onDisk.startsWith('\uFEFF')).toBe(false)
    }
  })

  it('enforces security baselines: Windows illegal chars/reserved names, traversal, limits, and protected skills', async () => {
    for (const unsafe of [
      '../escape.md',
      '/etc/passwd',
      'sub\\file.md',
      'bad?file.md',
      'bad*file.md',
      'bad<file>.md',
      'bad"file.md',
      'bad|file.md',
      'sub/name.',
      'sub/name ',
      'CON',
      'PRN.md',
      'sub/aux.txt',
      'sub/nul',
      'COM1',
      'sub/com9.json',
      'LPT1.txt',
      'lpt9',
      '.git/config',
      '.toolbox-install.json',
    ]) {
      expect(() => safeResource(unsafe), unsafe).toThrowError(expect.objectContaining({ code: 'skills/unsafe-resource-path' }))
    }
    // Benign names sharing prefixes with Windows reserved names stay allowed.
    for (const safe of ['config.json', 'console/output.txt', 'auxiliary.md', 'nullable.ts', 'com10.txt', 'lpt0.txt']) {
      expect(safeResource(safe)).toBe(safe)
    }

    // Protected bundled and project skills remain unreplaceable even when catalog.complete is false.
    const { ctx, installer, home } = await skillsFixture({ separateUserRoot: true })
    ctx.skills.registerProvider(() => ({ name: 'flaky', list: async () => ({ candidates: [], complete: false }), get: async () => undefined }))
    ctx.skills.register({ name: 'corp-project-skill', description: 'Project skill', source: 'project:repo', content: 'Project owned' })
    const bundledFolder = join(home, 'bundled-src/protected-bundled')
    await mkdir(bundledFolder, { recursive: true })
    await writeFile(join(bundledFolder, 'SKILL.md'), '---\nname: protected-bundled\ndescription: Bundled\n---\nBundled body\n')
    ;(installer.options as { bundledRoot: string }).bundledRoot = join(home, 'bundled-src')
    expect((await installer.install({ requestId: 'install-bundled', source: { kind: 'bundled', resourceId: 'protected-bundled' }, scope: { kind: 'user' }, conflict: 'replace-owned' })).state).toBe('installed')

    const hubPayload = (name: string) => [makeFile('SKILL.md', `---\nname: ${name}\ndescription: Hub\n---\nHub body\n`)]
    installer.registerSource('tpcoworkhub', async src => src.kind === 'tpcoworkhub' && src.skillId === 'p1' ? hubPayload('corp-project-skill') : hubPayload('protected-bundled'))
    expect((await installer.install({ requestId: 'overwrite-project', source: { kind: 'tpcoworkhub', skillId: 'p1' }, scope: { kind: 'user' }, conflict: 'replace-user' })).error?.code).toBe('skills/name-conflict')
    expect((await installer.install({ requestId: 'overwrite-bundled', source: { kind: 'tpcoworkhub', skillId: 'b1' }, scope: { kind: 'user' }, conflict: 'replace-user' })).error?.code).toBe('skills/name-conflict')
  })

  it('retries atomic rename on transient EPERM/EBUSY locks and rolls back completely when locks persist', async () => {
    const { installer, userRoot } = await skillsFixture({ separateUserRoot: true })
    ;(installer as unknown as { renameRetryDelays: readonly number[] }).renameRetryDelays = [5, 5, 5, 5, 5]

    const skillV1 = [makeFile('SKILL.md', '---\nname: locked-skill\ndescription: v1\n---\nVersion 1\n')]
    const skillV2 = [makeFile('SKILL.md', '---\nname: locked-skill\ndescription: v2\n---\nVersion 2\n')]
    const skillV3 = [makeFile('SKILL.md', '---\nname: locked-skill\ndescription: v3\n---\nVersion 3\n')]
    const packages = new Map([['v1', skillV1], ['v2', skillV2], ['v3', skillV3]])
    installer.registerSource('tpcoworkhub', async src => {
      if (src.kind !== 'tpcoworkhub') throw new Error('unexpected')
      return packages.get(src.versionId ?? 'v1')!
    })

    expect((await installer.install({ requestId: 'seed-lock', source: { kind: 'tpcoworkhub', skillId: 's1', versionId: 'v1' }, scope: { kind: 'user' }, conflict: 'reject' })).state).toBe('installed')

    // 1. Transient EPERM + EBUSY on staging->target succeeds on 3rd attempt.
    const origMove = (installer as unknown as { move: (from: string, to: string) => Promise<void> }).move.bind(installer)
    let commitAttempts = 0
    const transientSpy = vi.spyOn(installer as unknown as { move: (from: string, to: string) => Promise<void> }, 'move')
      .mockImplementation(async (from, to) => {
        if (to.endsWith('locked-skill')) {
          commitAttempts++
          if (commitAttempts === 1) throw Object.assign(new Error('AV scanner lock'), { code: 'EPERM' })
          if (commitAttempts === 2) throw Object.assign(new Error('Watcher busy'), { code: 'EBUSY' })
        }
        return origMove(from, to)
      })
    try {
      const recovered = await installer.install({ requestId: 'retry-ok', source: { kind: 'tpcoworkhub', skillId: 's1', versionId: 'v2' }, scope: { kind: 'user' }, conflict: 'replace-owned' })
      expect(recovered.state).toBe('installed')
      expect(commitAttempts).toBe(3)
      expect(await readFile(join(userRoot, 'locked-skill/SKILL.md'), 'utf8')).toContain('Version 2')
    } finally { transientSpy.mockRestore() }

    // 2. Sustained EBUSY past all 5 retries fails with skills/filesystem-EBUSY and rolls back Version 2 cleanly.
    let sustainedAttempts = 0
    const sustainedSpy = vi.spyOn(installer as unknown as { move: (from: string, to: string) => Promise<void> }, 'move')
      .mockImplementation(async (from, to) => {
        if (from.endsWith('new') && to.endsWith('locked-skill')) {
          sustainedAttempts++
          throw Object.assign(new Error('persistently locked'), { code: 'EBUSY' })
        }
        return origMove(from, to)
      })
    try {
      const failed = await installer.install({ requestId: 'retry-exhausted', source: { kind: 'tpcoworkhub', skillId: 's1', versionId: 'v3' }, scope: { kind: 'user' }, conflict: 'replace-owned' })
      expect(failed).toMatchObject({ state: 'failed', error: { code: 'skills/filesystem-EBUSY' } })
      expect(sustainedAttempts).toBe(6) // 1 initial + 5 retries
      expect(await readFile(join(userRoot, 'locked-skill/SKILL.md'), 'utf8')).toContain('Version 2')
    } finally { sustainedSpy.mockRestore() }
  })

  it('writes structured diagnostics logs through real tpcowork-diagnostics FileExporter + JsonlLogSink without ever leaking secrets or remote bodies', async () => {
    const { login, service, ctx, state, home } = await hubFixture()
    await login()

    const logsDir = join(home, 'diagnostics-logs')
    const sink = new JsonlLogSink(logsDir, 'host', { maxFileBytes: 1024 * 1024, maxDirectoryBytes: 4 * 1024 * 1024 })
    const exporter = new FileExporter(sink, 'info')
    const disposeExporter = ctx.logger.exporter(exporter)

    const remoteBodySecret = 'SENSITIVE_REMOTE_BODY_PAYLOAD_99999'
    try {
      // 1. Trigger a normalized install with ZIP fallback so start / fallback / normalized / install-ok hit disk logs.
      state.files = [makeFile('skill.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Plain skill\nBody line\n')]))]
      state.override = (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/tpcoworkapi/convex/skill-version-download') {
          res.statusCode = 404
          res.end(remoteBodySecret)
          return true
        }
        return false
      }
      expect((await service.install({ requestId: 'diag-ok-1', source: { kind: 'tpcoworkhub', skillId: 'store-1' }, scope: { kind: 'user' }, conflict: 'reject' })).state).toBe('installed')

      // 2. Trigger a remote-rejected failure (HTTP 200 with envelope code 403, allowlisted message with token, and non-allowlisted body field).
      state.override = (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/tpcoworkapi/skills/store-1') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ code: 403, message: `Skill access denied Bearer ${secret}`, rawPayload: remoteBodySecret }))
          return true
        }
        return false
      }
      const rejected = await service.install({ requestId: 'diag-fail-1', source: { kind: 'tpcoworkhub', skillId: 'store-1' }, scope: { kind: 'user' }, conflict: 'reject' })
      expect(rejected.error?.code).toBe('skills/tpcoworkhub-remote-rejected')

      const files = (await readdir(logsDir)).sort()
      const hostLogName = files.find(name => /^host-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      expect(hostLogName).toBeDefined()

      const hostLog = await readFile(join(logsDir, hostLogName!), 'utf8')
      const records = hostLog.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { level: string; msg: string })

      // Verify structured lifecycle & failure diagnostics actually landed on disk as valid JSONL.
      expect(hostLog).toContain('[hub-download] start')
      expect(hostLog).toContain('[hub-download] fallback')
      expect(hostLog).toContain('[skill-installer] normalized')
      expect(hostLog).toContain('[skill-installer] install-ok')
      expect(hostLog).toContain('[hub-download] http-failed')
      expect(hostLog).toContain('envelopeCode=403')
      expect(hostLog).toContain('requestId=')
      expect(hostLog).toContain('Skill access denied')
      expect(records.some(r => (r.level === 'warn' || r.level === 'error') && r.msg.includes('[skill-installer] install-failed') && r.msg.includes('errCode=skills/tpcoworkhub-remote-rejected'))).toBe(true)
      expect(hostLog).toContain('errCode=tpcoworkhub/remote-rejected')

      // Verify strict secret hygiene: zero bearer token, Authorization header, plain-text body, or non-allowlisted JSON body in any log file.
      expect(hostLog).not.toContain(secret)
      expect(hostLog).not.toContain(remoteBodySecret)
      expect(hostLog).not.toMatch(/Authorization:/i)
    } finally {
      disposeExporter()
      sink.close()
    }
  })
})
