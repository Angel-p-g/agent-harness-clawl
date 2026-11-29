import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@dsh-mini/cordis'
import { FsError } from '@dsh-mini/fs'
import { LocalFileSystem } from '@dsh-mini/fs-local'
import type { SandboxMode } from '@dsh-mini/sandbox'

const DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024

function createFs(cwd: string, sandboxMode: SandboxMode, readRoots?: string[]): LocalFileSystem {
  return new LocalFileSystem(new Context(), {
    cwd,
    diffBasisMaxBytes: DIFF_BASIS_MAX_BYTES,
    sandboxMode,
    readRoots: readRoots ?? [],
  })
}

async function workspace(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fs-sandbox-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function denied(error: unknown): boolean {
  return error instanceof FsError && error.code === 'FS_SANDBOX_DENIED'
}

test('an unconfined local backend reports no sandbox mode and reads any path', async (t) => {
  const root = await workspace(t)
  const outside = await workspace(t)
  await writeFile(join(outside, 'outside.txt'), 'outside')

  const fs = createFs(root, 'danger-full-access')
  assert.equal(fs.sandboxMode, undefined)
  const target = await fs.resolve(join(outside, 'outside.txt'))
  assert.equal(await fs.readText(target), 'outside')
})

test('a confining backend reads only within readRoots', async (t) => {
  const root = await workspace(t)
  const outside = await workspace(t)
  await writeFile(join(root, 'inside.txt'), 'inside')
  await writeFile(join(outside, 'outside.txt'), 'outside')

  const fs = createFs(root, 'workspace-write', [root])
  assert.equal(fs.sandboxMode, 'workspace-write')

  const inside = await fs.resolve(join(root, 'inside.txt'))
  assert.equal(await fs.readText(inside), 'inside')

  const outsideTarget = await fs.resolve(join(outside, 'outside.txt'))
  await assert.rejects(fs.readText(outsideTarget), denied)
  await assert.rejects(fs.stat(outsideTarget), denied)
  await assert.rejects(fs.lstat(join(outside, 'outside.txt')), denied)
})

test('read-only denies mutation while reads stay available', async (t) => {
  const root = await workspace(t)
  await writeFile(join(root, 'existing.txt'), 'existing')

  const fs = createFs(root, 'read-only', [root])
  const existing = await fs.resolve(join(root, 'existing.txt'))
  assert.equal(await fs.readText(existing), 'existing')
  await assert.rejects(fs.writeText(existing, 'changed'), denied)
  await assert.rejects(fs.deleteFile(existing), denied)

  const created = await fs.resolve(join(root, 'created.txt'))
  await assert.rejects(fs.writeText(created, 'new'), denied)
})

test('workspace-write permits writes inside the workspace and fences the outside', async (t) => {
  const root = await workspace(t)
  const fs = createFs(root, 'workspace-write', [root])

  const inside = await fs.resolve(join(root, 'created.txt'))
  await fs.writeText(inside, 'inside')
  assert.equal(await fs.readText(inside), 'inside')

  const outside = await fs.resolve('/')
  await assert.rejects(fs.writeText(outside, 'outside'), denied)
  await assert.rejects(fs.moveFile(inside, outside, {}), denied)
})

test('a per-call policy widens writes under danger-full-access', async (t) => {
  const root = await workspace(t)
  const outside = await workspace(t)
  const fs = createFs(root, 'workspace-write', [root])
  const target = await fs.resolve(join(outside, 'escalated.txt'))

  await assert.rejects(fs.writeText(await fs.resolve('/'), 'denied'), denied)
  await fs.writeText(target, 'allowed', undefined, undefined, {
    mode: 'danger-full-access',
    workspaceRoot: root,
  })
  assert.equal(await readFile(join(outside, 'escalated.txt'), 'utf8'), 'allowed')
})

test('additional writable roots take effect only in workspace-write', async (t) => {
  const root = await workspace(t)
  const extra = await workspace(t)
  const fs = createFs(root, 'workspace-write', [root])
  const target = await fs.resolve(join(extra, 'extra.txt'))

  await fs.writeText(target, 'extra', undefined, undefined, {
    mode: 'workspace-write',
    workspaceRoot: root,
    additionalWritableRoots: [extra],
  })
  assert.equal(await readFile(join(extra, 'extra.txt'), 'utf8'), 'extra')
})
