import { CURRENT_MIX_REVISION } from '@/modules/works/shared';
import { RECORDING_POLICIES } from '@/utils/modules/recording-policies';
import type { DatabaseSync } from 'node:sqlite';
import type {
  EpisodeDirectorContext,
  EpisodeDirectorMessage,
  EpisodeLine,
  EpisodePrepareRunSummary,
  EpisodeScene,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStudioDetail,
  WorkDefaultMode,
} from '@foleystage/shared';
import { formatLocalDateKey } from '@/infrastructure/database';
import { logDiagnostic } from '@/infrastructure/logging';
import { productionLogsActive } from '@/infrastructure/logging/production';
import { studioEditTime } from '@/modules/studio-tasks/edit-time';
import { reasonMessage } from '@/modules/director/worker-call';
import {
  describeRecordingFailure,
  fitSegments,
  planBoundaries,
  readEpisodeExportsList,
  readEpisodeMixesList,
  readLatestResumableProductionRun,
  readSegmentRecordingsMap,
} from '@/modules/production';
import { getWorkDetail } from '@/modules/works/repository';
import type { DraftPendingPayload, PublishScriptParams, ScriptSnapshot } from '@/types';
import { saveSpeakerReview, speakerReviewFor } from './speaker-review';

/**
 * 读取指定版本的已发布剧本只读快照。
 */
