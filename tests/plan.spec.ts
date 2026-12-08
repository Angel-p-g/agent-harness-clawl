import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { assembleContextFor } from '@dsh-mini/agent'
import { Context } from '@dsh-mini/cordis'
import { ToolCallId } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import { SystemPrompt } from '@dsh-mini/system-prompt'
import ToolsService from '@dsh-mini/tools'
import type { ToolExecutionResult } from '@dsh-mini/tools'
import {
  MAX_PLAN_STEPS,
  MAX_STEP_TITLE_CHARS,
  PLAN_POLICY_TEXT,
  PLAN_SECTION,
  PLAN_VERSION,
  PlanService,
  completedSteps,
  formatPlan,
  normalizePlanSteps,
  parsePersistedPlan,
  renderPlan,
} from '@dsh-mini/plan'
import type { Plan } from '@dsh-mini/plan'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { isolateSessionDir } from './support/session-dir.ts'

const STEPS = [
  { title: '调研来源', status: 'done' as const },
  { title: '整理证据', status: 'in_progress' as const },
  { title: '撰写结论', status: 'pending' as const },
]

test('normalizes step lists and rejects unsafe plans', () => {
  assert.deepEqual(normalizePlanSteps([{ title: '  调研  ', status: 'pending' }]), [
    { title: '调研', status: 'pending' },
  ])
  assert.throws(() => normalizePlanSteps([]), /1–20/u)
  assert.throws(
    () => normalizePlanSteps(Array.from({ length: MAX_PLAN_STEPS + 1 }, () => ({ title: 'step', status: 'pending' }))),
    /1–20/u,
  )
  assert.throws(() => normalizePlanSteps([{ title: 'step', status: 'blocked' }]), /status/u)
  assert.throws(() => normalizePlanSteps([{ title: '   ', status: 'pending' }]), /title/u)
  assert.throws(
    () => normalizePlanSteps([{ title: 'x'.repeat(MAX_STEP_TITLE_CHARS + 1), status: 'pending' }]),
    /title/u,
  )
  assert.throws(
    () => normalizePlanSteps([
      { title: 'a', status: 'in_progress' },
      { title: 'b', status: 'in_progress' },
    ]),
    /at most one/u,
  )
})

test('renders progress markers and rejects corrupt snapshots', () => {
  const text = formatPlan(STEPS, '当前计划：')
  assert.equal(text, '当前计划：\n- [x] 调研来源\n- [~] 整理证据\n- [ ] 撰写结论')
  assert.equal(completedSteps(STEPS), 1)

  const plan: Plan = { version: PLAN_VERSION, steps: STEPS, updatedAt: 1_000 }
  assert.match(renderPlan(plan), /已完成 1\/3/u)
  assert.deepEqual(parsePersistedPlan(JSON.stringify(plan)), plan)

  assert.equal(parsePersistedPlan('{not json'), undefined)
  assert.equal(parsePersistedPlan(JSON.stringify({ ...plan, version: 99 })), undefined)
  assert.equal(parsePersistedPlan(JSON.stringify({ ...plan, steps: [] })), undefined)
  assert.equal(parsePersistedPlan(JSON.stringify({ ...plan, updatedAt: 0 })), undefined)
  assert.equal(parsePersistedPlan(JSON.stringify({
    ...plan,
    steps: [{ title: 'a', status: 'blocked' }],
  })), undefined)
  assert.equal(parsePersistedPlan(JSON.stringify({
    ...plan,
    steps: [{ title: 'a', status: 'in_progress' }, { title: 'b', status: 'in_progress' }],
  })), undefined)
})

test('persists the plan per session and restores it after a restart', async (t) => {
  const previousHome = process.env.DSH_HOME
  const previousApiKey = process.env.TAVILY_API_KEY
  const home = mkdtempSync(join(tmpdir(), 'dsh-plan-'))
  process.env.DSH_HOME = home
  process.env.TAVILY_API_KEY = 'tvly-test'
  const restoreSessionDir = isolateSessionDir()
  const { ctx } = await bootProfile({ profile: 'headless', home: false })
  const sessionId = SessionId(`dsh-plan-${randomUUID()}`)
  const handle = await ctx.agents.create({
    sessionId,
    agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
    meta: { cwd: process.cwd() },
  })
  const signal = new AbortController().signal
  const toolSet = await ctx.tools.resolve({
    agent: handle.agent,
    modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
    signal,
  })
  t.after(async () => {
    toolSet.dispose()
    await handle.dispose()
    await ctx.fiber.dispose()
    restoreSessionDir()
    rmSync(home, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousApiKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousApiKey
  })

  const empty = await ctx.systemPrompt.assemble(assembleContextFor(handle.agent))
  assert.equal(empty.sections.find(section => section.name === PLAN_SECTION)?.text, PLAN_POLICY_TEXT)

  const call = async (name: string, args: object): Promise<Readonly<ToolExecutionResult> | undefined> => {
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: ToolCallId(`call_${name}_${randomUUID()}`),
        name,
        arguments: JSON.stringify(args),
      }],
      signal,
      agent: handle.agent,
      toolSet,
    })
    return batch.results[0]?.result
  }

  const updated = await call('plan', { steps: STEPS })
  assert.equal(updated?.isError, false)
  assert.deepEqual(updated?.isError === false ? updated.value : undefined, {
    steps: STEPS,
    completed: 1,
    total: 3,
  })
  assert.match(updated?.isError === false ? updated.content.map(block => block.type === 'text' ? block.text : '').join('') : '', /\[~\] 整理证据/u)

  const assembly = await ctx.systemPrompt.assemble(assembleContextFor(handle.agent))
  const section = assembly.sections.find(candidate => candidate.name === PLAN_SECTION)
  assert.match(section?.text ?? '', /\[x\] 调研来源/u)
  assert.match(section?.text ?? '', /已完成 1\/3/u)

  const rejected = await call('plan', {
    steps: [{ title: 'a', status: 'in_progress' }, { title: 'b', status: 'in_progress' }],
  })
  assert.equal(rejected?.isError, true)
  assert.match(rejected?.isError === true ? rejected.content.map(block => block.type === 'text' ? block.text : '').join('') : '', /at most one/u)

  const restarted = new Context()
  await restarted.plugin(SystemPrompt, {})
  await restarted.plugin(ToolsService, {})
  await restarted.plugin(PlanService, { directory: join(home, 'plans') })
  const restored = restarted.plan.promptText({ id: sessionId } as never)
  assert.match(restored, /\[~\] 整理证据/u, 'a new process reads the persisted checklist')
  assert.match(restored, /计划（已完成 1\/3）/u)
  await restarted.fiber.dispose()
})
