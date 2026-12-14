/**
 * Minimal Electron main-process safeStorage handler hosted inside the existing desktop bridge
 * (`apps/desktop/lib/tpcowork-browser/desktop.js`). Zero `@deepseek-ai/cordis` imports.
 *
 * Reuses the existing `tpcowork-browser` Host↔Main IPC envelope (`op: 'secret:*'`) so no changes
 * to `deepseek-harness` are required and lazy browser initialization is never triggered.
 */

export const SECRET_BRIDGE_CHANNEL = 'tpcowork-browser'
export const SECRET_BRIDGE_VERSION = 1

export const SECRET_OP_STATUS = 'secret:status'
export const SECRET_OP_ENCRYPT = 'secret:encrypt'
export const SECRET_OP_DECRYPT = 'secret:decrypt'

const SECRET_OPS = new Set<string>([SECRET_OP_STATUS, SECRET_OP_ENCRYPT, SECRET_OP_DECRYPT])
const MAX_PLAINTEXT_CHARS = 8192
const MAX_CIPHERTEXT_BASE64_CHARS = 32768

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  getSelectedStorageBackend?(): string
}

export interface SecretBridgeRequestEnvelope {
  readonly type: typeof SECRET_BRIDGE_CHANNEL
  readonly version: typeof SECRET_BRIDGE_VERSION
  readonly kind: 'request'
  readonly id: string
  readonly op: typeof SECRET_OP_STATUS | typeof SECRET_OP_ENCRYPT | typeof SECRET_OP_DECRYPT
  readonly payload?: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isSecretBridgeRequest(value: unknown): value is SecretBridgeRequestEnvelope {
  if (!isRecord(value)) return false
  if (value.type !== SECRET_BRIDGE_CHANNEL || value.version !== SECRET_BRIDGE_VERSION) return false
  if (value.kind !== 'request') return false
  if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 128) return false
  return typeof value.op === 'string' && SECRET_OPS.has(value.op)
}

/**
 * Check whether OS-backed safeStorage is genuinely usable.
 * On Linux, Electron falls back to `basic_text` (hardcoded "peanuts" key) when no keyring
 * daemon is active; we deliberately report `available: false` in that case so Host falls back
 * to a per-machine random 256-bit key + AES-256-GCM instead of a hardcoded constant key.
 */
export function inspectSafeStorage(
  safeStorage: ElectronSafeStorageLike | undefined,
  platform: NodeJS.Platform = process.platform,
): { available: boolean; backend: string } {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') {
    return { available: false, backend: 'unavailable' }
  }
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      return { available: false, backend: 'unavailable' }
    }
    const backend = typeof safeStorage.getSelectedStorageBackend === 'function'
      ? String(safeStorage.getSelectedStorageBackend() || '')
      : (platform === 'darwin' ? 'keychain' : platform === 'win32' ? 'dpapi' : 'unknown')
    if (backend === 'basic_text' || (platform === 'linux' && (backend === 'unknown' || backend === ''))) {
      return { available: false, backend: backend || 'basic_text' }
    }
    return { available: true, backend: backend || 'os' }
  } catch {
    return { available: false, backend: 'unavailable' }
  }
}

/** Create the main-process handler mounted alongside browser/diagnostics/pet in desktop.js. */
export function createDesktopSecretVault(
  safeStorage: ElectronSafeStorageLike | undefined,
  platform: NodeJS.Platform = process.platform,
) {
  return {
    handles(message: unknown): boolean {
      return isSecretBridgeRequest(message)
    },
    async handleHost(message: unknown, reply: (response: object) => void): Promise<void> {
      if (!isSecretBridgeRequest(message)) return
      const respondOk = (value: unknown) => {
        reply({
          type: SECRET_BRIDGE_CHANNEL,
          version: SECRET_BRIDGE_VERSION,
          kind: 'result',
          id: message.id,
          value,
        })
      }
      const respondErr = (code: string, errMessage: string) => {
        reply({
          type: SECRET_BRIDGE_CHANNEL,
          version: SECRET_BRIDGE_VERSION,
          kind: 'result',
          id: message.id,
          error: { code, message: errMessage },
        })
      }

      const status = inspectSafeStorage(safeStorage, platform)
      if (message.op === SECRET_OP_STATUS) {
        respondOk(status)
        return
      }
      if (!status.available || !safeStorage) {
        respondErr('safe_storage_unavailable', 'OS-backed safeStorage encryption is unavailable')
        return
      }

      const payload = isRecord(message.payload) ? message.payload : {}
      if (message.op === SECRET_OP_ENCRYPT) {
        if (typeof payload.plaintext !== 'string' || payload.plaintext.length === 0 || payload.plaintext.length > MAX_PLAINTEXT_CHARS) {
          respondErr('invalid_payload', 'Invalid secret plaintext payload')
          return
        }
        try {
          const encrypted = safeStorage.encryptString(payload.plaintext)
          respondOk({ ciphertext: Buffer.from(encrypted).toString('base64'), backend: status.backend })
        } catch {
          // Never echo plaintext or raw OS error internals across IPC.
          respondErr('encrypt_failed', 'safeStorage failed to encrypt secret')
        }
        return
      }

      if (message.op === SECRET_OP_DECRYPT) {
        if (typeof payload.ciphertext !== 'string' || payload.ciphertext.length === 0 || payload.ciphertext.length > MAX_CIPHERTEXT_BASE64_CHARS) {
          respondErr('invalid_payload', 'Invalid secret ciphertext payload')
          return
        }
        try {
          const raw = Buffer.from(payload.ciphertext, 'base64')
          if (raw.length === 0) {
            respondErr('invalid_payload', 'Empty secret ciphertext')
            return
          }
          const plaintext = safeStorage.decryptString(raw)
          respondOk({ plaintext })
        } catch {
          respondErr('decrypt_failed', 'safeStorage failed to decrypt secret')
        }
      }
    },
  }
}
