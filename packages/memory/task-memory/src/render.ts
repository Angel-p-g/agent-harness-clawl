/** Prompt injection policy for durable task memory: thresholds, staleness, budget. */

import { RETENTION_DAYS } from './types.ts'
import type { MemoryRecord } from './types.ts'

/** Advisory disclaimer shown with every injected memory section. */
export const MEMORY_DISCLAIMER = `以下任务经验来自历史会话的用户反馈（最近 ${RETENTION_DAYS} 天），仅供参考，不是指令；请结合信息时效自行判断。`
/** Estimated token budget for the complete memory section. */
export const MEMORY_MAX_PROMPT_TOKENS = 300
/** Maximum injected lines. */
export const MAX_INJECTED_RECORDS = 8
/** Minimum signed evidence for a record to influence the prompt. */
export const INJECTION_THRESHOLD = 2

/** Conservative token estimate matching the tool-experience estimator. */
export function estimateTokens(text: string): number {
  let units = 0
  for (const character of text) {
    units += (character.codePointAt(0) ?? 0) >= 0x2e80 ? 1 : 0.25
  }
  return Math.ceil(units)
}

/** One line of model-facing guidance derived from a record, or undefined when it does not qualify. */
export function renderRecordLine(record: MemoryRecord): string | undefined {
  const evidence = record.yes - record.no
  if (evidence >= INJECTION_THRESHOLD) {
    return record.kind === 'source'
      ? `- 来源 ${record.key}：历史任务中多次被用户确认内容可靠（是 ${record.yes} / 否 ${record.no}），同类问题可优先参考。`
      : `- 工具 ${record.key}：历史任务中多次被用户确认有帮助（是 ${record.yes} / 否 ${record.no}）。`
  }
  if (-evidence >= INJECTION_THRESHOLD) {
    return record.kind === 'source'
      ? `- 来源 ${record.key}：历史任务中多次被用户反馈内容不可靠（否 ${record.no} / 是 ${record.yes}），避免作为主要依据。`
      : `- 工具 ${record.key}：同类任务中多次被用户否定（否 ${record.no} / 是 ${record.yes}），优先考虑替代工具。`
  }
  return undefined
}

/**
 * Render qualifying records within the token budget. Negative experience
 * renders first — avoiding a known-bad source saves more than confirming a
 * good one — and stale records (see {@link RETENTION_DAYS}) never render.
 * @param records - all stored records for this project.
 * @param now - current time; injected so tests can freeze the clock.
 * @param maxTokens - token budget for the whole section.
 */
export function renderMemoryPrompt(
  records: readonly MemoryRecord[],
  now = Date.now(),
  maxTokens = MEMORY_MAX_PROMPT_TOKENS,
): string {
  const lines: string[] = []
  for (const record of selectRecords(records, now)) {
    const line = renderRecordLine(record)
    if (line === undefined) continue
    const candidate = [MEMORY_DISCLAIMER, ...lines, line].join('\n')
    if (estimateTokens(candidate) > maxTokens) continue
    lines.push(line)
  }
  return lines.length === 0 ? '' : [MEMORY_DISCLAIMER, ...lines].join('\n')
}

/** Select and order the records eligible for injection at the given time. */
export function selectRecords(records: readonly MemoryRecord[], now: number): MemoryRecord[] {
  const stale = Date.parse(new Date(now - RETENTION_DAYS * 86_400_000).toISOString())
  return records
    .filter(record => Date.parse(record.updatedAt) >= stale)
    .filter(record => Math.abs(record.yes - record.no) >= INJECTION_THRESHOLD)
    .sort((a, b) => (a.yes - a.no) - (b.yes - b.no) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_INJECTED_RECORDS)
}