export const readScriptSnapshotByRev = (
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  scriptRev: number
): ScriptSnapshot | null => {
  const scriptRow = db
    .prepare(
      'SELECT source_rev, book_rev, mode, context_json FROM scripts WHERE work_id = ? AND episode_id = ? AND rev = ? AND published_at IS NOT NULL'
    )
    .get(workId, episodeId, scriptRev);
  if (!scriptRow) return null;

  let context: EpisodeDirectorContext = { schemaVersion: 1, intro: '', sceneNotes: {} };
  if (scriptRow.context_json) {
    try {
      const parsedCtx = JSON.parse(String(scriptRow.context_json));
      context = {
        schemaVersion: 1,
        prepareRunId: typeof parsedCtx.prepareRunId === 'string' ? parsedCtx.prepareRunId : undefined,
        acceptedDirections: Array.isArray(parsedCtx.acceptedDirections)
          ? parsedCtx.acceptedDirections.filter((v: unknown) => typeof v === 'string')
          : undefined,
        intro: typeof parsedCtx.intro === 'string' ? parsedCtx.intro : '',
        ...(parsedCtx.performance && typeof parsedCtx.performance === 'object'
          ? { performance: parsedCtx.performance }
          : {}),
        sceneNotes: parsedCtx.sceneNotes && typeof parsedCtx.sceneNotes === 'object' ? parsedCtx.sceneNotes : {},
      };
    } catch {
      context = { schemaVersion: 1, intro: '', sceneNotes: {} };
    }
  }

  const scenes: EpisodeScene[] = db
    .prepare(
      `SELECT id, listener, context, turning_point, direction
       FROM scenes WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY rowid ASC`
    )
    .all(workId, episodeId, scriptRev)
    .map((row) => ({
      id: String(row.id),
      listener: row.listener === null ? null : String(row.listener),
      context: row.context === null ? null : String(row.context),
      turningPoint: row.turning_point === null ? null : String(row.turning_point),
      direction: String(row.direction),
    }));

  const sourcesByLine = new Map<string, EpisodeLine['sources']>();
  for (const row of db
    .prepare(
      `SELECT line_id, ordinal, relation, manuscript_id, start_offset, end_offset
       FROM line_sources WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY ordinal ASC`
    )
    .all(workId, episodeId, scriptRev)) {
    const key = String(row.line_id);
    const bucket = sourcesByLine.get(key) ?? [];
    bucket.push({
      ordinal: Number(row.ordinal),
      relation: String(row.relation) as 'quote' | 'adapt' | 'inferred' | 'added',
      manuscriptId: row.manuscript_id === null ? null : String(row.manuscript_id),
      startOffset: row.start_offset === null ? null : Number(row.start_offset),
      endOffset: row.end_offset === null ? null : Number(row.end_offset),
    });
    sourcesByLine.set(key, bucket);
  }

  const listenersByLine = new Map<string, string[]>();
  for (const row of db
    .prepare(
      `SELECT line_id, character_id
       FROM line_listeners WHERE work_id = ? AND episode_id = ? AND script_rev = ?`
    )
    .all(workId, episodeId, scriptRev)) {
    const key = String(row.line_id);
    const bucket = listenersByLine.get(key) ?? [];
    bucket.push(String(row.character_id));
    listenersByLine.set(key, bucket);
  }

  const triggersByLine = new Map<string, EpisodeLine['triggers']>();
  for (const row of db
    .prepare(
      `SELECT line_id, ordinal, kind, target_line_id, target_cue_id, context
       FROM line_triggers WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY ordinal ASC`
    )
    .all(workId, episodeId, scriptRev)) {
    const key = String(row.line_id);
    const bucket = triggersByLine.get(key) ?? [];
    bucket.push({
      ordinal: Number(row.ordinal),
      kind: String(row.kind) as 'line' | 'cue' | 'event',
      targetLineId: row.target_line_id === null ? null : String(row.target_line_id),
      targetCueId: row.target_cue_id === null ? null : String(row.target_cue_id),
      context: row.context === null ? null : String(row.context),
    });
    triggersByLine.set(key, bucket);
  }

  const lines: EpisodeLine[] = db
    .prepare(
      `SELECT id, position, scene_id, character_id, body, public_name, expression, intent,
              unresolved_name, attribution_evidence, direction, gap_after_ms, manual_fields
       FROM lines WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY position ASC`
    )
    .all(workId, episodeId, scriptRev)
    .map((row) => {
      const lineId = String(row.id);
      return {
        id: lineId,
        position: Number(row.position),
        sceneId: String(row.scene_id),
        characterId: row.character_id === null ? null : String(row.character_id),
        body: String(row.body),
        publicName: row.public_name === null ? null : String(row.public_name),
        expression: row.expression === null ? null : String(row.expression),
        intent: row.intent === null ? null : String(row.intent),
        unresolvedName: row.unresolved_name === null ? null : String(row.unresolved_name),
        attributionEvidence: row.attribution_evidence === null ? null : String(row.attribution_evidence),
        direction: row.direction === null ? null : String(row.direction),
        gapAfterMs: row.gap_after_ms === null ? null : Number(row.gap_after_ms),
        manualFields: JSON.parse(String(row.manual_fields ?? '[]')) as string[],
        listeners: listenersByLine.get(lineId) ?? [],
        triggers: triggersByLine.get(lineId) ?? [],
        sources: sourcesByLine.get(lineId) ?? [],
      };
    });

  const posById = new Map(lines.map((line) => [line.id, line.position]));
  const candidates = new Map<string, NonNullable<EpisodeSegment['recording']>>();
  const recordingsBySeg = readSegmentRecordingsMap(db, workId, episodeId, scriptRev, candidates);
  const segments: EpisodeSegment[] = db
    .prepare(
      `SELECT id, first_line, last_line, reason, carry_in, scene_sound, locked_before, estimated_ms
       FROM segments WHERE work_id = ? AND episode_id = ? AND script_rev = ? ORDER BY rowid ASC`
    )
    .all(workId, episodeId, scriptRev)
    .map((row) => {
      const segId = String(row.id);
      const firstLineId = String(row.first_line);
      const lastLineId = String(row.last_line);
      const firstPosition = posById.get(firstLineId) ?? 1;
      const lastPosition = posById.get(lastLineId) ?? firstPosition;
      const lineIds = lines
        .filter((line) => line.position >= firstPosition && line.position <= lastPosition)
        .map((line) => line.id);
      return {
        id: segId,
        firstLineId,
        lastLineId,
        firstPosition,
        lastPosition,
        lineIds,
        reason: String(row.reason),
        carryIn: row.carry_in === null ? null : String(row.carry_in),
        sceneSound: row.scene_sound === null ? null : String(row.scene_sound),
        lockedBefore: Number(row.locked_before) === 1,
        estimatedMs: row.estimated_ms === null ? null : Number(row.estimated_ms),
        recording: recordingsBySeg.get(segId) ?? null,
        candidate: candidates.get(segId),
      };
    })
    .sort((a, b) => a.firstPosition - b.firstPosition);

  const soundCues: EpisodeSoundCue[] = db
    .prepare(
      `SELECT c.id, c.kind, c.label, c.asset_id, c.start_line, c.end_line,
              c.anchor_kind, c.anchor_ratio, c.offset_ms, c.wait_before_line,
              c.play_mode, c.decision, c.manual_fields, c.gain_db, c.fade_in_ms, c.fade_out_ms,
              (SELECT l.id FROM library_items l WHERE l.asset_id = c.asset_id AND l.removed_at IS NULL LIMIT 1) AS lib_id,
              (SELECT l.name FROM library_items l WHERE l.asset_id = c.asset_id AND l.removed_at IS NULL LIMIT 1) AS lib_name
       FROM sound_cues c
       WHERE c.work_id = ? AND c.episode_id = ? AND c.script_rev = ?
       ORDER BY c.rowid ASC`
    )
    .all(workId, episodeId, scriptRev)
    .map((row) => ({
      id: String(row.id),
      kind: String(row.kind) as 'sfx' | 'ambience' | 'bgm',
      label: String(row.label),
      assetId: row.asset_id === null ? null : String(row.asset_id),
      libraryItemId: row.lib_id === null ? null : String(row.lib_id),
      libraryItemName: row.lib_name === null ? null : String(row.lib_name),
      startLineId: String(row.start_line),
      endLineId: row.end_line === null ? null : String(row.end_line),
      anchorKind: String(row.anchor_kind) as 'start' | 'middle' | 'end',
      anchorRatio: row.anchor_ratio === null ? null : Number(row.anchor_ratio),
      offsetMs: Number(row.offset_ms),
      waitBeforeLineId: row.wait_before_line === null ? null : String(row.wait_before_line),
      playMode: String(row.play_mode) as 'once' | 'loop',
      ...(row.decision === 'pending' &&
      row.kind !== 'bgm' &&
      JSON.parse(String(row.manual_fields)).includes('autoGenerate')
        ? { autoGenerate: true }
        : {}),
      decision: String(row.decision) as 'pending' | 'matched' | 'skipped',
      gainDb: Number(row.gain_db),
      fadeInMs: Number(row.fade_in_ms),
      fadeOutMs: Number(row.fade_out_ms),
    }));

  return {
    sourceRev: Number(scriptRow.source_rev),
    bookRev: Number(scriptRow.book_rev),
    mode: String(scriptRow.mode) as WorkDefaultMode,
    context,
    scenes,
    lines,
    segments,
    soundCues,
  };
};

