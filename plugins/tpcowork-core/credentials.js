import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import LocalCredentialProvider, {
  parseCredentialsDocument,
  renderFlatLayoutMigration,
  resolveSpec,
} from '@deepseek-ai/dsh-credentials-local';

const WINDOWS_UNLINK_BUSY_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const GROUP_OTHER_BITS = 0o077;
const defaultOps = { lstat, readFile, unlink, writeFile, withFileLock, writeFileAtomic, platform: process.platform };

export const name = 'tpcowork-credentials';
export const Config = LocalCredentialProvider.Config;

/** Return a secret-free summary of a credentials parse failure without quoting document content. */
function summarizeParseError(error) {
  const errorName = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : '';
  if (message.includes('must be a mapping')) return `${errorName}: must be a mapping`;
  const yamlMatch = /invalid document at .*?: ([A-Z0-9_]+(?: at line \d+, column \d+)?)/u.exec(message);
  if (yamlMatch) return `${errorName}: ${yamlMatch[1]}`;
  if (message.includes('declares version')) return `${errorName}: unsupported version`;
  if (message.includes('pre-release flat layout')) return `${errorName}: unsupported flat layout`;
  return errorName;
}

/** Inherit profile overrides targeting `id: credentials`; yield if the user explicitly re-enabled it. */
function resolveEffectiveConfig(ctx, config) {
  const entry = ctx.fiber?.entry;
  const loader = ctx.get('loader');
  if (!entry || !loader?.entries) return config;
  const upstream = [...loader.entries()].find(item => item.options.id === 'credentials');
  if (!upstream) return config;
  if (!upstream.disabled) return null;
  const upstreamConfig = upstream.options.config;
  const ownConfig = entry.options.config;
  if (upstreamConfig && typeof upstreamConfig === 'object' && !Array.isArray(upstreamConfig)) {
    const merged = ownConfig && typeof ownConfig === 'object' && !Array.isArray(ownConfig)
      ? { ...upstreamConfig, ...ownConfig }
      : { ...upstreamConfig };
    return ctx.waterfall(ctx.fiber, 'internal/config', merged, () => merged);
  }
  return config;
}

/** Return `{ raw, error }` only when `filename` is a readable, regular, owner-only file that fails parsing. */
async function inspectCorrupt(filename, ops) {
  let stats;
  try { stats = await ops.lstat(filename); } catch { return null; }
  if (!stats.isFile()) return null;
  if (ops.platform !== 'win32' && (stats.mode & GROUP_OTHER_BITS) !== 0) return null;
  let raw;
  try { raw = await ops.readFile(filename); } catch { return null; }
  const text = raw.toString('utf8');
  if (renderFlatLayoutMigration(text) !== undefined) return null;
  try { parseCredentialsDocument(text, filename); return null; } catch (error) { return { raw, error }; }
}

/**
 * Quarantine an unparseable regular `.credentials.yaml` under the provider's writer lock before
 * `LocalCredentialProvider` activates, so a corrupted file (e.g. Windows NTFS zero-fill without fsync)
 * cannot permanently block startup. Leaves absent, symlinked, unreadable/over-permissive, valid v1,
 * and migratable flat-layout files untouched, and refuses to discard non-zero bytes without a backup.
 */
export async function quarantineCorruptCredentials(ctx, config = {}, overrides = {}) {
  const ops = { ...defaultOps, ...overrides };
  const { filename } = resolveSpec(config);
  if (await inspectCorrupt(filename, ops) === null) return false;

  try {
    return await ops.withFileLock(filename, async () => {
      const current = await inspectCorrupt(filename, ops);
      if (current === null) return false;
      const { raw, error: parseError } = current;

      const backup = `${filename}.corrupt.bak`;
      let backupSaved = false;
      try {
        const existing = await ops.lstat(backup).catch(error => (error?.code === 'ENOENT' ? undefined : Promise.reject(error)));
        if (existing === undefined || existing.isFile()) {
          await ops.writeFileAtomic(backup, raw, { mode: 0o600 });
          backupSaved = true;
        }
      } catch { /* Handled below based on whether raw bytes could contain recoverable secrets. */ }

      if (!backupSaved && raw.some(byte => byte !== 0)) return false;

      try {
        await ops.unlink(filename);
      } catch (error) {
        if (error?.code === 'ENOENT') { /* Removed concurrently. */ }
        else if (ops.platform === 'win32' && WINDOWS_UNLINK_BUSY_CODES.has(error?.code)) {
          await ops.writeFile(filename, '', { mode: 0o600 });
        } else {
          throw error;
        }
      }

      ctx.logger?.warn(
        'tpcowork-credentials: quarantined corrupt credentials file (%d bytes, %s); backup=%s',
        raw.byteLength,
        summarizeParseError(parseError),
        backupSaved ? backup : 'none',
      );
      return true;
    });
  } catch {
    return false;
  }
}

export async function apply(ctx, config = {}) {
  const effectiveConfig = resolveEffectiveConfig(ctx, config);
  if (effectiveConfig === null) return;
  await quarantineCorruptCredentials(ctx, effectiveConfig);
  await ctx.plugin(LocalCredentialProvider, effectiveConfig);
}
