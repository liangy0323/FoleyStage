import { taskStatus } from '@/core/task-status';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type {
  CancelProduceQuoteInput,
  CancelTrialQuoteInput,
  ConfirmEpisodeProduceInput,
  ConfirmEpisodeProduceResult,
  ConfirmSegmentTrialInput,
  ConfirmSegmentTrialResult,
  EpisodeMixSummary,
  EpisodeProduceProgress,
  EpisodeStudioDetail,
  PlanEpisodeProduceInput,
  PlanEpisodeProduceResult,
  PlanSegmentTrialInput,
  PlanSegmentTrialResult,
  ProduceSegmentPlanItem,
  ReadMixAudioInput,
  ReadSegmentAudioInput,
  SegmentRecordingSummary,
  TrialReferenceDisclosure,
} from '@foleystage/shared';
import { transaction } from '@/core/database';
import type { SettingsService } from '@/core/settings-service';
import { SettingsError } from '@/core/settings-validation';
import { WorkError, rootOf } from '@/core/works';
import { normalizeQwenWav, readAudio, sha, SpeechError, storeAudio, waveInfo } from '@/speech/files';
import { NEXT, parseReply, qwenTransport } from '@/speech/qwen';
import type { DecodedStereoPcm, EpisodeProductionService, SpeechConnection, SpeechTransport } from '@/types';
import {
  buildMixPlan,
  decodeAudioToStereo48k,
  MIX_RENDERER_VERSION,
  renderMixPlanToAudio,
} from './episode-mixer';
import { formatLocalDateKey } from './episode-prepare-helpers';

import { MAX_NEXT_REFS, MAX_SEGMENT_ESTIMATED_MS } from './segment-limits';

const ADAPTER_VERSION = 2;
// 编译方式更新会改变 input_hash，仍须拦截同一集同一段尚未收齐的旧请求。
const PENDING_REQUEST_SQL = `SELECT r.id, r.state FROM requests r JOIN quotes q ON q.id = r.quote_id
  WHERE r.state IN ('sending','received','unknown') AND
  (r.input_hash = ? OR (q.work_id = ? AND q.episode_id = ? AND r.segment_id = ?
    AND coalesce(json_extract(r.compiled_input_json, '$.adapterVersion'), 1) < ?))
  LIMIT 1`;
const DEFAULT_QUOTE_TTL_MS = 10 * 60 * 1000;

const MAX_REF_DURATION_MS = 30_000;
const MAX_REF_BYTES = 10 * 1024 * 1024;


const idSchema = z.string().trim().min(1).max(160);

const planTrialSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  segmentId: idSchema,
  forceRerecord: z.boolean().optional().default(false),
});

const confirmTrialSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  quoteId: idSchema,
  approveCost: z.boolean(),
  consentToUpload: z.boolean(),
});

const cancelQuoteSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  quoteId: idSchema,
});

const readAudioSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  requestId: idSchema,
});

const planProduceSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
});

const confirmProduceSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  mode: z.enum(['record_and_mix', 'remix_only']),
  quoteId: idSchema.optional(),
  approveCost: z.boolean().optional().default(false),
  consentToUpload: z.boolean().optional().default(false),
});

const readMixAudioSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  mixRev: z.number().int().positive(),
});

const hashJson = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const detectSupportedMime = (bytes: Buffer, relativePath: string): 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus' | null => {
  const ext = relativePath.toLowerCase().split('.').pop() ?? '';
  if (ext === 'wav' || (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE')) {
    return 'audio/wav';
  }
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'ogg' || ext === 'opus') return 'audio/ogg;codecs=opus';
  return null;
};

/**
 * 查询当前单集已发布剧本各连录段最新可用的兼容录音（同时核验当前角色绑定音色未被替换或解绑）。
 */
export const readSegmentRecordingsMap = (
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  scriptRev: number
): Map<string, SegmentRecordingSummary> => {
  const map = new Map<string, SegmentRecordingSummary>();

  const pickedRows = db
    .prepare(
      `SELECT p.segment_id, r.request_id, r.asset_id, r.duration_ms, coalesce(q.approved_at, 0) AS created_at,
              (coalesce(json_extract(req.compiled_input_json,'$.adapterVersion'),1)<2
               AND json_array_length(req.compiled_input_json,'$.refs')>1) AS legacy_multi
       FROM segment_picks p
       JOIN recordings r ON r.request_id = p.request_id
       JOIN requests req ON req.id = r.request_id
       JOIN quotes q ON q.id = req.quote_id
       WHERE p.work_id = ? AND p.episode_id = ? AND p.script_rev = ?
         AND NOT EXISTS (
           SELECT 1 FROM request_lines rl
           JOIN characters c ON c.work_id = q.work_id AND c.id = rl.character_id
           JOIN request_refs rf ON rf.request_id = rl.request_id AND rf.slot = rl.slot
           WHERE rl.request_id = req.id AND c.voice_id IS NOT rf.voice_id
         )`
    )
    .all(workId, episodeId, scriptRev);

  for (const row of pickedRows) {
    map.set(String(row.segment_id), {
      requestId: String(row.request_id),
      assetId: String(row.asset_id),
      durationMs: Number(row.duration_ms),
      createdAtMs: Number(row.created_at),
        legacyMultiVoice:Boolean(row.legacy_multi),
    });
  }

  const compatRows = db
    .prepare(
      `SELECT ct.segment_id, r.request_id, r.asset_id, r.duration_ms, coalesce(q.approved_at, 0) AS created_at,
              (coalesce(json_extract(req.compiled_input_json,'$.adapterVersion'),1)<2
               AND json_array_length(req.compiled_input_json,'$.refs')>1) AS legacy_multi
       FROM compatible_takes ct
       JOIN recordings r ON r.request_id = ct.request_id
       JOIN requests req ON req.id = r.request_id
       JOIN quotes q ON q.id = req.quote_id
       WHERE ct.work_id = ? AND ct.episode_id = ? AND ct.script_rev = ?
         AND NOT EXISTS (
           SELECT 1 FROM request_lines rl
           JOIN lines prev ON (prev.work_id,prev.episode_id,prev.script_rev,prev.id)=(ct.work_id,ct.episode_id,q.script_rev,rl.line_id)
           JOIN lines curr ON (curr.work_id,curr.episode_id,curr.script_rev,curr.id)=(ct.work_id,ct.episode_id,ct.script_rev,rl.line_id)
           WHERE rl.request_id=req.id AND (prev.intent IS NOT curr.intent OR prev.gap_after_ms IS NOT curr.gap_after_ms)
         )
         AND NOT EXISTS (
           SELECT 1 FROM request_lines rl
           JOIN characters c ON c.work_id = q.work_id AND c.id = rl.character_id
           JOIN request_refs rf ON rf.request_id = rl.request_id AND rf.slot = rl.slot
           WHERE rl.request_id = req.id AND c.voice_id IS NOT rf.voice_id
         )
       ORDER BY coalesce(q.approved_at, 0) DESC, req.rowid DESC`
    )
    .all(workId, episodeId, scriptRev);

  for (const row of compatRows) {
    const segId = String(row.segment_id);
    if (!map.has(segId)) {
      map.set(segId, {
        requestId: String(row.request_id),
        assetId: String(row.asset_id),
        durationMs: Number(row.duration_ms),
        createdAtMs: Number(row.created_at),
        legacyMultiVoice:Boolean(row.legacy_multi),
      });
    }
  }

  return map;
};

/**
 * 查询单集已落盘的全部历史混音母带版本（按版本号降序，与当前角色解绑状态无关）。
 */
export const readEpisodeMixesList = (
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  currentMixRev: number | null
): EpisodeMixSummary[] =>
  db
    .prepare(
      `SELECT rev, script_rev, duration_ms, created_at
       FROM mixes
       WHERE work_id = ? AND episode_id = ?
       ORDER BY rev DESC`
    )
    .all(workId, episodeId)
    .map((row) => ({
      rev: Number(row.rev),
      scriptRev: Number(row.script_rev),
      durationMs: Number(row.duration_ms),
      createdAtMs: Number(row.created_at),
      isCurrent: currentMixRev !== null && Number(row.rev) === currentMixRev,
    }));

/**
 * 核验并解析角色绑定音色对应的合法可上传参考干声（严格区分试听权与上传权，绝不越权上传内置样音）。
 */
const resolveAuthorizedVoiceRef = async (
  db: DatabaseSync,
  root: string,
  workspaceId: string,
  characterName: string,
  voiceId: string
): Promise<
  | {
      ok: true;
      refId: string;
      voiceId: string;
      voiceName: string;
      voiceVersion: string;
      assetId: string;
      sha256: string;
      durationMs: number;
      bytes: number;
      mime: 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus';
      source: 'design' | 'clone' | 'builtin' | 'derived';
      rightsRef: string;
    }
  | {
      ok: false;
      code: 'RIGHTS' | 'REFERENCE';
      message: string;
    }