/**
 * 读取单集导演台完整详情（只读，不修改 updated_at）。
 */
export const readEpisodeDetailInternal = async (
  db: DatabaseSync,
  workId: string,
  episodeId: string
): Promise<EpisodeStudioDetail | null> => {
  const work = await getWorkDetail(db, workId);
  if (!work) return null;

  const epRow = db
    .prepare(
      `SELECT e.id, e.number, e.title, e.mode, e.script_rev, e.mix_rev,
              e.updated_at, e.last_edited_at, e.studio_opened_at,
              ${CURRENT_MIX_REVISION} AS mix_script_rev
       FROM episodes e
       LEFT JOIN mixes m ON m.work_id = e.work_id AND m.episode_id = e.id AND m.rev = e.mix_rev
       WHERE e.work_id = ? AND e.id = ? AND e.archived_at IS NULL`
    )
    .get(workId, episodeId);
  if (!epRow) return null;

  const sourceRow = db
    .prepare(
      `SELECT s.rev, s.manuscript_id, s.start_offset, s.end_offset, m.title AS manuscript_title, m.body
       FROM sources s
       JOIN manuscripts m ON m.work_id = s.work_id AND m.id = s.manuscript_id
       WHERE s.work_id = ? AND s.episode_id = ?
       ORDER BY s.rev DESC LIMIT 1`
    )
    .get(workId, episodeId);

  const rawBody = sourceRow ? String(sourceRow.body) : '';
  const startOffset = sourceRow ? Number(sourceRow.start_offset) : 0;
  const endOffset = sourceRow ? Number(sourceRow.end_offset) : rawBody.length;
  const manuscriptBody = rawBody.slice(startOffset, endOffset);

  const scriptRev = epRow.script_rev === null ? null : Number(epRow.script_rev);
  const mixRev = epRow.mix_rev === null ? null : Number(epRow.mix_rev);
  const mixScriptRev = epRow.mix_script_rev === null ? null : Number(epRow.mix_script_rev);
  const status =
    scriptRev === null ? 'planned' : mixRev === null ? 'draft' : mixScriptRev === scriptRev ? 'ready' : 'changed';

  const snapshot = scriptRev !== null ? readScriptSnapshotByRev(db, workId, episodeId, scriptRev) : null;
  const context = snapshot?.context ?? null;
  const scenes = snapshot?.scenes ?? [];
  const lines = snapshot?.lines ?? [];
  const segments = snapshot?.segments ?? [];
  const soundCues = snapshot?.soundCues ?? [];

  const directorMessages: EpisodeDirectorMessage[] = db
    .prepare(
      `SELECT id, speaker, body, created_at
       FROM conversation
       WHERE work_id = ? AND episode_id = ? AND scope = 'director'
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(workId, episodeId)
    .map((row) => ({
      id: String(row.id),
      speaker: String(row.speaker) as 'author' | 'assistant',
      body: String(row.body),
      createdAtMs: Number(row.created_at),
    }));

  let pendingPrepareRun: EpisodePrepareRunSummary | null = null;
  if (scriptRev === null) {
    const runRow = db
      .prepare(
        `SELECT id, attempt, state, reason_code, updated_at
         FROM ai_runs
         WHERE work_id = ? AND episode_id = ? AND kind = 'prepare' AND state IN ('running','paused','failed')
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(workId, episodeId);
    if (runRow) {
      const runId = String(runRow.id);
      const draftRow = db
        .prepare('SELECT pending_json FROM episode_drafts WHERE work_id = ? AND episode_id = ?')
        .get(workId, episodeId);
      let completedChunks = Number(
        db.prepare("SELECT count(*) AS n FROM ai_steps WHERE run_id = ? AND kind = 'checkpoint'").get(runId)?.n ?? 0
      );
      let totalChunks: number | null = null;
      if (draftRow?.pending_json) {
        try {
          const parsedDraft = JSON.parse(String(draftRow.pending_json)) as Partial<DraftPendingPayload>;
          if (parsedDraft.runId === runId && typeof parsedDraft.totalChunks === 'number') {
            totalChunks = parsedDraft.totalChunks;
            completedChunks = Object.keys(parsedDraft.chunks ?? {}).length;
          }
        } catch {
          /* 忽略旧草稿格式 */
        }
      }
      const reasonCode = runRow.reason_code === null ? null : String(runRow.reason_code);
      const validation =
        reasonCode === 'INVALID_OUTPUT'
          ? db
              .prepare(
                `SELECT json_extract(context_meta_json, '$.validation') AS message
          FROM ai_steps WHERE run_id = ? AND attempt = ? AND error_code = 'INVALID_OUTPUT'
          AND json_valid(context_meta_json) ORDER BY step_no DESC LIMIT 1`
              )
              .get(runId, Number(runRow.attempt))?.message
          : null;
      pendingPrepareRun = {
        operationId: runId,
        attempt: Number(runRow.attempt),
        state: String(runRow.state) as 'running' | 'paused' | 'failed',
        reasonCode,
        message: typeof validation === 'string' ? validation : reasonMessage(reasonCode),
        completedChunks,
        totalChunks,
        updatedAtMs: Number(runRow.updated_at),
      };
    }
  }

  const mixes = readEpisodeMixesList(db, workId, episodeId, mixRev);
  const exportsList = readEpisodeExportsList(db, workId, episodeId);
  const charById = new Map(work.characters.map((c) => [c.id, c]));
  const voices = new Map(work.characters.map((c) => [c.id, c.voiceId]));
  for (const seg of segments) {
    const check = planBoundaries(
      lines.slice(seg.firstPosition - 1, seg.lastPosition),
      voices,
      RECORDING_POLICIES[work.speechEngine]
    );
    if (check.reason) seg.limit = { reason: check.reason, cuts: check.cuts };
  }
  const allLinesReady =
    lines.length > 0 &&
    lines.every((line) => {
      const ch = line.characterId ? charById.get(line.characterId) : undefined;
      return Boolean(ch && ch.voiceId && line.direction?.trim());
    });
  const canRemixOnly =
    scriptRev !== null &&
    (mixRev === null || mixScriptRev !== scriptRev) &&
    segments.length > 0 &&
    allLinesReady &&
    segments.every((seg) => Boolean(seg.recording));

  return {
    work,
    manuscriptStart: startOffset,
    speakerReview: scriptRev ? speakerReviewFor(db, workId, episodeId, scriptRev, lines) : undefined,
    episode: {
      id: String(epRow.id),
      index: Number(epRow.number),
      title: String(epRow.title),
      mode: String(epRow.mode ?? work.defaultMode) as WorkDefaultMode,
      scriptRev,
      mixRev,
      status,
      updatedAtMs: Number(epRow.updated_at),
      lastEditedAtMs: epRow.last_edited_at === null ? null : Number(epRow.last_edited_at),
      studioOpenedAtMs: epRow.studio_opened_at === null ? null : Number(epRow.studio_opened_at),
      manuscriptId: sourceRow ? String(sourceRow.manuscript_id) : null,
      manuscriptTitle: sourceRow ? String(sourceRow.manuscript_title) : String(epRow.title),
      manuscriptBody,
      sourceRev: sourceRow ? Number(sourceRow.rev) : null,
      charCount: manuscriptBody.length,
    },
    context,
    scenes,
    lines,
    segments,
    soundCues,
    directorMessages,
    pendingPrepareRun,
    recovery: db
      .prepare(
        `SELECT r.id, r.provider_request_id, r.state, r.remote_receipt, r.segment_id,
          r.started_at, r.failure_stage, r.error_code, q.script_rev, q.approved_at, s.first_pos, s.last_pos,
          (q.engine='ark' OR q.workspace_id = (SELECT workspace_id FROM preferences WHERE id=1)) AS same_workspace,
          (SELECT count(*) FROM segment_ranges x WHERE x.work_id=q.work_id AND x.episode_id=q.episode_id
            AND x.script_rev=q.script_rev AND x.first_pos<=s.first_pos) AS segment_number
         FROM requests r JOIN quotes q ON q.id=r.quote_id
         JOIN segment_ranges s ON s.work_id=q.work_id AND s.episode_id=q.episode_id
           AND s.script_rev=q.script_rev AND s.id=r.segment_id
         WHERE q.work_id=? AND q.episode_id=? AND r.state IN ('received','unknown')
         ORDER BY q.script_rev DESC, s.first_pos, r.rowid`
      )
      .all(workId, episodeId)
      .map((row) => {
        let reason: string | null = null;
        if (row.state === 'received') {
          try {
            const receipt = JSON.parse(String(row.remote_receipt));
            if (!row.same_workspace) reason = '请切回原百炼业务空间后重试下载';
            else if (!receipt.sealed) reason = '未保存可恢复的下载地址';
            else if (!(receipt.until > Date.now())) reason = '下载地址已过期';
          } catch {
            reason = '下载回执不可用';
          }
        } else if (/^[A-Z0-9_]{1,64}$/.test(String(row.remote_receipt))) {
          reason = String(row.remote_receipt);
        }
        return {
          requestId: String(row.id),
          providerId: row.provider_request_id ? String(row.provider_request_id) : null,
          segment: String(row.segment_id),
          scriptRev: Number(row.script_rev),
          segmentNumber: Number(row.segment_number),
          firstPosition: Number(row.first_pos),
          lastPosition: Number(row.last_pos),
          startedAtMs: row.started_at == null ? null : Number(row.started_at),
          failureDetail: describeRecordingFailure(row.failure_stage, row.error_code),
          approvedAtMs: row.approved_at == null ? null : Number(row.approved_at),
          state: row.state === 'received' ? 'received' : 'unknown',
          downloadable: row.state === 'received' && !reason,
          reason,
        };
      }),
    mixes,
    exports: exportsList,
    canRemixOnly,
    activeProductionJob: readLatestResumableProductionRun(db, workId, episodeId),
  };
};

