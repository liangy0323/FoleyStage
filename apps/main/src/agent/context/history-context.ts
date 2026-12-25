import type { DatabaseSync } from 'node:sqlite';
import { trimTextAtSemanticBoundary } from './episode-context';
import type { ConversationHistoryEntry } from '@/types';

/**
 * 读取作品故事区近期有效讨论记录（可选过滤尚未成功的失败/中断提问轮次）。
 */
export const readStoryHistoryContext = (
  db: DatabaseSync,
  workId: string,
  options?: { limit?: number; maxBodyChars?: number; excludeUnfinishedRuns?: boolean }
): ConversationHistoryEntry[] => {
  const limit = options?.limit ?? 8;
  const maxBodyChars = options?.maxBodyChars ?? 2000;
  const sql = options?.excludeUnfinishedRuns
    ? `SELECT speaker, substr(body, 1, ?) AS body FROM conversation c
       WHERE work_id = ? AND scope = 'story' AND episode_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM ai_runs r WHERE r.work_id = c.work_id AND r.state <> 'succeeded' AND c.id = r.id || '/ask'
       ) ORDER BY created_at DESC, rowid DESC LIMIT ?`
    : `SELECT speaker, substr(body, 1, ?) AS body FROM conversation
       WHERE work_id = ? AND episode_id IS NULL AND scope = 'story'
       ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  return db
    .prepare(sql)
    .all(maxBodyChars, workId, limit)
    .reverse()
    .map((row) => ({
      speaker: String(row.speaker),
      body: String(row.body ?? ''),
    }));
};

/**
 * 裁剪对话历史条数与单条正文长度，预算吃紧时优先保留最近轮次。
 */
export const compactConversationHistory = (
  messages: ReadonlyArray<ConversationHistoryEntry>,
  maxTurns: number,
  maxCharsPerTurn: number
): ConversationHistoryEntry[] =>
  messages.slice(-maxTurns).map((msg) => ({
    speaker: msg.speaker,
    body: trimTextAtSemanticBoundary(msg.body, maxCharsPerTurn),
  }));
