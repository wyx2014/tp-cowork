/** Converts pasted images to staged file attachments when a text-only model has Host image-extract ready. */
import type { Context } from '@deepseek-ai/cordis'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {
  ModelCatalog,
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
  ModelSelectionProjection,
  PromptContentPart,
  SessionPromptRequest,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ToolboxDescription } from '../contracts/index.ts'
import { admissionFailure } from './failure.ts'

interface FileUploadResultValue {
  readonly receiptId: Extract<PromptContentPart, { readonly type: 'file' }>['receiptId']
}

interface ClientFileUploadLike {
  upload(
    sessionId: SessionId,
    data: Blob | Uint8Array | ReadableStream<Uint8Array>,
    name?: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<FileUploadResultValue>>
}

interface RemoteFileUploadsLike {
  upload(
    sessionId: SessionId,
    request: { readonly data: string; readonly name?: string },
    signal?: AbortSignal,
  ): Promise<RemoteResult<FileUploadResultValue>>
}

interface SessionModelDirectorySnapshot {
  readonly current: ModelSelection | null
  readonly pending?: ModelSelection | null | undefined
  readonly groups: readonly ModelProviderGroup[]
  readonly status: string
}

interface SessionModelDirectoryLike {
  readonly store: { getSnapshot(): SessionModelDirectorySnapshot }
  load(): Promise<SessionModelDirectorySnapshot>
}

interface ModelDirectoriesLike {
  directoryFor(sessionId: SessionId): SessionModelDirectoryLike
}

interface SessionBindingLike {
  readonly session: {
    readonly projections: {
      faceOf(name: 'modelSelection'): { getSnapshot(): unknown }
    }
  }
}

interface SessionsLike {
  binding?(sessionId: SessionId): SessionBindingLike | undefined
}

export interface ImageFallbackRemote {
  readonly toolbox: {
    describe(): Promise<RemoteResult<ToolboxDescription>>
  }
  readonly session: {
    modelCatalog?(): Promise<RemoteResult<ModelCatalog>>
  }
  readonly fileUploads?: RemoteFileUploadsLike | undefined
}

export interface ImageFallbackOptions {
  readonly ctx: Context
  readonly remote: ImageFallbackRemote
  readonly request: SessionPromptRequest
  readonly signal?: AbortSignal | undefined
  readonly messages: {
    readonly cancelled: string
    readonly uploadFailed: string
  }
}

export interface ImageFallbackOutcome {
  readonly request: SessionPromptRequest
  readonly converted: boolean
}

const IMAGE_EXT_BY_MEDIA_TYPE: Readonly<Record<ImageMediaType, { readonly ext: string; readonly pattern: RegExp }>> = {
  'image/png': { ext: '.png', pattern: /\.png$/iu },
  'image/jpeg': { ext: '.jpg', pattern: /\.jpe?g$/iu },
  'image/webp': { ext: '.webp', pattern: /\.webp$/iu },
  'image/gif': { ext: '.gif', pattern: /\.gif$/iu },
}

const MAX_FILE_NAME_BYTES = 255
const utf8Encoder = new TextEncoder()

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0
  let prefix = ''
  for (const ch of value) {
    const size = utf8Encoder.encode(ch).byteLength
    if (bytes + size > maxBytes) break
    prefix += ch
    bytes += size
  }
  return prefix
}

/**
 * Guarantee a safe display filename with a suffix matching the image's MIME type so
 * the staged file saved on Host is unambiguously identifiable for extract_image.
 */
export function imageFallbackFileName(name: string | undefined, mediaType: ImageMediaType, index: number): string {
  const spec = IMAGE_EXT_BY_MEDIA_TYPE[mediaType]
  const raw = name ?? ''
  const leaf = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1)
  const clean = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/[. ]+$/u, '')
  if (clean === '' || clean === '.' || clean === '..') {
    return `image-${index}${spec.ext}`
  }
  const matched = spec.pattern.exec(clean)
  if (matched) {
    if (matched.index === 0) return `image-${index}${spec.ext}`
    const suffix = matched[0]
    if (utf8Encoder.encode(clean).byteLength <= MAX_FILE_NAME_BYTES) return clean
    const stem = utf8Prefix(clean.slice(0, clean.length - suffix.length), MAX_FILE_NAME_BYTES - suffix.length)
      .replace(/[. ]+$/u, '')
    return `${stem || `image-${index}`}${suffix}`
  }
  const stem = utf8Prefix(clean, MAX_FILE_NAME_BYTES - spec.ext.length).replace(/[. ]+$/u, '')
  return `${stem || `image-${index}`}${spec.ext}`
}

function optionalService<T>(ctx: Context, key: string): T | undefined {
  if (typeof ctx.get === 'function') return ctx.get(key as never) as T | undefined
  return (ctx as unknown as Record<string, unknown>)[key] as T | undefined
}

function findCatalogModel(
  groups: readonly ModelProviderGroup[],
  selection: ModelSelection | null | undefined,
): ModelCatalogModel | undefined {
  if (!selection) return undefined
  const group = groups.find(item => item.id === selection.provider)
  return group?.models.find(item => item.id === selection.model)
}

