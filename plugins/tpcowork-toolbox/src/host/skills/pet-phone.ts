import type { Context } from '@deepseek-ai/cordis'
import { isUserInvocable } from '@deepseek-ai/dsh-skill'
import { activeCallSettings } from './call-settings.ts'
import { officeCallContact } from './call-command.ts'
import { sendCall, type NativeOptions } from './native.ts'

export type PetPhoneRequest = { action: 'status' | 'hangup' } | { action: 'dial'; target: string }
type PhoneStatus = 'idle' | 'dialing' | 'dialed' | 'hanging-up'
type ActivePhone = { userId: string; address: string; caller: string }

/** Coordinates explicit desktop-pet actions for one profile. A dial acknowledgement is not call telemetry. */
export function createPetPhone(ctx: Context, config: NativeOptions) {
  let phone: ActivePhone | undefined
  let pending: 'dialing' | 'hanging-up' | undefined
  const status = (): PhoneStatus => pending ?? (phone ? 'dialed' : 'idle')
  const failure = (message: string) => ({ ok: false, status: status(), message })

  return async (request: PetPhoneRequest, signal: AbortSignal) => {
    if (request.action === 'status') return { ok: true, status: status() }
    if (pending) return failure('电话指令正在处理，请稍等。')

    const contact = request.action === 'dial' ? officeCallContact(request.target.trim()) : undefined
    if (request.action === 'dial' && (!contact || contact.number?.startsWith('+'))) {
      return failure('请输入有效的姓名、邮箱或办公分机号。')
    }
    pending = request.action === 'dial' ? 'dialing' : 'hanging-up'
    try {
      const account = await ctx.get('toolboxTpcoworkHub')?.account()
      if (account?.state !== 'signed_in' || !account.user) {
        phone = undefined
        throw new Error('请先登录 TP Cowork。')
      }
      const userId = account.user.id
      if (phone?.userId !== userId) phone = undefined
      const skill = (await ctx.skills.list({ cwd: ctx.profileContext.cwd, signal })).find(entry => entry.name === 'call')
      if (!skill || !isUserInvocable(skill)) throw new Error('请在工具箱中启用办公电话技能。')
      const active = await activeCallSettings(ctx, config)
      if (request.action === 'hangup' && (!phone || active.type !== 'yealink'
        || active.settings?.phoneUrl !== phone.address || active.settings.caller !== phone.caller)) {
        phone = undefined
        throw new Error('当前话机没有可远程挂断的通话，请查看话机状态。')
      }
      if (request.action === 'dial' && phone) throw new Error('请先挂断当前电话。')
      signal.throwIfAborted()
      const result = await sendCall(ctx, { action: request.action, ...contact }, signal, config, active)
      phone = request.action === 'dial' && active.type === 'yealink' && active.settings
        ? { userId, address: active.settings.phoneUrl, caller: active.settings.caller } : undefined
      pending = undefined
      return {
        ok: true, status: status(),
        message: active.type === 'cisco' ? result + ' 结束时请在话机上挂断。' : result,
      }
    } catch (error) {
      pending = undefined
      return failure(error instanceof Error ? error.message : '办公电话指令处理失败。')
    }
  }
}