/**
 * 校验并写入单集新版本剧本（append-only，严格遵守 schema.sql 全部触发器约束）。
 */
export const insertPublishedScriptInTx = (db: DatabaseSync, params: PublishScriptParams): number => {
  const now = Date.now();
  const nextRev =
    Number(
      db
        .prepare('SELECT coalesce(max(rev), 0) AS n FROM scripts WHERE work_id = ? AND episode_id = ?')
        .get(params.workId, params.episodeId)?.n ?? 0
    ) + 1;

  db.prepare(
    `INSERT INTO scripts(work_id, episode_id, rev, source_rev, book_rev, mode, context_json, published_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
  ).run(
    params.workId,
    params.episodeId,
    nextRev,
    params.sourceRev,
    params.bookRev,
    params.mode,
    JSON.stringify(params.context),
    now
  );

  const insertScene = db.prepare(
    `INSERT INTO scenes(work_id, episode_id, script_rev, id, listener, context, turning_point, direction)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const scene of params.scenes) {
    insertScene.run(
      params.workId,
      params.episodeId,
      nextRev,
      scene.id,
      scene.listener,
      scene.context,
      scene.turningPoint,
      scene.direction
    );
  }

  const insertLine = db.prepare(
    `INSERT INTO lines(
       work_id, episode_id, script_rev, id, position, character_id, body,
       public_name, expression, intent, unresolved_name, attribution_evidence,
       scene_id, direction, gap_after_ms, manual_fields
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertSource = db.prepare(
    `INSERT INTO line_sources(work_id, episode_id, script_rev, line_id, ordinal, relation, manuscript_id, start_offset, end_offset)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertListener = db.prepare(
    `INSERT OR IGNORE INTO line_listeners(work_id, episode_id, script_rev, line_id, character_id)
     VALUES (?, ?, ?, ?, ?)`
  );

  for (const line of params.lines) {
    insertLine.run(
      params.workId,
      params.episodeId,
      nextRev,
      line.id,
      line.position,
      line.characterId,
      line.body,
      line.publicName,
      line.expression,
      line.intent,
      line.unresolvedName,
      line.attributionEvidence,
      line.sceneId,
      line.direction,
      line.gapAfterMs,
      JSON.stringify(line.manualFields)
    );
    const sources =
      line.sources.length > 0
        ? line.sources
        : [{ ordinal: 1, relation: 'added' as const, manuscriptId: null, startOffset: null, endOffset: null }];
    for (const src of sources) {
      insertSource.run(
        params.workId,
        params.episodeId,
        nextRev,
        line.id,
        src.ordinal,
        src.relation,
        src.manuscriptId,
        src.startOffset,
        src.endOffset
      );
    }
    for (const listenerCharId of line.listeners) {
      insertListener.run(params.workId, params.episodeId, nextRev, line.id, listenerCharId);
    }
  }

  const insertSegment = db.prepare(
    `INSERT INTO segments(work_id, episode_id, script_rev, id, first_line, last_line, reason, carry_in, scene_sound, locked_before, estimated_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const productionSegments = params.fitLimits
    ? fitSegments(
        params.segments,
        params.lines,
        new Map(
          db
            .prepare('SELECT id, voice_id FROM characters WHERE work_id=?')
            .all(params.workId)
            .map((row) => [String(row.id), row.voice_id == null ? null : String(row.voice_id)])
        ),
        db.prepare('SELECT speech_engine FROM works WHERE id=?').get(params.workId)?.speech_engine === 'ark'
          ? RECORDING_POLICIES.ark
          : RECORDING_POLICIES.qwen
      )
    : params.segments;
  for (const seg of productionSegments) {
    insertSegment.run(
      params.workId,
      params.episodeId,
      nextRev,
      seg.id,
      seg.firstLineId,
      seg.lastLineId,
      seg.reason,
      seg.carryIn,
      seg.sceneSound,
      seg.lockedBefore ? 1 : 0,
      seg.estimatedMs
    );
  }

  const insertCue = db.prepare(
    `INSERT INTO sound_cues(
       work_id, episode_id, script_rev, id, kind, label, asset_id, start_line, end_line,
       anchor_kind, anchor_ratio, offset_ms, wait_before_line, play_mode, decision,
       gain_db, fade_in_ms, fade_out_ms, manual_fields
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const validCueIds = new Set<string>();
  for (const cue of params.soundCues) {
    insertCue.run(
      params.workId,
      params.episodeId,
      nextRev,
      cue.id,
      cue.kind,
      cue.label,
      cue.assetId,
      cue.startLineId,
      cue.endLineId,
      cue.anchorKind,
      cue.anchorKind === 'middle' ? (cue.anchorRatio ?? 0.5) : null,
      cue.offsetMs,
      cue.waitBeforeLineId,
      cue.playMode,
      cue.decision,
      cue.gainDb,
      cue.fadeInMs,
      cue.fadeOutMs,
      JSON.stringify(cue.autoGenerate && cue.decision === 'pending' ? ['autoGenerate'] : [])
    );
    validCueIds.add(cue.id);
  }

  const posByLineId = new Map(params.lines.map((l) => [l.id, l.position]));
  const insertTrigger = db.prepare(
    `INSERT INTO line_triggers(work_id, episode_id, script_rev, line_id, ordinal, kind, target_line_id, target_cue_id, context)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const line of params.lines) {
    let ordinal = 1;
    for (const trigger of line.triggers) {
      if (trigger.kind === 'line') {
        const targetPos = trigger.targetLineId ? posByLineId.get(trigger.targetLineId) : undefined;
        if (!targetPos || targetPos >= line.position) continue;
        insertTrigger.run(
          params.workId,
          params.episodeId,
          nextRev,
          line.id,
          ordinal++,
          'line',
          trigger.targetLineId,
          null,
          trigger.context
        );
      } else if (trigger.kind === 'cue') {
        if (!trigger.targetCueId || !validCueIds.has(trigger.targetCueId)) continue;
        insertTrigger.run(
          params.workId,
          params.episodeId,
          nextRev,
          line.id,
          ordinal++,
          'cue',
          null,
          trigger.targetCueId,
          trigger.context
        );
      } else if (trigger.kind === 'event' && trigger.context?.trim()) {
        insertTrigger.run(
          params.workId,
          params.episodeId,
          nextRev,
          line.id,
          ordinal++,
          'event',
          null,
          null,
          trigger.context.trim()
        );
      }
    }
  }

  db.prepare('UPDATE scripts SET published_at = ? WHERE work_id = ? AND episode_id = ? AND rev = ?').run(
    now,
    params.workId,
    params.episodeId,
    nextRev
  );
  const previousRev = db
    .prepare('SELECT script_rev FROM episodes WHERE work_id=? AND id=?')
    .get(params.workId, params.episodeId)?.script_rev;
  const review = speakerReviewFor(db, params.workId, params.episodeId, nextRev, params.lines, Number(previousRev));
  saveSpeakerReview(db, params.workId, params.episodeId, nextRev, review.lines);
  if (productionLogsActive()) {
    for (const [index, check] of review.lines.entries()) {
      if (check.confirmed || (!check.changed && check.level === 'clear')) continue;
      const line = params.lines[index];
      logDiagnostic('review', 'flagged', {
        meta: {
          workId: params.workId,
          episodeId: params.episodeId,
          scriptRev: nextRev,
          lineIndex: index + 1,
          lineId: check.lineId,
          rule: check.level,
          characterId: line?.characterId,
          suggestedId: check.suggestedId,
        },
      });
    }
  }
  logDiagnostic('review', 'evaluated', {
    meta: {
      workId: params.workId,
      episodeId: params.episodeId,
      scriptRev: nextRev,
      lineCount: review.lines.length,
      flaggedCount: review.flaggedCount,
      changedCount: review.lines.filter((line) => line.changed).length,
    },
  });
  db.prepare(
    `UPDATE episodes
     SET script_rev = ?, studio_opened_at = coalesce(studio_opened_at, ?), updated_at = ?, last_edited_at = max(coalesce(last_edited_at,0),?)
     WHERE work_id = ? AND id = ?`
  ).run(nextRev, now, now, studioEditTime(now), params.workId, params.episodeId);
  db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(now, params.workId);
  db.prepare('INSERT OR IGNORE INTO activity(work_id, episode_id, local_day, kind) VALUES (?, ?, ?, ?)').run(
    params.workId,
    params.episodeId,
    formatLocalDateKey(new Date(now)),
    params.activityKind ?? 'script'
  );

  return nextRev;
};