> => {
  const voiceRow = db
    .prepare(
      `SELECT id, kind, name, version, workspace_id, sample_asset_id, clone_source_id, job_id, rights_ref, archived_at
       FROM voices WHERE id = ? AND id NOT IN (SELECT voice_id FROM voice_cloud_deletions)`
    )
    .get(voiceId);

  if (!voiceRow || voiceRow.archived_at !== null) {
    return { ok: false, code: 'REFERENCE', message: `角色「${characterName}」所选音色已删除或不可用，请重新选声。` };
  }
  const voiceName = String(voiceRow.name);
  const voiceKind = String(voiceRow.kind);
  const voiceWorkspace = voiceRow.workspace_id === null ? null : String(voiceRow.workspace_id);

  if (voiceWorkspace && voiceWorkspace !== workspaceId) {
    return {
      ok: false,
      code: 'RIGHTS',
      message: `角色「${characterName}」的音色「${voiceName}」属于其他百炼业务空间（${voiceWorkspace}），请切回原空间或更换音色。`,
    };
  }

  // 1. 先检查最新参考授权记录：若已被显式撤销，绝不绕过重建
  const latestRef = db
    .prepare(
      `SELECT r.id, r.asset_id, r.duration_ms, r.bytes, r.mime, r.source, r.rights_ref, r.revoked_at,
              a.sha256, a.relative_path
       FROM voice_refs r
       JOIN assets a ON a.id = r.asset_id
       WHERE r.voice_id = ?
       ORDER BY r.rowid DESC LIMIT 1`
    )
    .get(voiceId);

  if (latestRef) {
    if (latestRef.revoked_at !== null) {
      return {
        ok: false,
        code: 'RIGHTS',
        message: `角色「${characterName}」的音色「${voiceName}」参考音频上传授权已撤销，请重新授权或更换音色。`,
      };
    }
    try {
      const bytes = await readAudio(db, root, String(latestRef.asset_id));
      const actualSha = sha(bytes);
      if (actualSha !== String(latestRef.sha256)) {
        return {
          ok: false,
          code: 'REFERENCE',
          message: `角色「${characterName}」的参考音频已损坏，请重新保存音色或更换音色。`,
        };
      }
      if (bytes.length > MAX_REF_BYTES || Number(latestRef.duration_ms) > MAX_REF_DURATION_MS) {
        return {
          ok: false,
          code: 'REFERENCE',
          message: `角色「${characterName}」的参考音频超出千问 Next 限制（须不超过 30 秒且不超过 10 MB）。`,
        };
      }
      return {
        ok: true,
        refId: String(latestRef.id),
        voiceId,
        voiceName,
        voiceVersion: String(voiceRow.version),
        assetId: String(latestRef.asset_id),
        sha256: actualSha,
        durationMs: Number(latestRef.duration_ms),
        bytes: bytes.length,
        mime: String(latestRef.mime) as 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus',
        source: String(latestRef.source) as 'design' | 'clone' | 'builtin' | 'derived',
        rightsRef: String(latestRef.rights_ref),
      };
    } catch {
      return {
        ok: false,
        code: 'REFERENCE',
        message: `角色「${characterName}」缺少本地参考音频文件，无法上传至千问 Next。`,
      };
    }
  }

  // 2. 内置声音默认仅具试听权，无显式 voice_refs 授权时严格拦截（禁止把试听样音直接当 Next 上传参考）
  if (voiceKind === 'builtin') {
    return {
      ok: false,
      code: 'RIGHTS',
      message: `角色「${characterName}」绑定的旧版音色「${voiceName}」已停用，请先更换为个人设计或克隆音色后再试制。`,
    };
  }

  // 3. 历史已保存的个人设计/克隆音色：按需校验本地受管样音并登记合法 voice_refs
  const candidateAssetIds =
    voiceKind === 'cloned'
      ? [voiceRow.sample_asset_id, voiceRow.clone_source_id].filter((id): id is string => Boolean(id))
      : [voiceRow.sample_asset_id].filter((id): id is string => Boolean(id));

  const rightsRef =
    (voiceRow.rights_ref ? String(voiceRow.rights_ref) : '') ||
    (voiceRow.job_id ? `generation_jobs/${String(voiceRow.job_id)}` : '');

  if (!rightsRef) {
    return {
      ok: false,
      code: 'RIGHTS',
      message: `角色「${characterName}」的音色「${voiceName}」缺少有效权利授权记录，无法上传参考音频。`,
    };
  }

  let lastReason = `角色「${characterName}」的音色「${voiceName}」缺少可用的本地参考音频文件。`;
  for (const assetId of candidateAssetIds) {
    const assetRow = db.prepare("SELECT id, sha256, relative_path FROM assets WHERE id = ? AND kind = 'audio'").get(assetId);
    if (!assetRow) continue;
    try {
      const bytes = await readAudio(db, root, String(assetRow.id));
      const mime = detectSupportedMime(bytes, String(assetRow.relative_path));
      if (!mime) {
        lastReason = `角色「${characterName}」的参考音频格式不受千问 Next 支持（需 WAV / MP3 / OGG Opus）。`;
        continue;
      }
      if (bytes.length > MAX_REF_BYTES) {
        lastReason = `角色「${characterName}」的参考音频超过 10 MB 上限，无法上传。`;
        continue;
      }
      let durationMs = 0;
      if (mime === 'audio/wav') {
        durationMs = Math.round(waveInfo(bytes).seconds * 1000);
      } else {
        durationMs = Math.max(1000, Math.round((bytes.length / 16000) * 1000));
      }
      if (durationMs < 1 || durationMs > MAX_REF_DURATION_MS) {
        lastReason = `角色「${characterName}」的参考音频时长为 ${(durationMs / 1000).toFixed(1)} 秒，超出千问 Next 30 秒上限。`;
        continue;
      }
      const refId = `ref-${voiceId}-${randomUUID().slice(0, 8)}`;
      const source = voiceKind === 'cloned' ? 'clone' : 'design';
      db.prepare(
        `INSERT INTO voice_refs(id, voice_id, asset_id, duration_ms, bytes, mime, source, rights_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(refId, voiceId, String(assetRow.id), durationMs, bytes.length, mime, source, rightsRef);

      return {
        ok: true,
        refId,
        voiceId,
        voiceName,
        voiceVersion: String(voiceRow.version),
        assetId: String(assetRow.id),
        sha256: String(assetRow.sha256),
        durationMs,
        bytes: bytes.length,
        mime,
        source,
        rightsRef,
      };
    } catch {
      lastReason = `角色「${characterName}」的本地参考音频不可读取或已损坏。`;
    }
  }

  return { ok: false, code: 'REFERENCE', message: lastReason };
};

/**
 * 按 ai-director.md 与 technical-design.md 第 5.2 节将单个连录段编译为千问 Next 自然语言表演提示词。
 * 严禁塞入内部 ID、本地路径、独立音效或配乐说明。
 */
// 只引用触发者和动作，不把已经录过的原句或独立音效塞进朗读文本。
const actingDirection = (detail: EpisodeStudioDetail, line: EpisodeStudioDetail['lines'][number], last: boolean) => {
  const roleName = (id: string) => detail.work.characters.find(c => c.id === id)?.name;
  const recipients = line.listeners.map(name => roleName(name) ?? name).join('、');
  const triggers = line.triggers.map(t => {
    const prior = detail.lines.find(item => item.id === t.targetLineId);
    const speaker = prior?.characterId ? roleName(prior.characterId) : undefined;
    return t.context || (speaker ? '接住' + speaker + '的话' : t.kind === 'cue' ? '听到动静后接话' : '');
  });
  const instructions = [recipients && '说给' + recipients + '听', ...triggers, line.intent, line.direction,
    !last && line.gapAfterMs ? '说完停顿约' + line.gapAfterMs / 1000 + '秒' : ''];
  return [...new Set(instructions.filter(Boolean))].join('，');
};

export const compileNextSegmentPrompt = (params: {
  sceneContext: string | null;
  sceneDirection: string | null;
  carryIn: string | null;
  sceneSound: string | null;
  roleSlots: ReadonlyArray<{ characterName: string; slot: number }>;
  lines: ReadonlyArray<{ characterName: string; direction: string; body: string }>;
}): string => {
  // Keep stage notes outside spoken text. Only the compiler may assign a reference slot.
  const note = (value?: string|null) => (value??'').replace(/@voice\s*\d+/giu,'')
    .replace(/["“”「」『』‘’《》\r\n]/gu,'').trim().replace(/[。！？]$/u,'');
  const slots = new Map(params.roleSlots.map(item=>[item.characterName,item.slot]));
  const headerParts = [
    '按顺序连贯表演。每次换人严格切换到该行指定的参考音色，不沿用上一人的声线。',
    '仅朗读每处参考编号后引号内的正文一次。方括号内都是无声演播指导，不朗读角色、编号、动作或提示。',
    ...[params.sceneContext,params.carryIn,params.sceneDirection].map(note).filter(Boolean).map(v=>v+'。'),
    params.sceneSound?.trim()? '随段环境与动作声音：'+note(params.sceneSound)+'。':'录制干声，不加环境音、拟音或配乐。'
  ];
  const lineParagraphs = params.lines.map(line => {
    const slot=slots.get(line.characterName);
    if(!slot || slot>MAX_NEXT_REFS) throw new Error('缺少角色的参考音色映射');
    const body=line.body.trim().replace(/@voice(?=\s*\d)/giu,'＠voice').replace(/[\r\n]+/gu,' ');
    return `【${note(line.characterName)} · 演法：${note(line.direction)}】\n@voice${slot} 说：“${body}”`;
  });

  return [headerParts.join(''), ...lineParagraphs].join('\n\n');
};

/**
 * 创建单段试制服务（报价预检、双项授权确认、千问 Next 合成与下载落盘、音频回读）。
 */
export const createEpisodeProductionService = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'speechConnection'>,
  deps: {
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    codec?: import('@/types').SecretCodec;
    speechTransport?: SpeechTransport;
    quoteTtlMs?: number;
  }
): EpisodeProductionService => {
  const transport = deps.speechTransport ?? qwenTransport;
  const quoteTtlMs = deps.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS;
  const activeControllers = new Map<string, AbortController>();
  const activeProduceLocks = new Set<string>();

  /**
   * 执行单个已进入 sending 状态的千问 Next 请求：发包、写 received、下载校验 WAV、落盘与记 ready/segment_picks。
   */
  const persistRecording = async (workId:string, episodeId:string, scriptRev:number, segmentId:string, requestId:string,
    compiled:{lines:Array<{lineId:string;body:string}>}, rawAudio:Buffer, duration?:number) => {
    const root = rootOf(db);
      const wav = normalizeQwenWav(rawAudio, duration);
      const durationMs = Math.max(100, Math.round(waveInfo(wav).seconds * 1000));
      const assetId = await storeAudio(db, root, `projects/recordings/${episodeId}`, wav, 'wav');

      let createdAtMs = Date.now();
      transaction(db, () => {
        const ts = Date.now();
        createdAtMs = ts;
        db.prepare('INSERT INTO recordings(request_id, asset_id, duration_ms) VALUES (?, ?, ?)').run(
          requestId,
          assetId,
          durationMs
        );

        const totalWeight = compiled.lines.reduce((sum, l) => sum + Math.max(1, l.body.trim().length), 0);
        let cursorMs = 0;
        const insMark = db.prepare(
          "INSERT INTO marks(request_id, line_id, start_ms, end_ms, quality) VALUES (?, ?, ?, ?, 'estimated')"
        );
        for (let i = 0; i < compiled.lines.length; i++) {
          const line = compiled.lines[i];
          const remainingLines = compiled.lines.length - i - 1;
          const weight = Math.max(1, line.body.trim().length);
          const rawEnd =
            i === compiled.lines.length - 1
              ? durationMs
              : Math.min(
                  durationMs - remainingLines,
                  Math.max(cursorMs + 1, Math.round(cursorMs + (durationMs * weight) / totalWeight))
                );
          const endMs = Math.max(cursorMs + 1, Math.min(durationMs, rawEnd));
          insMark.run(requestId, line.lineId, cursorMs, endMs);
          cursorMs = Math.min(endMs, durationMs - Math.max(0, remainingLines));
        }

        db.prepare("UPDATE requests SET state = 'ready', remote_receipt='downloaded' WHERE id = ? AND state = 'received'").run(requestId);

        const currentEpRev = Number(
          db.prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ?').get(workId, episodeId)?.script_rev ??
            0
        );
        if (currentEpRev === scriptRev) {
          db.prepare(
            `INSERT INTO segment_picks(work_id, episode_id, script_rev, segment_id, request_id)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(work_id, episode_id, script_rev, segment_id) DO UPDATE SET request_id = excluded.request_id`
          ).run(workId, episodeId, scriptRev, segmentId, requestId);
        }

        db.prepare('UPDATE episodes SET updated_at = ?, last_edited_at = ? WHERE work_id = ? AND id = ?').run(
          ts,
          ts,
          workId,
          episodeId
        );
        db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(ts, workId);
        db.prepare("INSERT OR IGNORE INTO activity(work_id, episode_id, local_day, kind) VALUES (?, ?, ?, 'production')").run(
          workId,
          episodeId,
          formatLocalDateKey(new Date(ts))
        );
      });


    return {requestId,assetId,durationMs,createdAtMs};
  };

  const executeSendingRequest = async (params: {
    onProgress?:(label:string)=>void;
    workId: string;
    episodeId: string;
    scriptRev: number;
    requestId: string;
    segmentId: string;
    speechConfig: SpeechConnection;
    compiled: {
      textPrompt: string;
      format: string;
      sampleRate: number;
      channels: number;
      lines: Array<{ lineId: string; body: string }>;
      refs: Array<{ slot: number; assetId: string; sha256: string; mime: string }>;
    };
    referencesPayload: Array<{ audio_data: string }>;
  }): Promise<
    | {
        ok: true;
        recording: SegmentRecordingSummary;
        providerRequestId: string | null;
      }
    | {
        ok: false;
        state: 'failed' | 'unknown' | 'received';
        code: string;
        message: string;
        providerRequestId: string | null;
      }
  > => {
    const { workId, episodeId, scriptRev, requestId, segmentId, speechConfig, compiled, referencesPayload } = params;
    const ctrl = new AbortController();
    const activeKey = `${workId}:${episodeId}:${requestId}`;
    activeControllers.set(activeKey, ctrl);
    let providerRequestId: string | null = null;

    try {
      const notify=params.onProgress??taskStatus;
      notify('正在合成配音');
      const requestBody = {
        model: NEXT,
        input: {
          // New approved takes use independent seeds. Download recovery never creates a new take.
          seed:createHash('sha256').update(requestId).digest().readUInt32BE(0)>>>1,
          text_prompt: compiled.textPrompt,
          references: referencesPayload,
          format: compiled.format,
          sample_rate: compiled.sampleRate,
          channels: compiled.channels,
        },
      };

      const rawReply = await transport.post(
        speechConfig,
        'SpeechSynthesizer',
        requestBody,
        AbortSignal.any([ctrl.signal, AbortSignal.timeout(180_000)])
      );

      const parsedReply = parseReply('audition', rawReply.status, rawReply.body);
      providerRequestId = parsedReply.requestId;

      if (parsedReply.error) {
        const nextState = parsedReply.error === 'UNKNOWN' ? 'unknown' : 'failed';
        db.prepare(
          `UPDATE requests SET state = ?, provider_request_id = ?, usage_json = ?, remote_receipt = ?
           WHERE id = ? AND state = 'sending'`
        ).run(
          nextState,
          providerRequestId,
          Object.keys(parsedReply.usage).length ? JSON.stringify(parsedReply.usage) : null,
          parsedReply.reason ?? parsedReply.error,
          requestId
        );
        const msg =
          parsedReply.error === 'AUTH'
            ? '百炼语音鉴权失败，请检查 API Key 与业务空间配置。'
            : parsedReply.error === 'LIMIT'
              ? '百炼语音服务触发限流或额度不足，请稍后重试。'
              : parsedReply.error === 'UNKNOWN'
                ? '百炼返回结果不明确，已记录为待核账，请核对账单后再决定是否重录。'
                : '百炼拒绝了本次合成请求，请检查演播文本与参考音频规范。';
        return {
          ok: false,
          state: nextState,
          code: parsedReply.reason ?? parsedReply.error,
          message: msg,
          providerRequestId,
        };
      }

      const expires = parsedReply.expires;
      const until = expires ? (expires > 1e12 ? expires : expires * 1000) : Date.now() + 86400000;
      const sealed = await deps.codec?.encrypt(parsedReply.url!).catch(() => null);
      db.prepare(
        `UPDATE requests SET state = 'received', provider_request_id = ?, usage_json = ?, remote_receipt = ?
         WHERE id = ? AND state = 'sending'`
      ).run(
        providerRequestId,
        Object.keys(parsedReply.usage).length ? JSON.stringify(parsedReply.usage) : null,
        JSON.stringify({ until, sealed: sealed?.toString('base64'), duration: parsedReply.usage.duration }),
        requestId
      );

      let rawAudio: Buffer;
      try {
        notify('正在下载录音');
        rawAudio = await transport.download(
          parsedReply.url!,
          speechConfig.proxyUrl,
          AbortSignal.any([ctrl.signal, AbortSignal.timeout(120_000)])
        );
      } catch {
        return {
          ok: false,
          state: 'received',
          code: 'DOWNLOAD_FAILED',
          message: '云端已完成合成但音频下载中断，已保留回执防止重复扣费，请检查网络后重试。',
          providerRequestId,
        };
      }

      notify('正在校验并保存录音');
      const recording = await persistRecording(workId, episodeId, scriptRev, segmentId, requestId, compiled, rawAudio, parsedReply.usage.duration);
      return {ok: true, recording, providerRequestId};
    } catch {
      const latest = db.prepare('SELECT state FROM requests WHERE id = ?').get(requestId);
      if (latest?.state === 'received') {
        return {ok:false,state:'received',code:'DOWNLOAD_FAILED',message:'音频校验或保存失败，请在导演台处理下载回执。',providerRequestId};
      }
      if (latest?.state === 'sending') {
        db.prepare("UPDATE requests SET state = 'unknown', remote_receipt = 'NETWORK_UNKNOWN' WHERE id = ? AND state = 'sending'").run(
          requestId
        );
      }
      return {
        ok: false,
        state: 'unknown',
        code: 'NETWORK_UNKNOWN',
        message: '网络中断或结果不明，已记为待核账且不会自动重发，请先核对百炼账单。',
        providerRequestId,
      };
    } finally {
      activeControllers.delete(activeKey);
    }
  };

  /**
   * 依据当前已发布剧本的所有兼容段录音与已匹配素材，离线渲染 48 kHz 立体声母带并追加落盘新 mixes 版本。
   */
  const renderAudio = async (detail:EpisodeStudioDetail,scriptRev:number)=>{
    const workId=detail.work.id,episodeId=detail.episode.id;
    const root = rootOf(db);
    const decodedCache = new Map<string, DecodedStereoPcm>();
    const loadDecoded = async (assetId: string): Promise<DecodedStereoPcm> => {
      const cached = decodedCache.get(assetId);
      if (cached) return cached;
      const bytes = await readAudio(db, root, assetId);
      const decoded = await decodeAudioToStereo48k(bytes);
      decodedCache.set(assetId, decoded);
      return decoded;
    };

    const segRecordings = new Map<string, { requestId: string; assetId: string; durationMs: number }>();
    const marksByRequest = new Map<
      string,
      Array<{ lineId: string; startMs: number; endMs: number; quality: 'estimated' | 'aligned' | 'verified' }>
    >();

    for (let idx = 0; idx < detail.segments.length; idx++) {
      const seg = detail.segments[idx];
      if (!seg.recording) {
        throw new WorkError(`第 ${idx + 1} 段缺少可用录音，无法生成整集混音。`);
      }
      segRecordings.set(seg.id, {
        requestId: seg.recording.requestId,
        assetId: seg.recording.assetId,
        durationMs: seg.recording.durationMs,
      });
      const markRows = db
        .prepare('SELECT line_id, start_ms, end_ms, quality FROM marks WHERE request_id = ?')
        .all(seg.recording.requestId)
        .map((r) => ({
          lineId: String(r.line_id),
          startMs: Number(r.start_ms),
          endMs: Number(r.end_ms),
          quality: String(r.quality) as 'estimated' | 'aligned' | 'verified',
        }));
      marksByRequest.set(seg.recording.requestId, markRows);
    }

    const cueAssetDurations = new Map<string, number>();
    for (const cue of detail.soundCues) {
      if (cue.decision === 'matched' && cue.assetId) {
        const clip = await loadDecoded(cue.assetId);
        cueAssetDurations.set(cue.assetId, clip.durationMs);
      }
    }

    const nextMixRev =
      Number(
        db.prepare('SELECT coalesce(max(rev), 0) AS n FROM mixes WHERE work_id = ? AND episode_id = ?').get(workId, episodeId)
          ?.n ?? 0
      ) + 1;

    const plan = buildMixPlan({
      workId,
      episodeId,
      scriptRev,
      mixRev: nextMixRev,
      lines: detail.lines,
      segments: detail.segments,
      soundCues: detail.soundCues,
      segmentRecordings: segRecordings,
      marksByRequest,
      cueAssetDurations,
    });

    const rendered = await renderMixPlanToAudio(plan, loadDecoded);
    return {nextMixRev,plan,rendered};
  };

  const renderAndCommitMix = async (params: {
    workId: string;
    episodeId: string;
    scriptRev: number;
  }): Promise<{ detail: EpisodeStudioDetail; mix: EpisodeMixSummary }> => {
    const { workId, episodeId, scriptRev } = params;
    const detail = await deps.readDetail(workId, episodeId);
    if (!detail || detail.episode.scriptRev !== scriptRev) {
      throw new WorkError('本集剧本在混音前发生了变动，请刷新后重试。');
    }

    const pendingCue = detail.soundCues.find((c) => c.decision === 'pending');
    if (pendingCue) {
      throw new WorkError(`声音安排「${pendingCue.label}」仍待匹配素材，请先匹配素材或选择略过后再混音。`);
    }

    const root = rootOf(db);
    const {nextMixRev,plan,rendered}=await renderAudio(detail,scriptRev);
    const masterAssetId = await storeAudio(db, root, `projects/mixes/${episodeId}`, rendered.masterWav, 'wav');
    const renderPlanJson = JSON.stringify(plan);
    const renderHash = hashJson(plan);

    let createdAtMs = Date.now();
    transaction(db, () => {
      const latestRev = Number(
        db.prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ? AND archived_at IS NULL').get(workId, episodeId)
          ?.script_rev ?? 0
      );
      if (latestRev !== scriptRev) {
        throw new WorkError('本集剧本在混音提交前发生了变动，请重新更新混音。');
      }
      const ts = Date.now();
      createdAtMs = ts;
      db.prepare(
        `INSERT INTO mixes(work_id, episode_id, rev, script_rev, render_plan_json, render_hash, master_asset_id, duration_ms, renderer_version, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        workId,
        episodeId,
        nextMixRev,
        scriptRev,
        renderPlanJson,
        renderHash,
        masterAssetId,
        plan.durationMs,
        MIX_RENDERER_VERSION,
        ts
      );

      db.prepare(
        `UPDATE episodes
         SET mix_rev = ?, updated_at = ?, last_edited_at = ?
         WHERE work_id = ? AND id = ?`
      ).run(nextMixRev, ts, ts, workId, episodeId);
      db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(ts, workId);
      db.prepare("INSERT OR IGNORE INTO activity(work_id, episode_id, local_day, kind) VALUES (?, ?, ?, 'production')").run(
        workId,
        episodeId,
        formatLocalDateKey(new Date(ts))
      );
    });

    const refreshed = await deps.readDetail(workId, episodeId);
    if (!refreshed) throw new WorkError('单集已不存在。');
    return {
      detail: refreshed,
      mix: {
        rev: nextMixRev,
        scriptRev,
        durationMs: plan.durationMs,
        createdAtMs,
        isCurrent: true,
      },
    };
  };

  return {
    stopByWork(workId: string): void {
      for (const [key, ctrl] of activeControllers.entries()) {
        if (key.startsWith(`${workId}:`)) ctrl.abort();
      }
    },

    dispose(): void {
      for (const ctrl of activeControllers.values()) ctrl.abort();
      activeControllers.clear();
    },

    async planSegmentTrial(rawInput: PlanSegmentTrialInput): Promise<PlanSegmentTrialResult> {
      const parsed = planTrialSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'PRECHECK',
          message: parsed.error.issues[0]?.message || '试制参数无效。',
          issues: [parsed.error.issues[0]?.message || '试制参数无效。'],
        };
      }
      const input = parsed.data;
      const detail = await deps.readDetail(input.workId, input.episodeId);
      if (!detail || detail.episode.scriptRev === null) {
        return { ok: false, code: 'STALE', message: '本集尚未准备好剧本。', issues: ['本集尚未准备好剧本。'] };
      }
      if (detail.episode.scriptRev !== input.baseScriptRev) {
        return {
          ok: false,
          code: 'STALE',
          message: '本集剧本已更新，请刷新后重新试制。',
          issues: ['本集剧本已更新，请刷新后重新试制。'],
        };
      }

      const segIndex = detail.segments.findIndex((seg) => seg.id === input.segmentId);
      if (segIndex < 0) {
        return { ok: false, code: 'STALE', message: '未找到要试制的连录段。', issues: ['未找到要试制的连录段。'] };
      }
      const segment = detail.segments[segIndex];
      const lineById = new Map(detail.lines.map((line) => [line.id, line]));
      const segLines = segment.lineIds.map((id) => lineById.get(id)).filter((l): l is NonNullable<typeof l> => Boolean(l));
      if (!segLines.length) {
        return { ok: false, code: 'PRECHECK', message: '本段没有可录制的台词。', issues: ['本段没有可录制的台词。'] };
      }

      // 1. 检查百炼语音配置
      let speechConfig: SpeechConnection;
      try {
        speechConfig = await settings.speechConnection();
      } catch (error) {
        const msg = error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务，请前往设置完成配置。';
        return { ok: false, code: 'CONFIG', message: msg, issues: [msg] };
      }

      // 2. 逐句检查说话人、演播指导、音色绑定
      const charById = new Map(detail.work.characters.map((c) => [c.id, c]));
      const precheckIssues: string[] = [];
      for (const line of segLines) {
        const char = line.characterId ? charById.get(line.characterId) : undefined;
        if (!char) {
          precheckIssues.push(`第 ${line.position} 句尚未确认说话人。`);
        } else if (!char.voiceId) {
          precheckIssues.push(`第 ${line.position} 句的角色「${char.name}」尚未选择音色。`);
        }
        if (!line.direction?.trim()) {
          precheckIssues.push(`第 ${line.position} 句缺少演播指导。`);
        }
      }
      if (precheckIssues.length > 0) {
        return {
          ok: false,
          code: 'PRECHECK',
          message: precheckIssues[0],
          issues: precheckIssues,
        };
      }

      // 3. 检查预估时长上限（千问 Next 非播客上限 120 秒）
      const estimatedMs =
        segment.estimatedMs ?? segLines.reduce((sum, l) => sum + Math.max(1200, l.body.length * 240), 0);
      if (estimatedMs > MAX_SEGMENT_ESTIMATED_MS) {
        const msg = `本段预估时长约 ${Math.round(estimatedMs / 1000)} 秒，超过千问 Next 单次 120 秒上限，请先在合适位置拆段后再试制。`;
        return { ok: false, code: 'LIMIT', message: msg, issues: [msg] };
      }

      // 4. 按首次发声顺序映射参考槽（1..3），检查 3 参考上限与逐条上传权/参考文件有效性
      const root = rootOf(db);
      const voiceSlotMap = new Map<string, number>();
      const roleSlots: Array<{ characterId: string; characterName: string; voiceId: string; slot: number }> = [];
      const refIssues: string[] = [];
      let rightsFailure = false;
      const resolvedRefs: Array<{
        slot: number;
        characterId: string;
        characterName: string;
        refId: string;
        voiceId: string;
        voiceName: string;
        voiceVersion: string;
        assetId: string;
        sha256: string;
        durationMs: number;
        bytes: number;
        mime: 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus';
        source: 'design' | 'clone' | 'builtin' | 'derived';
        rightsRef: string;
      }> = [];

      for (const line of segLines) {
        const char = charById.get(line.characterId!)!;
        const voiceId = char.voiceId!;
        let slot = voiceSlotMap.get(voiceId);
        if (slot === undefined) {
          slot = voiceSlotMap.size + 1;
          if (slot > MAX_NEXT_REFS) {
            const msg = `本段共需 ${slot} 种不同参考音色，超过千问 Next 单次最多 ${MAX_NEXT_REFS} 条参考上限，请先拆段后再试制。`;
            return { ok: false, code: 'LIMIT', message: msg, issues: [msg] };
          }
          voiceSlotMap.set(voiceId, slot);
          const resolved = await resolveAuthorizedVoiceRef(db, root, speechConfig.workspaceId, char.name, voiceId);
          if (!resolved.ok) {
            if (resolved.code === 'RIGHTS') rightsFailure = true;
            refIssues.push(resolved.message);
          } else {
            resolvedRefs.push({
              slot,
              characterId: char.id,
              characterName: char.name,
              ...resolved,
            });
          }
        }
        if (!roleSlots.some((r) => r.characterId === char.id)) {
          roleSlots.push({ characterId: char.id, characterName: char.name, voiceId, slot });
        }
      }

      if (refIssues.length > 0) {
        return {
          ok: false,
          code: rightsFailure ? 'RIGHTS' : 'REFERENCE',
          message: refIssues[0],
          issues: refIssues,
        };
      }

      // 5. 编译千问 Next 自然语言提示词与稳定 inputHash
      const firstScene = detail.scenes.find((s) => s.id === segLines[0].sceneId);
      const textPrompt = compileNextSegmentPrompt({
        sceneContext: [firstScene?.listener && '听众位置：' + firstScene.listener, firstScene?.context, firstScene?.turningPoint && '表演转折：' + firstScene.turningPoint].filter(Boolean).join('。'),
        sceneDirection: firstScene?.direction ?? null,
        carryIn: segment.carryIn,
        sceneSound: segment.sceneSound,
        roleSlots: roleSlots.map((item) => ({ characterName: item.characterName, slot: item.slot })),
        lines: segLines.map((line) => ({
          characterName: charById.get(line.characterId!)!.name,
          direction: actingDirection(detail, line, line === segLines.at(-1)),
          body: line.body,
        })),
      });

      const compiledInput = {
        schemaVersion: 1 as const,
        adapterVersion: ADAPTER_VERSION,
        model: NEXT,
        workspaceId: speechConfig.workspaceId,
        workId: input.workId,
        episodeId: input.episodeId,
        segmentId: segment.id,
        sceneSound: segment.sceneSound,
        format: 'wav' as const,
        sampleRate: 48000,
        channels: 2,
        textPrompt,
        lines: segLines.map((line, idx) => ({
          ordinal: idx + 1,
          lineId: line.id,
          characterId: line.characterId!,
          body: line.body,
          direction: actingDirection(detail, line, line === segLines.at(-1)),
          slot: voiceSlotMap.get(charById.get(line.characterId!)!.voiceId!)!,
        })),
        refs: resolvedRefs.map((r) => ({
          slot: r.slot,
          refId: r.refId,
          voiceId: r.voiceId,
          voiceVersion: r.voiceVersion,
          assetId: r.assetId,
          sha256: r.sha256,
          mime: r.mime,
        })),
      };
      const inputHash = hashJson(compiledInput);

      // 6. 检查是否有同输入在途或待核账请求（防止重复付费）
      const inFlight = db
        .prepare(PENDING_REQUEST_SQL)
        .get(inputHash, input.workId, input.episodeId, segment.id, ADAPTER_VERSION);
      if (inFlight) {
        const msg =
          inFlight.state === 'unknown'
            ? '本段存在结果待核账的合成请求，请先核对百炼账单后再决定是否重录。'
            : '本段已有正在合成或待下载的请求，请勿重复提交。';
        return { ok: false, code: 'IN_FLIGHT', message: msg, issues: [msg] };
      }

      // 7. 检查是否已有兼容可用录音（若未显式要求返录，优先告知可复用）
      const existingRecording = !input.forceRerecord ? segment.recording : null;
      const disclosures: TrialReferenceDisclosure[] = resolvedRefs.map((r) => ({
        slot: r.slot,
        characterId: r.characterId,
        characterName: r.characterName,
        voiceId: r.voiceId,
        voiceName: r.voiceName,
        source: r.source,
        durationMs: r.durationMs,
        bytes: r.bytes,
        rightsRef: r.rightsRef,
      }));

      if (existingRecording) {
        return {
          ok: true,
          quoteId: '',
          requestId: existingRecording.requestId,
          reused: true,
          reusedRecording: existingRecording,
          segmentId: segment.id,
          segmentNumber: segIndex + 1,
          firstPosition: segment.firstPosition,
          lastPosition: segment.lastPosition,
          lineCount: segLines.length,
          sceneSound: segment.sceneSound,
          model: NEXT,
          workspaceId: speechConfig.workspaceId,
          expiresAtMs: Date.now() + quoteTtlMs,
          estimatedMicros: 0,
          references: disclosures,
          compiledPreview: textPrompt,
        };
      }

      // 8. 登记待确认报价 quotes + requests(planned) + request_refs + request_lines（零云端请求）
      const now = Date.now();
      const expiresAtMs = now + quoteTtlMs;
      const quoteId = randomUUID();
      const requestId = randomUUID();
      const manifest = {
        schemaVersion: 1,
        scope: 'segment',
        workId: input.workId,
        episodeId: input.episodeId,
        scriptRev: detail.episode.scriptRev,
        workspaceId: speechConfig.workspaceId,
        quoteId,
        model: NEXT,
        priceVersion: 'qwen-next-v1',
        expiresAtMs,
        estimatedMicros: null,
        reuse: [],
        record: [
          {
            segmentId: segment.id,
            lineIds: segLines.map((l) => l.id),
            inputHash,
            sceneSound: segment.sceneSound,
            refs: disclosures,
          },
        ],
      };
      const manifestHash = hashJson(manifest);

      transaction(db, () => {
        db.prepare(
          `INSERT INTO quotes(id, work_id, episode_id, script_rev, workspace_id, manifest_hash, manifest_json, price_version, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          quoteId,
          input.workId,
          input.episodeId,
          detail.episode.scriptRev!,
          speechConfig.workspaceId,
          manifestHash,
          JSON.stringify(manifest),
          'qwen-next-v1',
          expiresAtMs
        );

        db.prepare(
          `INSERT INTO requests(id, quote_id, ordinal, model, input_hash, segment_id, scene_direction, compiled_input_json, estimated_micros, state)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, NULL, 'planned')`
        ).run(
          requestId,
          quoteId,
          NEXT,
          inputHash,
          segment.id,
          segment.sceneSound,
          JSON.stringify(compiledInput)
        );

        const insRef = db.prepare(
          `INSERT INTO request_refs(request_id, slot, ref_id, voice_id, voice_version, asset_id, sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        for (const r of resolvedRefs) {
          insRef.run(requestId, r.slot, r.refId, r.voiceId, r.voiceVersion, r.assetId, r.sha256);
        }

        const insLine = db.prepare(
          `INSERT INTO request_lines(request_id, line_id, position, character_id, slot)
           VALUES (?, ?, ?, ?, ?)`
        );
        for (let i = 0; i < segLines.length; i++) {
          const line = segLines[i];
          const char = charById.get(line.characterId!)!;
          const slot = voiceSlotMap.get(char.voiceId!)!;
          insLine.run(requestId, line.id, i + 1, char.id, slot);
        }
      });

      return {
        ok: true,
        quoteId,
        requestId,
        reused: false,
        reusedRecording: null,
        segmentId: segment.id,
        segmentNumber: segIndex + 1,
        firstPosition: segment.firstPosition,
        lastPosition: segment.lastPosition,
        lineCount: segLines.length,
        sceneSound: segment.sceneSound,
        model: NEXT,
        workspaceId: speechConfig.workspaceId,
        expiresAtMs,
        estimatedMicros: null,
        references: disclosures,
        compiledPreview: textPrompt,
      };
    },

    cancelTrialQuote(rawInput: CancelTrialQuoteInput): boolean {
      const parsed = cancelQuoteSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const { workId, episodeId, quoteId } = parsed.data;
      return transaction(db, () => {
        const quote = db
          .prepare('SELECT id, approved_at FROM quotes WHERE id = ? AND work_id = ? AND episode_id = ?')
          .get(quoteId, workId, episodeId);
        if (!quote || quote.approved_at !== null) return false;
        db.prepare("UPDATE requests SET state = 'cancelled' WHERE quote_id = ? AND state = 'planned'").run(quoteId);
        return true;
      });
    },

    async confirmSegmentTrial(rawInput: ConfirmSegmentTrialInput): Promise<ConfirmSegmentTrialResult> {
      const parsed = confirmTrialSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { state: 'failed', code: 'INVALID_INPUT', message: '确认参数无效。', providerRequestId: null };
      }
      const { workId, episodeId, quoteId, approveCost, consentToUpload } = parsed.data;
      if (!approveCost || !consentToUpload) {
        return {
          state: 'failed',
          code: 'CONSENT_REQUIRED',
          message: '必须明确勾选计费与参考音频上传授权后才能开始试制。',
          providerRequestId: null,
        };
      }

      let speechConfig: SpeechConnection;
      try {
        speechConfig = await settings.speechConnection();
      } catch (error) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务。',
          providerRequestId: null,
        };
      }

      // 1. 校验报价、时效、版本、空间与参考音频，并在短事务内原子抢占 sending 状态
      const quoteRow = db
        .prepare(
          `SELECT id, work_id, episode_id, script_rev, workspace_id, expires_at, approved_at
           FROM quotes WHERE id = ? AND work_id = ? AND episode_id = ?`
        )
        .get(quoteId, workId, episodeId);

      if (!quoteRow) {
        return { state: 'expired', code: 'NOT_FOUND', message: '未找到对应的试制报价，请重新预览。', providerRequestId: null };
      }
      if (quoteRow.approved_at !== null) {
        return { state: 'failed', code: 'ALREADY_APPROVED', message: '该报价已提交，请勿重复确认。', providerRequestId: null };
      }
      const now = Date.now();
      if (now >= Number(quoteRow.expires_at)) {
        return {
          state: 'expired',
          code: 'QUOTE_EXPIRED',
          message: '试制报价已过期，请重新检查并生成最新试制预览。',
          providerRequestId: null,
        };
      }
      if (String(quoteRow.workspace_id) !== speechConfig.workspaceId) {
        return {
          state: 'expired',
          code: 'WORKSPACE_CHANGED',
          message: '百炼业务空间已切换，请重新生成本段试制报价。',
          providerRequestId: null,
        };
      }

      const reqRow = db
        .prepare('SELECT id, segment_id, compiled_input_json, state FROM requests WHERE quote_id = ? LIMIT 1')
        .get(quoteId);
      if (!reqRow || reqRow.state !== 'planned') {
        return { state: 'expired', code: 'REQUEST_STATE', message: '试制请求已取消或过期，请重新预览。', providerRequestId: null };
      }
      const requestId = String(reqRow.id);
      const segmentId = String(reqRow.segment_id);
      const compiled = JSON.parse(String(reqRow.compiled_input_json)) as {
        adapterVersion:number;
        textPrompt: string;
        format: string;
        sampleRate: number;
        channels: number;
        lines: Array<{ lineId: string; body: string }>;
        refs: Array<{ slot: number; assetId: string; sha256: string; mime: string }>;
      };

      if(compiled.adapterVersion!==ADAPTER_VERSION) return {state:'expired',code:'STALE',message:'试制方案已更新，请重新确认。',providerRequestId:null};
      // 发送瞬间从受管目录读取已授权参考音频并校验摘要（绝不传路径或占位符）
      const root = rootOf(db);
      const referencesPayload: Array<{ audio_data: string }> = [];
      try {
        const sortedRefs = [...compiled.refs].sort((a, b) => a.slot - b.slot);
        for (const r of sortedRefs) {
          const audioBytes = await readAudio(db, root, r.assetId);
          if (sha(audioBytes) !== r.sha256) {
            return {
              state: 'failed',
              code: 'REFERENCE_CHANGED',
              message: '本地参考音频文件已变动或损坏，已中止发送，未产生扣费。',
              providerRequestId: null,
            };
          }
          referencesPayload.push({
            audio_data: `data:${r.mime};base64,${audioBytes.toString('base64')}`,
          });
        }
      } catch (error) {
        return {
          state: 'failed',
          code: 'REFERENCE_MISSING',
          message: error instanceof SpeechError ? error.message : '读取本地参考音频失败，未发起云端请求。',
          providerRequestId: null,
        };
      }

      // 短事务抢占：通过全部 SQLite 触发器 guard_send 与 billing_records 检查
      try {
        transaction(db, () => {
          const ts = Date.now();
          if (ts >= Number(quoteRow.expires_at)) {
            throw new WorkError('试制报价已过期，请重新生成报价。');
          }
          const updatedQuote = db
            .prepare(
              `UPDATE quotes SET approved_at = ?, reference_consent_at = ?
               WHERE id = ? AND approved_at IS NULL AND expires_at > ?`
            )
            .run(ts, ts, quoteId, ts);
          if (updatedQuote.changes !== 1) {
            throw new WorkError('试制报价已失效或已提交，请重新预览。');
          }
          const updatedReq = db
            .prepare("UPDATE requests SET state = 'sending' WHERE id = ? AND state = 'planned'")
            .run(requestId);
          if (updatedReq.changes !== 1) {
            throw new WorkError('试制任务状态异常，请重试。');
          }
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : '试制授权校验未通过，未发起请求。';
        const isExpired = msg.includes('过期') || msg.includes('失效') || msg.includes('变动');
        return {
          state: isExpired ? 'expired' : 'failed',
          code: isExpired ? 'QUOTE_EXPIRED' : 'GUARD_REJECTED',
          message: msg,
          providerRequestId: null,
        };
      }

      const outcome = await executeSendingRequest({
        workId,
        episodeId,
        scriptRev: Number(quoteRow.script_rev),
        requestId,
        segmentId,
        speechConfig,
        compiled,
        referencesPayload,
      });

      if (!outcome.ok) {
        return {
          state: outcome.state,
          code: outcome.code,
          message: outcome.message,
          providerRequestId: outcome.providerRequestId,
        };
      }

      const updatedDetail = await deps.readDetail(workId, episodeId);
      if (!updatedDetail) {
        return { state: 'failed', code: 'NOT_FOUND', message: '单集已不存在。', providerRequestId: outcome.providerRequestId };
      }
      return {
        state: 'ready',
        detail: updatedDetail,
        recording: outcome.recording,
        providerRequestId: outcome.providerRequestId,
      };
    },

    async readSegmentAudio(rawInput: ReadSegmentAudioInput): Promise<Uint8Array> {
      const parsed = readAudioSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError('试制音频查询参数无效。');
      }
      const { workId, episodeId, requestId } = parsed.data;
      const row = db
        .prepare(
          `SELECT rec.asset_id
           FROM recordings rec
           JOIN requests req ON req.id = rec.request_id
           JOIN quotes q ON q.id = req.quote_id
           WHERE rec.request_id = ? AND q.work_id = ? AND q.episode_id = ? AND req.state = 'ready'`
        )
        .get(requestId, workId, episodeId);
      if (!row) {
        throw new WorkError('未找到该段的试制录音文件。');
      }
      const detail=await deps.readDetail(workId,episodeId);
      const seg=detail?.segments.find(item=>item.recording?.requestId===requestId);
      if(detail&&seg&&detail.episode.scriptRev){
        const ids=new Set(seg.lineIds);
        const soundCues=detail.soundCues.filter(c=>c.kind!=='bgm'&&c.decision==='matched'&&ids.has(c.startLineId))
          .map(c=>({...c,endLineId:c.endLineId&&!ids.has(c.endLineId)?seg.lastLineId:c.endLineId,waitBeforeLineId:null}));
        if(soundCues.length){
          const lines=detail.lines.filter(l=>ids.has(l.id)).map((l,i)=>({...l,position:i+1}));
          const { rendered }=await renderAudio({...detail,lines,segments:[{...seg,firstPosition:1,lastPosition:lines.length}],soundCues}, detail.episode.scriptRev);
          return new Uint8Array(rendered.masterWav);
        }
      }
      const bytes = await readAudio(db, rootOf(db), String(row.asset_id));
      return new Uint8Array(bytes);
    },

    async planEpisodeProduce(rawInput: PlanEpisodeProduceInput): Promise<PlanEpisodeProduceResult> {
      const parsed = planProduceSchema.safeParse(rawInput);
      if (!parsed.success) {
        const msg = parsed.error.issues[0]?.message || '整集制作参数无效。';
        return { ok: false, code: 'PRECHECK', message: msg, firstIssueLineId: null, issues: [msg] };
      }
      const { workId, episodeId, baseScriptRev } = parsed.data;
      const detail = await deps.readDetail(workId, episodeId);
      if (!detail || detail.episode.scriptRev === null) {
        return {
          ok: false,
          code: 'STALE',
          message: '本集尚未准备好剧本。',
          firstIssueLineId: null,
          issues: ['本集尚未准备好剧本。'],
        };
      }
      if (detail.episode.scriptRev !== baseScriptRev) {
        return {
          ok: false,
          code: 'STALE',
          message: '本集剧本已更新，请刷新后重新核对范围。',
          firstIssueLineId: null,
          issues: ['本集剧本已更新，请刷新后重新核对范围。'],
        };
      }
      if (!detail.segments.length || !detail.lines.length) {
        return {
          ok: false,
          code: 'PRECHECK',
          message: '当前剧本没有任何台词或连录段。',
          firstIssueLineId: null,
          issues: ['当前剧本没有任何台词或连录段。'],
        };
      }

      // 1. 逐句检查说话人、音色绑定与演播指导
      const charById = new Map(detail.work.characters.map((c) => [c.id, c]));
      const precheckIssues: string[] = [];
      let firstIssueLineId: string | null = null;
      for (const line of detail.lines) {
        const char = line.characterId ? charById.get(line.characterId) : undefined;
        let lineHasIssue = false;
        if (!char) {
          precheckIssues.push(`第 ${line.position} 句尚未确认说话人。`);
          lineHasIssue = true;
        } else if (!char.voiceId) {
          precheckIssues.push(`第 ${line.position} 句的角色「${char.name}」尚未选择音色。`);
          lineHasIssue = true;
        }
        if (!line.direction?.trim()) {
          precheckIssues.push(`第 ${line.position} 句缺少演播指导。`);
          lineHasIssue = true;
        }
        if (lineHasIssue && !firstIssueLineId) firstIssueLineId = line.id;
      }
      if (precheckIssues.length > 0) {
        return {
          ok: false,
          code: 'PRECHECK',
          message: precheckIssues[0],
          firstIssueLineId,
          issues: precheckIssues,
        };
      }

      const blocked=detail.segments.filter(s=>s.limit);
      if(blocked.length){
        const issues=blocked.map(s=>`第 ${s.firstPosition}–${s.lastPosition} 句：${s.limit!.reason}${s.limit!.cuts.length?'，请在段头按建议拆分。':''}`);
        return {ok:false,code:'LIMIT',firstIssueLineId:blocked[0].firstLineId,issues,message:issues[0]};
      }
      const pendingCueLabels = detail.soundCues.filter((c) => c.decision === 'pending'&&!c.autoGenerate).map((c) => c.label);
      const lineById = new Map(detail.lines.map((l) => [l.id, l]));

      // 2. 若所有段均已有当前音色与台词兼容录音，且没有在途录制任务，则直接走纯本地更新混音（零新增人声请求）
      const allHaveCompatibleTake = detail.segments.every((seg) => Boolean(seg.recording));
      if (allHaveCompatibleTake) {
        const reuseSegments: ProduceSegmentPlanItem[] = detail.segments.map((seg, idx) => {
          const segLines = seg.lineIds.map((id) => lineById.get(id)!).filter(Boolean);
          const names = [...new Set(segLines.map((l) => charById.get(l.characterId!)?.name || '待确认'))];
          return {
            segmentId: seg.id,
            segmentNumber: idx + 1,
            firstPosition: seg.firstPosition,
            lastPosition: seg.lastPosition,
            lineCount: segLines.length,
            sceneSound: seg.sceneSound,
            characterNames: names,
            reused: true,
            legacyMultiVoice:seg.recording?.legacyMultiVoice,
            reusedDurationMs: seg.recording?.durationMs ?? null,
          };
        });

        let workspaceId = '';
        try {
          workspaceId = (await settings.speechConnection()).workspaceId;
        } catch {
          // 纯本地更新混音不强依赖百炼空间
        }

        return {
          ok: true,
          mode: 'remix_only',
          quoteId: '',
          model: NEXT,
          workspaceId,
          expiresAtMs: Date.now() + quoteTtlMs,
          estimatedMicros: 0,
          recordSegments: [],
          reuseSegments,
          newLineCount: 0,
          reusedLineCount: detail.lines.length,
          references: [],
          pendingCueLabels,
        };
      }

      // 3. 存在至少一段需要新录：校验百炼配置、每段时长/参考数上限与上传权
      let speechConfig: SpeechConnection;
      try {
        speechConfig = await settings.speechConnection();
      } catch (error) {
        const msg = error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务，请前往设置完成配置。';
        return { ok: false, code: 'CONFIG', message: msg, firstIssueLineId: null, issues: [msg] };
      }

      const root = rootOf(db);
      const resolvedRefCache = new Map<
        string,
        | {
            ok: true;
            refId: string;
            voiceId: string;
            voiceName: string;
            voiceVersion: string;
            assetId: string;
            sha256: string;
            durationMs: number;
            bytes: number;
            mime: 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus';
            source: 'design' | 'clone' | 'builtin' | 'derived';
            rightsRef: string;
          }
        | { ok: false; code: 'RIGHTS' | 'REFERENCE'; message: string }
      >();

      const recordSegments: ProduceSegmentPlanItem[] = [];
      const reuseSegments: ProduceSegmentPlanItem[] = [];
      const plannedJobs: Array<{
        segmentId: string;
        sceneSound: string | null;
        inputHash: string;
        compiledInput: unknown;
        segLines: Array<{ id: string; characterId: string; slot: number }>;
        refs: Array<{
          slot: number;
          characterId: string;
          characterName: string;
          refId: string;
          voiceId: string;
          voiceName: string;
          voiceVersion: string;
          assetId: string;
          sha256: string;
          durationMs: number;
          bytes: number;
          mime: 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus';
          source: 'design' | 'clone' | 'builtin' | 'derived';
          rightsRef: string;
        }>;
      }> = [];
      const uniqueDisclosures = new Map<string, TrialReferenceDisclosure>();
      const refIssues: string[] = [];
      let rightsFailure = false;

      for (let segIndex = 0; segIndex < detail.segments.length; segIndex++) {
        const seg = detail.segments[segIndex];
        const segLines = seg.lineIds.map((id) => lineById.get(id)!).filter(Boolean);
        const names = [...new Set(segLines.map((l) => charById.get(l.characterId!)?.name || '待确认'))];

        // 若该段已有兼容且当前音色一致的录音，直接复用（零重复付费）
        if (seg.recording) {
          reuseSegments.push({
            segmentId: seg.id,
            segmentNumber: segIndex + 1,
            firstPosition: seg.firstPosition,
            lastPosition: seg.lastPosition,
            lineCount: segLines.length,
            sceneSound: seg.sceneSound,
            characterNames: names,
            reused: true,
            legacyMultiVoice:seg.recording?.legacyMultiVoice,
            reusedDurationMs: seg.recording.durationMs,
          });
          continue;
        }

        const estimatedMs =
          seg.estimatedMs ?? segLines.reduce((sum, l) => sum + Math.max(1200, l.body.length * 240), 0);
        if (estimatedMs > MAX_SEGMENT_ESTIMATED_MS) {
          const msg = `第 ${segIndex + 1} 段（第 ${seg.firstPosition}–${seg.lastPosition} 句）预估时长约 ${Math.round(estimatedMs / 1000)} 秒，超过千问 Next 单次 120 秒上限，请先拆段。`;
          return { ok: false, code: 'LIMIT', message: msg, firstIssueLineId: seg.firstLineId, issues: [msg] };
        }

        const voiceSlotMap = new Map<string, number>();
        const roleSlots: Array<{ characterId: string; characterName: string; voiceId: string; slot: number }> = [];
        const segResolvedRefs: Array<{
          slot: number;
          characterId: string;
          characterName: string;
          refId: string;
          voiceId: string;
          voiceName: string;
          voiceVersion: string;
          assetId: string;
          sha256: string;
          durationMs: number;
          bytes: number;
          mime: 'audio/wav' | 'audio/mpeg' | 'audio/ogg;codecs=opus';
          source: 'design' | 'clone' | 'builtin' | 'derived';
          rightsRef: string;
        }> = [];

        for (const line of segLines) {
          const char = charById.get(line.characterId!)!;
          const voiceId = char.voiceId!;
          let slot = voiceSlotMap.get(voiceId);
          if (slot === undefined) {
            slot = voiceSlotMap.size + 1;
            if (slot > MAX_NEXT_REFS) {
              const msg = `第 ${segIndex + 1} 段（第 ${seg.firstPosition}–${seg.lastPosition} 句）超过千问 Next 单次最多 ${MAX_NEXT_REFS} 条参考音色上限，请先拆段。`;
              return { ok: false, code: 'LIMIT', message: msg, firstIssueLineId: seg.firstLineId, issues: [msg] };
            }
            voiceSlotMap.set(voiceId, slot);

            const cacheKey = `${voiceId}`;
            let resolved = resolvedRefCache.get(cacheKey);
            if (!resolved) {
              resolved = await resolveAuthorizedVoiceRef(db, root, speechConfig.workspaceId, char.name, voiceId);
              resolvedRefCache.set(cacheKey, resolved);
            }
            if (!resolved.ok) {
              if (resolved.code === 'RIGHTS') rightsFailure = true;
              if (!refIssues.includes(resolved.message)) refIssues.push(resolved.message);
            } else {
              segResolvedRefs.push({
                slot,
                characterId: char.id,
                characterName: char.name,
                ...resolved,
              });
              if (!uniqueDisclosures.has(voiceId)) {
                uniqueDisclosures.set(voiceId, {
                  slot: uniqueDisclosures.size + 1,
                  characterId: char.id,
                  characterName: char.name,
                  voiceId: resolved.voiceId,
                  voiceName: resolved.voiceName,
                  source: resolved.source,
                  durationMs: resolved.durationMs,
                  bytes: resolved.bytes,
                  rightsRef: resolved.rightsRef,
                });
              }
            }
          }
          if (!roleSlots.some((r) => r.characterId === char.id)) {
            roleSlots.push({ characterId: char.id, characterName: char.name, voiceId, slot });
          }
        }

        if (refIssues.length > 0) continue;

        const firstScene = detail.scenes.find((s) => s.id === segLines[0].sceneId);
        const textPrompt = compileNextSegmentPrompt({
          sceneContext: [firstScene?.listener && '听众位置：' + firstScene.listener, firstScene?.context, firstScene?.turningPoint && '表演转折：' + firstScene.turningPoint].filter(Boolean).join('。'),
          sceneDirection: firstScene?.direction ?? null,
          carryIn: seg.carryIn,
          sceneSound: seg.sceneSound,
          roleSlots: roleSlots.map((item) => ({ characterName: item.characterName, slot: item.slot })),
          lines: segLines.map((line) => ({
            characterName: charById.get(line.characterId!)!.name,
            direction: actingDirection(detail, line, line === segLines.at(-1)),
            body: line.body,
          })),
        });

        const compiledInput = {
          schemaVersion: 1 as const,
          adapterVersion: ADAPTER_VERSION,
          model: NEXT,
          workspaceId: speechConfig.workspaceId,
          workId,
          episodeId,
          segmentId: seg.id,
          sceneSound: seg.sceneSound,
          format: 'wav' as const,
          sampleRate: 48000,
          channels: 2,
          textPrompt,
          lines: segLines.map((line, idx) => ({
            ordinal: idx + 1,
            lineId: line.id,
            characterId: line.characterId!,
            body: line.body,
            direction: actingDirection(detail, line, line === segLines.at(-1)),
            slot: voiceSlotMap.get(charById.get(line.characterId!)!.voiceId!)!,
          })),
          refs: segResolvedRefs.map((r) => ({
            slot: r.slot,
            refId: r.refId,
            voiceId: r.voiceId,
            voiceVersion: r.voiceVersion,
            assetId: r.assetId,
            sha256: r.sha256,
            mime: r.mime,
          })),
        };
        const inputHash = hashJson(compiledInput);

        const inFlight = db
          .prepare(PENDING_REQUEST_SQL)
          .get(inputHash, workId, episodeId, seg.id, ADAPTER_VERSION);
        if (inFlight) {
          const msg =
            inFlight.state === 'unknown'
              ? `第 ${segIndex + 1} 段存在结果待核账的合成请求，请先核对百炼账单后再决定是否重录。`
              : `第 ${segIndex + 1} 段已有正在合成或待下载的请求，请勿重复提交。`;
          return { ok: false, code: 'IN_FLIGHT', message: msg, firstIssueLineId: seg.firstLineId, issues: [msg] };
        }

        recordSegments.push({
          segmentId: seg.id,
          segmentNumber: segIndex + 1,
          firstPosition: seg.firstPosition,
          lastPosition: seg.lastPosition,
          lineCount: segLines.length,
          sceneSound: seg.sceneSound,
          characterNames: names,
          reused: false,
          reusedDurationMs: null,
        });
        plannedJobs.push({
          segmentId: seg.id,
          sceneSound: seg.sceneSound,
          inputHash,
          compiledInput,
          segLines: segLines.map((line) => ({
            id: line.id,
            characterId: line.characterId!,
            slot: voiceSlotMap.get(charById.get(line.characterId!)!.voiceId!)!,
          })),
          refs: segResolvedRefs,
        });
      }

      if (refIssues.length > 0) {
        return {
          ok: false,
          code: rightsFailure ? 'RIGHTS' : 'REFERENCE',
          message: refIssues[0],
          firstIssueLineId: null,
          issues: refIssues,
        };
      }

      const disclosures = [...uniqueDisclosures.values()];
      const now = Date.now();
      const expiresAtMs = now + quoteTtlMs;
      const quoteId = randomUUID();
      const manifest = {
        schemaVersion: 1,
        scope: 'episode',
        workId,
        episodeId,
        scriptRev: detail.episode.scriptRev,
        workspaceId: speechConfig.workspaceId,
        quoteId,
        model: NEXT,
        priceVersion: 'qwen-next-v1',
        expiresAtMs,
        estimatedMicros: null,
        reuse: reuseSegments.map((s) => ({ segmentId: s.segmentId, lineCount: s.lineCount })),
        record: plannedJobs.map((j) => ({
          segmentId: j.segmentId,
          lineIds: j.segLines.map((l) => l.id),
          inputHash: j.inputHash,
          sceneSound: j.sceneSound,
        })),
      };
      const manifestHash = hashJson(manifest);

      transaction(db, () => {
        db.prepare(
          `INSERT INTO quotes(id, work_id, episode_id, script_rev, workspace_id, manifest_hash, manifest_json, price_version, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          quoteId,
          workId,
          episodeId,
          detail.episode.scriptRev!,
          speechConfig.workspaceId,
          manifestHash,
          JSON.stringify(manifest),
          'qwen-next-v1',
          expiresAtMs
        );

        const insReq = db.prepare(
          `INSERT INTO requests(id, quote_id, ordinal, model, input_hash, segment_id, scene_direction, compiled_input_json, estimated_micros, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'planned')`
        );
        const insRef = db.prepare(
          `INSERT INTO request_refs(request_id, slot, ref_id, voice_id, voice_version, asset_id, sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        const insLine = db.prepare(
          `INSERT INTO request_lines(request_id, line_id, position, character_id, slot)
           VALUES (?, ?, ?, ?, ?)`
        );

        for (let i = 0; i < plannedJobs.length; i++) {
          const job = plannedJobs[i];
          const reqId = randomUUID();
          insReq.run(
            reqId,
            quoteId,
            i + 1,
            NEXT,
            job.inputHash,
            job.segmentId,
            job.sceneSound,
            JSON.stringify(job.compiledInput)
          );
          for (const r of job.refs) {
            insRef.run(reqId, r.slot, r.refId, r.voiceId, r.voiceVersion, r.assetId, r.sha256);
          }
          for (let li = 0; li < job.segLines.length; li++) {
            const line = job.segLines[li];
            insLine.run(reqId, line.id, li + 1, line.characterId, line.slot);
          }
        }
      });

      const newLineCount = recordSegments.reduce((sum, s) => sum + s.lineCount, 0);
      const reusedLineCount = reuseSegments.reduce((sum, s) => sum + s.lineCount, 0);

      return {
        ok: true,
        mode: 'record_and_mix',
        quoteId,
        model: NEXT,
        workspaceId: speechConfig.workspaceId,
        expiresAtMs,
        estimatedMicros: null,
        recordSegments,
        reuseSegments,
        newLineCount,
        reusedLineCount,
        references: disclosures,
        pendingCueLabels,
      };
    },

    cancelProduceQuote(rawInput: CancelProduceQuoteInput): boolean {
      const parsed = cancelQuoteSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const { workId, episodeId, quoteId } = parsed.data;
      return transaction(db, () => {
        const quote = db
          .prepare('SELECT id, approved_at FROM quotes WHERE id = ? AND work_id = ? AND episode_id = ?')
          .get(quoteId, workId, episodeId);
        if (!quote || quote.approved_at !== null) return false;
        db.prepare("UPDATE requests SET state = 'cancelled' WHERE quote_id = ? AND state = 'planned'").run(quoteId);
        return true;
      });
    },

    async confirmEpisodeProduce(
      rawInput: ConfirmEpisodeProduceInput,
      report: (event: EpisodeProduceProgress) => void
    ): Promise<ConfirmEpisodeProduceResult> {
      const parsed = confirmProduceSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          state: 'failed',
          code: 'INVALID_INPUT',
          message: parsed.error.issues[0]?.message || '整集制作确认参数无效。',
          completedSegments: 0,
          totalSegments: 0,
          providerRequestId: null,
          detail: null,
        };
      }
      const { workId, episodeId, baseScriptRev, mode, quoteId, approveCost, consentToUpload } = parsed.data;
      const lockKey = `${workId}:${episodeId}`;
      if (activeProduceLocks.has(lockKey)) {
        return {
          state: 'failed',
          code: 'IN_FLIGHT',
          message: '本集正在执行配音或混音，请等待当前任务完成，切勿重复提交。',
          completedSegments: 0,
          totalSegments: 0,
          providerRequestId: null,
          detail: null,
        };
      }

      activeProduceLocks.add(lockKey);
      try {
        const current = await deps.readDetail(workId, episodeId);
        if (!current || current.episode.scriptRev !== baseScriptRev) {
          return {
            state: 'expired',
            code: 'STALE',
            message: '本集剧本已更新，请重新核对制作范围。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }
        const pendingCue = current.soundCues.find((c) => c.decision === 'pending');
        if (pendingCue) {
          return {
            state: 'failed',
            code: 'PENDING_CUES',
            message: `声音安排「${pendingCue.label}」仍待匹配素材，请先匹配或选择略过后再开始制作。`,
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }

        // 路径 A：纯本地更新混音（零新增人声请求）
        if (mode === 'remix_only') {
          if (!current.segments.length || !current.segments.every((seg) => Boolean(seg.recording))) {
            return {
              state: 'expired',
              code: 'REQUIRES_RECORDING',
              message: '已有段落需要重新录制人声，请重新核对制作范围。',
              completedSegments: 0,
              totalSegments: 0,
              providerRequestId: null,
              detail: current,
            };
          }
          report({
            workId,
            episodeId,
            mode: 'remix_only',
            step: 'check',
            stepIndex: 0,
            doneSegments: 0,
            totalSegments: 0,
            doneLines: 0,
            totalLines: 0,
            message: '正在核对可复用录音与声音素材…',
          });
          report({
            workId,
            episodeId,
            mode: 'remix_only',
            step: 'mix',
            stepIndex: 1,
            doneSegments: 0,
            totalSegments: 0,
            doneLines: 0,
            totalLines: 0,
            message: '正在本地合成整集多轨母带…',
          });
          const { detail: refreshed, mix } = await renderAndCommitMix({
            workId,
            episodeId,
            scriptRev: baseScriptRev,
          });
          report({
            workId,
            episodeId,
            mode: 'remix_only',
            step: 'done',
            stepIndex: 2,
            doneSegments: 0,
            totalSegments: 0,
            doneLines: 0,
            totalLines: 0,
          });
          return {
            state: 'ready',
            detail: refreshed,
            mix,
            recordedCount: 0,
            reusedCount: current.segments.length,
          };
        }

        // 路径 B：录制缺失/返录段落并本地混音
        if (!quoteId || !approveCost || !consentToUpload) {
          return {
            state: 'failed',
            code: 'CONSENT_REQUIRED',
            message: '必须明确勾选计费与参考音频上传授权后才能开始整集配音。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }

        let speechConfig: SpeechConnection;
        try {
          speechConfig = await settings.speechConnection();
        } catch (error) {
          return {
            state: 'failed',
            code: 'CONFIG',
            message: error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }

        const quoteRow = db
          .prepare(
            `SELECT id, script_rev, workspace_id, expires_at, approved_at
             FROM quotes WHERE id = ? AND work_id = ? AND episode_id = ?`
          )
          .get(quoteId, workId, episodeId);
        if (!quoteRow) {
          return {
            state: 'expired',
            code: 'NOT_FOUND',
            message: '未找到对应的整集配音报价，请重新核对制作范围。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }
        if (quoteRow.approved_at !== null) {
          return {
            state: 'failed',
            code: 'ALREADY_APPROVED',
            message: '该报价已提交，请勿重复确认。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }
        if (Date.now() >= Number(quoteRow.expires_at)) {
          return {
            state: 'expired',
            code: 'QUOTE_EXPIRED',
            message: '整集配音报价已过期，请重新核对范围后再确认。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }
        if (String(quoteRow.workspace_id) !== speechConfig.workspaceId || Number(quoteRow.script_rev) !== baseScriptRev) {
          return {
            state: 'expired',
            code: 'STALE',
            message: '业务空间或剧本版本已变化，请重新核对制作范围。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }

        const reqRows = db
          .prepare(
            `SELECT id, ordinal, segment_id, compiled_input_json, state
             FROM requests WHERE quote_id = ? ORDER BY ordinal ASC`
          )
          .all(quoteId);
        if (!reqRows.length || reqRows.some((r) => r.state !== 'planned')) {
          return {
            state: 'expired',
            code: 'REQUEST_STATE',
            message: '报价中的录制清单已过期或取消，请重新核对范围。',
            completedSegments: 0,
            totalSegments: 0,
            providerRequestId: null,
            detail: current,
          };
        }

        const totalSegments = reqRows.length;
        const parsedJobs = reqRows.map((row) => ({
          requestId: String(row.id),
          segmentId: String(row.segment_id),
          compiled: JSON.parse(String(row.compiled_input_json)) as {
            adapterVersion:number;
            textPrompt: string;
            format: string;
            sampleRate: number;
            channels: number;
            lines: Array<{ lineId: string; body: string }>;
            refs: Array<{ slot: number; assetId: string; sha256: string; mime: string }>;
          },
        }));
        if(parsedJobs.some(j=>j.compiled.adapterVersion!==ADAPTER_VERSION)) return {
          state:'expired',code:'STALE',message:'配音方案已更新，请重新确认制作范围。',completedSegments:0,totalSegments:0,providerRequestId:null,detail:current};
        const totalLines = parsedJobs.reduce((sum, j) => sum + j.compiled.lines.length, 0);

        report({
          workId,
          episodeId,
          mode: 'record_and_mix',
          step: 'check',
          stepIndex: 0,
          doneSegments: 0,
          totalSegments,
          doneLines: 0,
          totalLines,
          message: '正在校验参考干声与报价授权…',
        });

        // 发送前一次性加载并校验全部涉及的本地参考音频文件
        const root = rootOf(db);
        const refDataUrlCache = new Map<string, string>();
        try {
          for (const job of parsedJobs) {
            for (const r of job.compiled.refs) {
              const cacheKey = `${r.assetId}:${r.sha256}`;
              if (refDataUrlCache.has(cacheKey)) continue;
              const audioBytes = await readAudio(db, root, r.assetId);
              if (sha(audioBytes) !== r.sha256) {
                return {
                  state: 'failed',
                  code: 'REFERENCE_CHANGED',
                  message: '本地参考音频文件已变动或损坏，已中止发送，未产生扣费。',
                  completedSegments: 0,
                  totalSegments,
                  providerRequestId: null,
                  detail: current,
                };
              }
              refDataUrlCache.set(cacheKey, `data:${r.mime};base64,${audioBytes.toString('base64')}`);
            }
          }
        } catch (error) {
          return {
            state: 'failed',
            code: 'REFERENCE_MISSING',
            message: error instanceof SpeechError ? error.message : '读取本地参考音频失败，未发起云端请求。',
            completedSegments: 0,
            totalSegments,
            providerRequestId: null,
            detail: current,
          };
        }

        // 原子写入整集报价授权（确保报价不可重复使用）
        try {
          transaction(db, () => {
            const ts = Date.now();
            if (ts >= Number(quoteRow.expires_at)) {
              throw new WorkError('整集配音报价已过期，请重新生成报价。');
            }
            const res = db
              .prepare(
                `UPDATE quotes SET approved_at = ?, reference_consent_at = ?
                 WHERE id = ? AND approved_at IS NULL AND expires_at > ?`
              )
              .run(ts, ts, quoteId, ts);
            if (res.changes !== 1) {
              throw new WorkError('报价已失效或已被使用，请重新核对。');
            }
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : '整集授权校验失败，未发起请求。';
          return {
            state: 'expired',
            code: 'QUOTE_EXPIRED',
            message: msg,
            completedSegments: 0,
            totalSegments,
            providerRequestId: null,
            detail: current,
          };
        }

        // 逐段顺序发送，确保任意一段失败/断网时已成功段完整留存、剩余未发段标记 cancelled
        let doneSegments = 0;
        let doneLines = 0;

        for (let i = 0; i < parsedJobs.length; i++) {
          const job = parsedJobs[i];
          report({
            workId,
            episodeId,
            mode: 'record_and_mix',
            step: 'record',
            stepIndex: 1,
            doneSegments,
            totalSegments,
            doneLines,
            totalLines,
            message: `正在合成第 ${i + 1} / ${totalSegments} 段新录人声…`,
          });

          try {
            transaction(db, () => {
              const updatedReq = db
                .prepare("UPDATE requests SET state = 'sending' WHERE id = ? AND state = 'planned'")
                .run(job.requestId);
              if (updatedReq.changes !== 1) {
                throw new WorkError('录制段状态异常，已停止后续发送。');
              }
            });
          } catch (error) {
            db.prepare("UPDATE requests SET state = 'cancelled' WHERE quote_id = ? AND state = 'planned'").run(quoteId);
            const refreshed = await deps.readDetail(workId, episodeId);
            return {
              state: doneSegments > 0 ? 'partial' : 'expired',
              code: 'GUARD_REJECTED',
              message: error instanceof Error ? error.message : '本段触发安全拦截，已保留此前成功的录音。',
              completedSegments: doneSegments,
              totalSegments,
              providerRequestId: null,
              detail: refreshed,
            };
          }

          const sortedRefs = [...job.compiled.refs].sort((a, b) => a.slot - b.slot);
          const referencesPayload = sortedRefs.map((r) => ({
            audio_data: refDataUrlCache.get(`${r.assetId}:${r.sha256}`)!,
          }));

          const outcome = await executeSendingRequest({
            onProgress:label=>report({workId,episodeId,mode:'record_and_mix',step:'record',stepIndex:1,
              doneSegments,totalSegments,doneLines,totalLines,message:`第 ${i+1} / ${totalSegments} 段 · ${label}`}),
            workId,
            episodeId,
            scriptRev: baseScriptRev,
            requestId: job.requestId,
            segmentId: job.segmentId,
            speechConfig,
            compiled: job.compiled,
            referencesPayload,
          });

          if (!outcome.ok) {
            // 取消剩余未发请求，保留已成功段与既有历史混音
            db.prepare("UPDATE requests SET state = 'cancelled' WHERE quote_id = ? AND state = 'planned'").run(quoteId);
            const refreshed = await deps.readDetail(workId, episodeId);
            const partialPrefix =
              doneSegments > 0 ? `已完成 ${doneSegments} / ${totalSegments} 段（已保留可复用），后续中止：` : '';
            return {
              state: doneSegments > 0 ? 'partial' : outcome.state === 'unknown' ? 'unknown' : 'failed',
              code: outcome.code,
              message: `${partialPrefix}${outcome.message}`,
              completedSegments: doneSegments,
              totalSegments,
              providerRequestId: outcome.providerRequestId,
              detail: refreshed,
            };
          }

          doneSegments += 1;
          doneLines += job.compiled.lines.length;
        }

        // 所有新录段就绪，开始本地离线混音
        report({
          workId,
          episodeId,
          mode: 'record_and_mix',
          step: 'mix',
          stepIndex: 2,
          doneSegments,
          totalSegments,
          doneLines,
          totalLines,
          message: '人声已全部就绪，正在本地合成整集多轨母带…',
        });

        const { detail: refreshed, mix } = await renderAndCommitMix({
          workId,
          episodeId,
          scriptRev: baseScriptRev,
        });

        report({
          workId,
          episodeId,
          mode: 'record_and_mix',
          step: 'done',
          stepIndex: 3,
          doneSegments,
          totalSegments,
          doneLines,
          totalLines,
        });

        return {
          state: 'ready',
          detail: refreshed,
          mix,
          recordedCount: totalSegments,
          reusedCount: Math.max(0, current.segments.length - totalSegments),
        };
      } catch (error) {
        const refreshed = await deps.readDetail(workId, episodeId).catch(() => null);
        return {
          state: 'failed',
          code: 'PRODUCE_ERROR',
          message: error instanceof Error ? error.message : '整集配音或混音失败，旧版录音已保留。',
          completedSegments: 0,
          totalSegments: 0,
          providerRequestId: null,
          detail: refreshed,
        };
      } finally {
        activeProduceLocks.delete(lockKey);
      }
    },

    async recover(raw) {
      const common = {workId:idSchema, episodeId:idSchema};
      const input = z.union([
        z.strictObject({...common, action:z.literal('restore'), mixRev:z.int().positive(),baseMixRev:z.int().positive(),baseScriptRev:z.int().positive()}),
        z.strictObject({...common, action:z.enum(['download','acknowledge']), requestId:idSchema})
      ]).parse(raw);
      const {workId,episodeId} = input;
      if (input.action === 'restore') {
        const target = db.prepare(`SELECT m.script_rev, m.master_asset_id FROM mixes m
          JOIN scripts s ON s.work_id=m.work_id AND s.episode_id=m.episode_id AND s.rev=m.script_rev
          WHERE m.work_id=? AND m.episode_id=? AND m.rev=? AND s.source_rev=(
            SELECT max(rev) FROM sources WHERE work_id=m.work_id AND episode_id=m.episode_id)`).get(workId,episodeId,input.mixRev);
        if (!target) throw new WorkError('录音与当前原稿不一致，仍可回听。');
        await readAudio(db,rootOf(db),String(target.master_asset_id));
        transaction(db, () => {
          const now = Date.now();
          const result = db.prepare(`UPDATE episodes SET script_rev=?,mix_rev=?,updated_at=?,last_edited_at=?
          WHERE work_id=? AND id=? AND script_rev=? AND mix_rev=? AND archived_at IS NULL`)
          .run(Number(target.script_rev),input.mixRev,now,now,workId,episodeId,input.baseScriptRev,input.baseMixRev);
          if (!result.changes) throw new WorkError('当前版本已变化，请刷新后重试。');
          db.prepare(`INSERT INTO segment_picks(work_id,episode_id,script_rev,segment_id,request_id)
            SELECT work_id,episode_id,?,segment_id,request_id FROM mix_items WHERE work_id=? AND episode_id=? AND mix_rev=?
            ON CONFLICT(work_id,episode_id,script_rev,segment_id) DO UPDATE SET request_id=excluded.request_id`)
            .run(Number(target.script_rev),workId,episodeId,input.mixRev);
          db.prepare('UPDATE works SET updated_at=? WHERE id=?').run(now,workId);
        });
      } else {
        const requestId = input.requestId;
        const key = [workId,episodeId,requestId].join(':');
        if (activeControllers.has(key)) throw new WorkError('正在处理该录音，请稍候。');
        const row = db.prepare(`SELECT r.*, q.script_rev, q.workspace_id FROM requests r JOIN quotes q ON q.id=r.quote_id
          WHERE r.id=? AND q.work_id=? AND q.episode_id=? AND r.state IN ('received','unknown')`).get(requestId,workId,episodeId);
        if (!row) throw new WorkError('回执已处理或不存在。');
        if (input.action === 'acknowledge') {
          db.prepare("UPDATE requests SET state='failed',remote_receipt=? WHERE id=? AND state IN ('received','unknown')")
            .run('USER_CLOSED_'+String(row.state), requestId);
        } else {
          const ctrl = new AbortController();
          activeControllers.set(key,ctrl);
          try {
            const receipt = JSON.parse(String(row.remote_receipt));
            if (row.state!=='received' || !receipt.sealed || !deps.codec || receipt.until <= Date.now()) {
              throw new WorkError('没有有效下载地址，请先核对账单。');
            }
            const config = await settings.speechConnection();
            if (row.workspace_id!==config.workspaceId) throw new WorkError('请切回原百炼业务空间后重试下载。');
            const url = await deps.codec.decrypt(Buffer.from(receipt.sealed,'base64'));
            const audio = await transport.download(url,config.proxyUrl,AbortSignal.any([ctrl.signal,AbortSignal.timeout(120000)]));
            await persistRecording(workId,episodeId,Number(row.script_rev),String(row.segment_id),requestId,
              JSON.parse(String(row.compiled_input_json)),audio,receipt.duration);
          } catch (error) {
            if (error instanceof WorkError) throw error;
            throw new WorkError('下载或保存未完成，旧回执仍保留，未重新合成。');
          } finally { activeControllers.delete(key); }
        }
      }
      const updated = await deps.readDetail(workId, episodeId);
      if (!updated) throw new WorkError('该集已移除。');
      return updated;
    },

    async readMixAudio(rawInput: ReadMixAudioInput): Promise<Uint8Array> {
      const parsed = readMixAudioSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError('混音版本查询参数无效。');
      }
      const { workId, episodeId, mixRev } = parsed.data;
      const row = db
        .prepare('SELECT master_asset_id FROM mixes WHERE work_id = ? AND episode_id = ? AND rev = ?')
        .get(workId, episodeId, mixRev);
      if (!row) {
        throw new WorkError('未找到该版本的整集混音文件。');
      }
      const bytes = await readAudio(db, rootOf(db), String(row.master_asset_id));
      return new Uint8Array(bytes);
    },
  };
};
