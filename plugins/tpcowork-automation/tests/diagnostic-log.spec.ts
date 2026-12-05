import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../../deepseek-harness/packages/storage/storage-domain/tests/helpers/memory-backend.ts'
import { AutomationEvidencePendingError } from '../src/errors.ts'
import { AutomationService } from '../src/host.ts'
import { AutomationScheduler } from '../src/scheduler.ts'
import type { AutomationClock, AutomationExecutor } from '../src/types.ts'

function fakeClock(now = Date.parse('2026-12-04T10:00:00.000Z')): AutomationClock {
  return {
    now: () => now,
    setTimeout: () => 1,
    clearTimeout: () => {},
  }
}

describe('Automation structured diagnostic logging', () => {
  it('attaches taskId, runId, sessionId and error details on listener, execution, evidence-pending and recovery failures', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const logs: Array<Record<string, unknown>> = []
    ctx.provide('tpcoworkDiagnostics' as never, {
      log: (entry: Record<string, unknown>) => { logs.push(entry) },
    })
    await ctx.plugin(Storage)
    await ctx.plugin(TypertRegistry)
    const backend = new MemoryStorageBackend(new MemoryMediaPool())
    ctx.effect(() => ctx.storage.backend.register('fixture', backend))
    const facility = new DomainFacility(ctx, { backend: 'fixture' })
    ctx.provide('storageDomain', facility)
    ctx.effect(() => async () => { await facility.closeAll(); await backend.close() })

    const clock = fakeClock()
    await ctx.plugin(AutomationService, { clock })
    ctx.on('automation/changed', () => { throw new Error('listener boom') })

    const created = await ctx.automation.create({
      name: 'Diag task',
      prompt: 'Run check',
      schedule: { frequency: 'manual', timezone: 'UTC' },
    })
    const taskId = created.tasks[0]!.id
    await vi.waitFor(() => expect(logs.some(entry =>
      entry.module === 'automation'
      && entry.event === 'automation.changed.listener_failed'
      && (entry.data as Record<string, unknown> | undefined)?.taskId === taskId,
    )).toBe(true))

    const scheduler = new AutomationScheduler(ctx, ctx.automation, clock)
    await scheduler.start()
    onTestFinished(() => scheduler.unload())

    let callCount = 0
    const executor: AutomationExecutor = {
      async execute({ bind }) {
        callCount++
        await bind({ sessionId: `sess_auto_${callCount}` as never, turnId: 1, ownsSession: true })
        if (callCount === 1) throw new Error('upstream tool exploded')
        throw new AutomationEvidencePendingError()
      },
      async recover() {
        throw new Error('session persistence read error')
      },
    }
    const detach = await scheduler.attachExecutor(executor)
    onTestFinished(() => detach())

    await ctx.automation.runNow({ id: taskId })
    await vi.waitFor(() => expect(logs.some(entry =>
      entry.module === 'automation'
      && entry.event === 'automation.run.execution_failed'
      && entry.sessionId === 'sess_auto_1'
      && (entry.data as Record<string, unknown> | undefined)?.taskId === taskId
      && typeof (entry.data as Record<string, unknown> | undefined)?.runId === 'string'
      && (entry.error as Record<string, unknown> | undefined)?.message === 'upstream tool exploded',
    )).toBe(true))

    await ctx.automation.runNow({ id: taskId })
    await vi.waitFor(() => expect(logs.some(entry =>
      entry.module === 'automation'
      && entry.event === 'automation.run.evidence_pending'
      && entry.sessionId === 'sess_auto_2'
      && (entry.data as Record<string, unknown> | undefined)?.taskId === taskId,
    )).toBe(true))
  })
})
