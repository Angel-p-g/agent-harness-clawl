import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@dsh-mini/cordis'
import { createUserMessage } from '@dsh-mini/llm'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionSeq,
} from '@dsh-mini/session'
import type { SessionEvent, SessionHeader } from '@dsh-mini/session'
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceNotFoundError,
} from '@dsh-mini/session-persistence'
import JsonlSessionPersistence from '../packages/session/session-persistence-jsonl/src/index.ts'
import { bootProfile } from '../apps/cli/src/boot.ts'

function makeHeader(id: SessionId): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    cwd: process.cwd(),
    isSeeded: false,
  }
}

function userEvent(seq: number): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: Date.now(),
    data: createUserMessage({
      content: [{ type: 'text', text: `message ${seq}` }],
      source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }
}

async function boot(directory: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { directory })
  return ctx
}

test('JSONL persists a session across service instances', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-jsonl-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = SessionId(`dsh-${randomUUID()}`)

  const first = await boot(directory)
  try {
    const handle = await first.sessionPersistence.create(makeHeader(id))
    await handle.append([userEvent(0), userEvent(1)])
    await handle.flush()
    await handle.close()
  } finally {
    await first.fiber.dispose()
  }

  const second = await boot(directory)
  try {
    const snapshots = await second.sessionPersistence.list()
    assert.equal(snapshots.length, 1)
    assert.equal(snapshots[0]?.header.id, id)
    assert.equal(snapshots[0]?.eventCount, 2)
    assert.equal(snapshots[0]?.location?.kind, 'jsonl')

    const snapshot = await second.sessionPersistence.stat(id)
    assert.equal(snapshot?.header.id, id)
    assert.equal(snapshot?.eventCount, 2)

    const read = await second.sessionPersistence.open(id, 'read')
    try {
      const all = await read.read(0)
      assert.equal(all.events.length, 2)
      assert.deepEqual(all.events.map(event => event.seq), [0, 1])
      const slice = await read.read(1, 1)
      assert.deepEqual(slice.events.map(event => event.seq), [1])
    } finally {
      await read.close()
    }
  } finally {
    await second.fiber.dispose()
  }
})

test('a torn physical tail is skipped and truncated before the next append', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-jsonl-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = SessionId(`dsh-${randomUUID()}`)
  const ctx = await boot(directory)
  try {
    const created = await ctx.sessionPersistence.create(makeHeader(id))
    await created.append([userEvent(0)])
    await created.flush()
    await created.close()
    const path = (await ctx.sessionPersistence.stat(id))?.location?.path
    assert.ok(path !== undefined)
    await appendFile(path, '{"record":"event","event":{"type":"user/mess')

    const reopened = await ctx.sessionPersistence.open(id, 'write')
    try {
      const before = await reopened.read(0)
      assert.equal(before.events.length, 1)
      await reopened.append([userEvent(1)])
      await reopened.flush()
    } finally {
      await reopened.close()
    }

    const raw = await readFile(path, 'utf8')
    assert.ok(raw.endsWith('\n'))
    assert.ok(!raw.includes('"user/mess\n'))

    const read = await ctx.sessionPersistence.open(id, 'read')
    try {
      assert.deepEqual((await read.read(0)).events.map(event => event.seq), [0, 1])
    } finally {
      await read.close()
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

test('write ownership is exclusive while read handles stay available', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-jsonl-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = SessionId(`dsh-${randomUUID()}`)
  const ctx = await boot(directory)
  try {
    const created = await ctx.sessionPersistence.create(makeHeader(id))
    await assert.rejects(ctx.sessionPersistence.open(id, 'write'), SessionAlreadyOwnedError)
    const read = await ctx.sessionPersistence.open(id, 'read')
    await read.close()
    await created.close()

    const reopened = await ctx.sessionPersistence.open(id, 'write')
    await reopened.close()
  } finally {
    await ctx.fiber.dispose()
  }
})

test('create and open refuse duplicate or missing session ids', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-jsonl-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = SessionId(`dsh-${randomUUID()}`)
  const ctx = await boot(directory)
  try {
    await assert.rejects(ctx.sessionPersistence.open(id, 'read'), SessionPersistenceNotFoundError)
    const handle = await ctx.sessionPersistence.create(makeHeader(id))
    await handle.close()
    await assert.rejects(ctx.sessionPersistence.create(makeHeader(id)), SessionAlreadyExistsError)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('an unknown required event type refuses the stored log', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-jsonl-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = SessionId(`dsh-${randomUUID()}`)
  const ctx = await boot(directory)
  try {
    const handle = await ctx.sessionPersistence.create(makeHeader(id))
    await handle.append([{
      type: 'future/required',
      seq: SessionSeq(0),
      time: Date.now(),
      data: {},
    } as unknown as SessionEvent])
    await handle.close()

    const read = await ctx.sessionPersistence.open(id, 'read')
    try {
      await assert.rejects(read.read(0), SessionFormatUnsupportedError)
    } finally {
      await read.close()
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

test('the mounted backend stores live events and resumes an agent from disk', async () => {
  const previousApiKey = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = 'tvly-test'
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-integration-'))
  const patch = join(directory, 'session-persistence.patch.yml')
  await writeFile(patch, `- id: session-persistence\n  config:\n    directory: ${JSON.stringify(directory)}\n`)
  const id = SessionId(`dsh-${randomUUID()}`)
  const agentOptions = { provider: 'deepseek', model: 'deepseek-flash' }
  try {
    const first = await bootProfile({ profile: 'headless', home: false, patches: [patch] })
    let persisted = 0
    try {
      const handle = await first.ctx.agents.create({ sessionId: id, agentOptions, meta: { cwd: process.cwd() } })
      try {
        handle.agent.session.append('working-directory/change', { cwd: process.cwd() })
        await first.ctx.sessionPersistence.flush()
        persisted = (await first.ctx.sessionPersistence.stat(id))?.eventCount ?? 0
      } finally {
        await handle.dispose()
      }
    } finally {
      await first.ctx.fiber.dispose()
    }
    assert.ok(persisted >= 1)

    const second = await bootProfile({ profile: 'headless', home: false, patches: [patch] })
    try {
      const resumed = await second.ctx.agents.resume({ resumeSessionId: id, agentOptions })
      try {
        assert.equal(resumed.agent.session.id, id)
        const read = await second.ctx.sessionPersistence.open(id, 'read')
        try {
          const events = (await read.read(0)).events
          assert.ok(events.some(event => event.type === 'working-directory/change'))
        } finally {
          await read.close()
        }
      } finally {
        await resumed.dispose()
      }
    } finally {
      await second.ctx.fiber.dispose()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
    if (previousApiKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousApiKey
  }
})
