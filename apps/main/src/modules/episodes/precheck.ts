import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { EpisodeIssueItem, PrecheckGenerateResult } from '@foleystage/shared';
import { readEpisodeDetailInternal } from './snapshot';

const idSchema = z.string().trim().min(1).max(160);

/**
 * 核对单集生成前置条件：逐句校验说话人、绑定音色可用性、演播指导与连录段上限。
 */
export const precheckEpisodeGenerate = async (
  db: DatabaseSync,
  workId: string,
  episodeId: string
): Promise<PrecheckGenerateResult> => {
  const validWorkId = idSchema.parse(workId);
  const validEpisodeId = idSchema.parse(episodeId);
  const detail = await readEpisodeDetailInternal(db, validWorkId, validEpisodeId);
  if (!detail || detail.episode.scriptRev === null || detail.lines.length === 0) {
    return {
      ok: false,
      voiceRequests: 0,
      firstIssueLineId: null,
      issues: [],
    };
  }

  const engine = detail.work.speechEngine;
  const currentWorkspace =
    engine === 'qwen' ? db.prepare('SELECT workspace_id FROM preferences WHERE id = 1').get()?.workspace_id : null;
  const voiceRows = db
    .prepare('SELECT id, kind, workspace_id, archived_at FROM voices WHERE speech_engine=?')
    .all(engine)
    .map((row) => ({
      id: String(row.id),
      kind: String(row.kind),
      workspaceId: row.workspace_id === null ? null : String(row.workspace_id),
      archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    }));
  const voiceById = new Map(voiceRows.map((v) => [v.id, v]));
  const charById = new Map(detail.work.characters.map((c) => [c.id, c]));

  const issues: EpisodeIssueItem[] = [];
  for (let i = 0; i < detail.lines.length; i++) {
    const line = detail.lines[i];
    if (!line.characterId || !charById.has(line.characterId)) {
      issues.push({
        kind: 'speaker',
        lineId: line.id,
        lineIndex: i,
        characterId: null,
        message: `第 ${i + 1} 句说话人待确认`,
      });
    } else {
      const char = charById.get(line.characterId)!;
      if (!char.voiceId) {
        issues.push({
          kind: 'unbound',
          lineId: line.id,
          lineIndex: i,
          characterId: char.id,
          message: `角色「${char.name}」未选音色`,
        });
      } else {
        const voice = voiceById.get(char.voiceId);
        const workspaceMismatch =
          Boolean(voice?.workspaceId) && Boolean(currentWorkspace) && voice?.workspaceId !== String(currentWorkspace);
        if (char.voicePreviewOnly || !voice || voice.archivedAt !== null || workspaceMismatch) {
          issues.push({
            kind: 'unavailable',
            lineId: line.id,
            lineIndex: i,
            characterId: char.id,
            message: char.voicePreviewOnly
              ? char.name + ' 的音色仅可试听，请更换可用于整段配音的音色。'
              : `角色「${char.name}」的音色不可用`,
          });
        }
      }
    }

    if (!line.direction?.trim()) {
      issues.push({
        kind: 'delivery',
        lineId: line.id,
        lineIndex: i,
        characterId: line.characterId,
        message: `第 ${i + 1} 句缺少演播指导`,
      });
    }
  }

  for (const seg of detail.segments) {
    if (seg.limit) {
      issues.push({
        kind: 'segment',
        lineIndex: seg.firstPosition - 1,
        lineId: seg.firstLineId,
        characterId: null,
        message: seg.limit.reason,
      });
    }
  }

  if (!issues.length && !detail.canRemixOnly) {
    const pending = detail.speakerReview?.lines.findIndex((r) => !r.confirmed) ?? 0;
    if (pending >= 0) {
      const line = detail.lines[pending];
      issues.push({
        kind: 'speaker',
        lineId: line.id,
        lineIndex: pending,
        characterId: line.characterId,
        message: '第 ' + line.position + ' 句台词归属尚未校对。',
      });
    }
  }
  return {
    ok: issues.length === 0,
    voiceRequests: 0,
    firstIssueLineId: issues[0]?.lineId ?? null,
    issues,
  };
};