async function resolveSessionModel(
  ctx: Context,
  remote: ImageFallbackRemote,
  sessionId: SessionId,
): Promise<ModelCatalogModel | undefined> {
  const directories = optionalService<ModelDirectoriesLike>(ctx, 'modelDirectories')
  if (directories) {
    try {
      const directory = directories.directoryFor(sessionId)
      let state = directory.store.getSnapshot()
      if (state.status === 'selecting' || state.pending != null) return undefined
      if (state.status !== 'ready' || state.current === null || state.groups.length === 0) {
        state = await directory.load()
      }
      if (state.status === 'selecting' || state.pending != null || state.current === null) return undefined
      return findCatalogModel(state.groups, state.current)
    } catch { /* fall back to direct modelCatalog RPC when directoryFor is unavailable */ }
  }
  if (typeof remote.session.modelCatalog !== 'function') return undefined
  const sessions = optionalService<SessionsLike>(ctx, 'sessions')
  let selection: ModelSelection | null | undefined
  if (typeof sessions?.binding === 'function') {
    const binding = sessions.binding(sessionId)
    if (!binding) return undefined
    const projected = binding.session.projections
      .faceOf('modelSelection').getSnapshot() as ModelSelectionProjection | undefined
    // Undefined means the session projection has not arrived yet; never guess the global default.
    if (projected === undefined) return undefined
    selection = projected.next
  }
  try {
    const catalogResult = await remote.session.modelCatalog()
    if (!catalogResult.ok) return undefined
    return findCatalogModel(catalogResult.value.groups, selection ?? catalogResult.value.default)
  } catch {
    return undefined
  }
}

function isTextOnlyModel(model: ModelCatalogModel | undefined): boolean {
  return model?.inputModalities !== undefined && !model.inputModalities.includes('image')
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Convert image parts into staged file attachments only when all three hold:
 * 1. request.content contains at least one image part;
 * 2. the session's active model explicitly excludes 'image' inputModalities;
 * 3. Host toolbox reports imageExtractReady === true.
 * Otherwise returns the original request unchanged; upload errors abort submission.
 */
export async function prepareImageFallback(options: ImageFallbackOptions): Promise<RemoteResult<ImageFallbackOutcome>> {
  const { ctx, remote, request, signal, messages } = options
  const imageParts = request.content.filter(part => part.type === 'image')
  if (imageParts.length === 0) {
    return { ok: true, value: { request, converted: false } }
  }
  if (!imageParts.every(part => Object.prototype.hasOwnProperty.call(IMAGE_EXT_BY_MEDIA_TYPE, part.mediaType))) {
    return { ok: true, value: { request, converted: false } }
  }
  if (signal?.aborted) {
    return admissionFailure('toolbox/admission-failed', messages.cancelled)
  }
  const activeModel = await resolveSessionModel(ctx, remote, request.sessionId)
  if (signal?.aborted) {
    return admissionFailure('toolbox/admission-failed', messages.cancelled)
  }
  if (!isTextOnlyModel(activeModel)) {
    return { ok: true, value: { request, converted: false } }
  }
  let described: RemoteResult<ToolboxDescription>
  try {
    described = await remote.toolbox.describe()
  } catch {
    return signal?.aborted
      ? admissionFailure('toolbox/admission-failed', messages.cancelled)
      : { ok: true, value: { request, converted: false } }
  }
  if (signal?.aborted) {
    return admissionFailure('toolbox/admission-failed', messages.cancelled)
  }
  if (!described.ok || described.value.imageExtractReady !== true) {
    return { ok: true, value: { request, converted: false } }
  }

  const fileUpload = optionalService<ClientFileUploadLike>(ctx, 'fileUpload')
  const remoteUploads = remote.fileUploads
  const convertedContent: PromptContentPart[] = []
  let imageIndex = 0
  for (const part of request.content) {
    if (part.type !== 'image') {
      convertedContent.push(part)
      continue
    }
    if (signal?.aborted) {
      return admissionFailure('toolbox/admission-failed', messages.cancelled)
    }
    imageIndex += 1
    const fileName = imageFallbackFileName(part.name, part.mediaType, imageIndex)
    let uploaded: RemoteResult<FileUploadResultValue>
    try {
      if (fileUpload) {
        const blob = new Blob([decodeBase64(part.data)], { type: part.mediaType })
        uploaded = await fileUpload.upload(request.sessionId, blob, fileName, signal)
      } else if (remoteUploads) {
        uploaded = await remoteUploads.upload(request.sessionId, { data: part.data, name: fileName }, signal)
      } else {
        return admissionFailure('toolbox/admission-failed', messages.uploadFailed)
      }
    } catch {
      return admissionFailure('toolbox/admission-failed', signal?.aborted ? messages.cancelled : messages.uploadFailed)
    }
    if (!uploaded.ok) return uploaded
    convertedContent.push({ type: 'file', receiptId: uploaded.value.receiptId })
  }

  // Revalidate after async uploads in case the user switched models while uploads were in flight.
  const settledModel = await resolveSessionModel(ctx, remote, request.sessionId)
  if (signal?.aborted) {
    return admissionFailure('toolbox/admission-failed', messages.cancelled)
  }
  if (!isTextOnlyModel(settledModel)) {
    return { ok: true, value: { request, converted: false } }
  }

  return {
    ok: true,
    value: {
      request: { ...request, content: convertedContent },
      converted: true,
    },
  }
}
