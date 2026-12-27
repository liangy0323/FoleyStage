import { logDiagnostic, traceReceipt } from '@/infrastructure/logging';
import { recordingUsage } from './usage';
import { sceneAdapters } from './scene-adapters';
import { verifySendingRequest } from './request-mapping';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeMixSummary, SegmentRecordingSummary, ProductionJobSnapshot } from '@foleystage/shared';
import { normalizeQwenWav, waveInfo } from '@/infrastructure/audio';
import { formatLocalDateKey, transaction } from '@/infrastructure/database';
import { studioEditTime } from '@/modules/studio-tasks/edit-time';
import { taskStatus } from '@/infrastructure/jobs';
import { storeAudio } from '@/infrastructure/storage';
import { isPreConnectNetworkError, parseReply } from '@/modules/voices/qwen';
import { rootOf } from '@/modules/works/shared';
import type { SecretCodec, SpeechConnection, SpeechTransport } from '@/types';

/** 与实际下发使用同一规则，新任务持久化 seed 供导演报告核对。 */
export const recordingSeed = (requestId: string): number =>
  createHash('sha256').update(requestId).digest().readUInt32BE(0) >>> 1;

/**
 * 查询当前单集已发布剧本各连录段最新可用的兼容录音（同时核验当前角色绑定音色未被替换或解绑）。
 */
export const readSegmentRecordingsMap = (
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  scriptRev: number,
  candidates?: Map<string, SegmentRecordingSummary>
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
      legacyMultiVoice: Boolean(row.legacy_multi),
    });
  }

  const compatRows = db
    .prepare(
      `SELECT req.trial_choice, q.script_rev AS source_rev, ct.segment_id, r.request_id, r.asset_id, r.duration_ms, coalesce(q.approved_at, 0) AS created_at,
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
    if (row.trial_choice === 'discarded') continue;
    const pending = row.trial_choice === 'pending';
    if (pending && row.source_rev !== scriptRev) continue;
    const target = pending ? candidates : map;
    if (target && !target.has(segId)) {
      target.set(segId, {
        requestId: String(row.request_id),
        assetId: String(row.asset_id),
        durationMs: Number(row.duration_ms),
        createdAtMs: Number(row.created_at),
        legacyMultiVoice: Boolean(row.legacy_multi),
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
 * 校验并落盘单段录音 WAV，写入 recordings / marks / segment_picks 并置 requests.state = 'ready'。
 */
export const persistRecording = async (
  db: DatabaseSync,
  workId: string,
  episodeId: string,
  scriptRev: number,
  segmentId: string,
  requestId: string,
  compiled: { lines: Array<{ lineId: string; body: string }> },
  rawAudio: Buffer,
  duration?: number
): Promise<SegmentRecordingSummary> => {
  const root = rootOf(db);
  const validating = Date.now();
  const wav = normalizeQwenWav(rawAudio, duration);
  logDiagnostic('production', 'wav-validated', {
    durationMs: Date.now() - validating,
    meta: { workId, episodeId, scriptRev, segmentId, requestId, bytes: wav.length },
  });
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

    db.prepare(
      "UPDATE requests SET state = 'ready', remote_receipt='downloaded' WHERE id = ? AND state = 'received'"
    ).run(requestId);

    const currentEpRev = Number(
      db.prepare('SELECT script_rev FROM episodes WHERE work_id = ? AND id = ?').get(workId, episodeId)?.script_rev ?? 0
    );
    const candidate = db.prepare('SELECT trial_choice FROM requests WHERE id=?').get(requestId);
    if (currentEpRev === scriptRev && candidate?.trial_choice !== 'pending') {
      db.prepare(
        `INSERT INTO segment_picks(work_id, episode_id, script_rev, segment_id, request_id)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(work_id, episode_id, script_rev, segment_id) DO UPDATE SET request_id = excluded.request_id`
      ).run(workId, episodeId, scriptRev, segmentId, requestId);
    }

    db.prepare(
      'UPDATE episodes SET updated_at = ?, last_edited_at = max(coalesce(last_edited_at,0),?) WHERE work_id = ? AND id = ?'
    ).run(ts, studioEditTime(ts), workId, episodeId);
    db.prepare('UPDATE works SET updated_at = ? WHERE id = ?').run(ts, workId);
    db.prepare(
      "INSERT OR IGNORE INTO activity(work_id, episode_id, local_day, kind) VALUES (?, ?, ?, 'production')"
    ).run(workId, episodeId, formatLocalDateKey(new Date(ts)));
  });

  return { requestId, assetId, durationMs, createdAtMs };
};

const failureLabels: Record<string, string> = {
  mapping: '核对配音请求',
  connect: '建立连接',
  headers: '等待响应头',
  body: '读取响应体',
  parse: '校验服务响应',
  receipt: '保存回执',
  download: '下载录音',
  save: '校验与保存录音',
};

const responseLabels: Record<string, string> = {
  INTERNAL_ERROR: '百炼内部错误（InternalError）',
  DATA_INSPECTION_FAILED: '内容审核未通过（DataInspectionFailed）',
  PROVIDER_ERROR: '百炼返回错误，错误码未收录',
  UNEXPECTED_STATUS: '未收到正常的成功响应',
  INVALID_SCHEMA: '响应格式与接口约定不符',
  MISSING_REQUEST_ID: '缺少百炼请求号',
  MISSING_OUTPUT: '未返回合成结果（output）',
};

/** 原请求的失败证据。后续免费续传不改变这次请求的记录。 */
export const describeRecordingFailure = (stage: unknown, code: unknown): string | null => {
  if (typeof stage !== 'string' || !Object.hasOwn(failureLabels, stage)) return null;
  if (typeof code !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(code)) return null;
  if (stage === 'parse') {
    if (code === 'INVALID_RESPONSE') return '校验服务响应 · 旧回执未记录 HTTP 状态和百炼错误码';
    const match = /^HTTP_(\d{3})_([A-Z_]+)$/.exec(code);
    if (match && Object.hasOwn(responseLabels, match[2]!)) {
      return '校验服务响应 · HTTP ' + match[1] + ' · ' + responseLabels[match[2]!];
    }
  }
  return failureLabels[stage] + ' · ' + code;
};

/** 只记录底层错误码，不落库原始异常、请求内容或签名地址。 */
const transportErrorCode = (error: unknown): string | null => {
  let cursor = error;
  for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object'; depth++) {
    const { code, cause } = cursor as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && /^(?:UND_ERR_|ERR_|E)[A-Z0-9_]{2,56}$/.test(code)) return code;
    cursor = cause;
  }
  return null;
};

/**
 * 执行单个已进入 sending 状态的千问 Next 请求：发包、写 received、下载校验 WAV、落盘与记 ready/segment_picks。
 */
export const executeSendingRequest = async (
  db: DatabaseSync,
  transport: SpeechTransport,
  activeControllers: Map<string, AbortController>,
  codec: SecretCodec | undefined,
  params: {
    onProgress?: (
      label: string,
      stage: NonNullable<ProductionJobSnapshot['recording']>['stage'],
      downloadedBytes?: number
    ) => void;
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
  }
): Promise<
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
  let startedAt: number | null = null;
  let headersMs: number | null = null;
  let waitMs: number | null = null;
  let downloadStart: number | null = null;
  let downloadMs: number | null = null;
  let saveStart: number | null = null;
  let stage = 'headers';
  let errorCode: string | null = null;
  // 与整集试验的请求上限一致。下载独立计时，响应体仍受传输层空闲超时保护。
  const responseLimitSeconds = 600;
  const deadline = AbortSignal.timeout(responseLimitSeconds * 1000);

  try {
    const notify = params.onProgress ?? taskStatus;
    notify('正在提交配音请求', 'submitting');
    const requestBody = sceneAdapters.qwen.buildRequest(
      compiled.textPrompt,
      referencesPayload,
      recordingSeed(requestId)
    );
    const rejected = verifySendingRequest(db, requestId, { engine: 'qwen', body: requestBody }, compiled);
    if (rejected) return rejected;

    startedAt = Date.now();
    db.prepare("UPDATE requests SET started_at=? WHERE id=? AND state='sending'").run(startedAt, requestId);
    logDiagnostic('production', 'sending', { meta: { workId, episodeId, requestId, segmentId, engine: 'qwen' } });
    const pendingReply = transport.post(
      speechConfig,
      'SpeechSynthesizer',
      requestBody,
      AbortSignal.any([ctrl.signal, deadline]),
      {
        purpose: 'recording',
        onHeaders: () => {
          headersMs = Math.max(0, Date.now() - startedAt!);
          stage = 'body';
        },
      }
    );

    notify('正在等待千问返回本段音频', 'waiting');
    const rawReply = await pendingReply;
    waitMs = Math.max(0, Date.now() - startedAt);
    stage = 'parse';
    const parsedReply = parseReply('audition', rawReply.status, rawReply.body);
    providerRequestId = parsedReply.requestId;

    if (parsedReply.error) {
      errorCode = parsedReply.diagnostic ?? parsedReply.reason ?? parsedReply.error;
      const nextState = parsedReply.error === 'UNKNOWN' ? 'unknown' : 'failed';
      db.prepare(
        `UPDATE requests SET state = ?, provider_request_id = ?, usage_json = ?, remote_receipt = ?
         WHERE id = ? AND state = 'sending'`
      ).run(
        nextState,
        providerRequestId,
        recordingUsage('qwen', parsedReply.usage),
        parsedReply.reason ?? parsedReply.error,
        requestId
      );
      const msg =
        parsedReply.error === 'AUTH'
          ? '百炼语音鉴权失败，请检查 API Key 与业务空间配置。'
          : parsedReply.error === 'LIMIT'
            ? '百炼语音服务触发限流或额度不足，请稍后重试。'
            : parsedReply.error === 'UNKNOWN'
              ? `${describeRecordingFailure(stage, errorCode) ?? '百炼响应异常'}。结果待核账，不会自动重发。`
              : '百炼拒绝了本次合成请求，请检查演播文本与参考音频规范。';
      return {
        ok: false,
        state: nextState,
        code: parsedReply.reason ?? parsedReply.error,
        message: msg,
        providerRequestId,
      };
    }

    stage = 'receipt';
    const expires = parsedReply.expires;
    const until = expires ? (expires > 1e12 ? expires : expires * 1000) : Date.now() + 86400000;
    const sealed = await codec?.encrypt(parsedReply.url!).catch(() => null);
    db.prepare(
      `UPDATE requests SET state = 'received', provider_request_id = ?, usage_json = ?, remote_receipt = ?
       WHERE id = ? AND state = 'sending'`
    ).run(
      providerRequestId,
      recordingUsage('qwen', parsedReply.usage),
      JSON.stringify({ until, sealed: sealed?.toString('base64'), duration: parsedReply.usage.duration }),
      requestId
    );

    stage = 'download';
    downloadStart = Date.now();
    const downloadDeadline = AbortSignal.timeout(120_000);
    let rawAudio: Buffer;
    try {
      notify('正在下载录音', 'downloading');
      let lastUpdate = 0;
      rawAudio = await transport.download(
        parsedReply.url!,
        speechConfig.proxyUrl,
        AbortSignal.any([ctrl.signal, downloadDeadline]),
        (bytes) => {
          const now = Date.now();
          if (now - lastUpdate < 300) return;
          lastUpdate = now;
          notify('正在下载录音', 'downloading', bytes);
        }
      );
    } catch (error) {
      errorCode = downloadDeadline.aborted ? 'DOWNLOAD_TIMEOUT' : (transportErrorCode(error) ?? 'DOWNLOAD_FAILED');
      return {
        ok: false,
        state: 'received',
        code: 'DOWNLOAD_FAILED',
        message: '云端已完成合成但音频下载中断，已保留回执防止重复扣费，请检查网络后重试。',
        providerRequestId,
      };
    }

    downloadMs = Math.max(0, Date.now() - downloadStart);
    stage = 'save';
    saveStart = Date.now();
    notify('正在校验并保存录音', 'saving', rawAudio.length);
    const recording = await persistRecording(
      db,
      workId,
      episodeId,
      scriptRev,
      segmentId,
      requestId,
      compiled,
      rawAudio,
      parsedReply.usage.duration
    );
    return { ok: true, recording, providerRequestId };
  } catch (error) {
    if (startedAt === null) {
      db.prepare(
        "UPDATE requests SET state='failed',failure_stage='mapping',error_code='REQUEST_MAPPING' WHERE id=? AND state='sending' AND started_at IS NULL"
      ).run(requestId);
      return {
        ok: false,
        state: 'failed',
        code: 'REQUEST_MAPPING',
        providerRequestId: null,
        message: '配音请求构造或校验失败，未发送。请检查本段台词归属与选声。',
      };
    }
    const latest = db.prepare('SELECT state FROM requests WHERE id = ?').get(requestId);
    const timedOut = (stage === 'headers' || stage === 'body') && deadline.aborted;
    errorCode = timedOut ? 'POST_TIMEOUT' : (transportErrorCode(error) ?? (ctrl.signal.aborted ? 'ABORTED' : null));
    if (
      latest?.state === 'sending' &&
      stage === 'headers' &&
      !timedOut &&
      !ctrl.signal.aborted &&
      isPreConnectNetworkError(error)
    ) {
      stage = 'connect';
      errorCode ??= 'CONNECT_FAILED';
      db.prepare(
        "UPDATE requests SET state = 'failed', remote_receipt = 'CONNECT_FAILED' WHERE id = ? AND state = 'sending'"
      ).run(requestId);
      return {
        ok: false,
        state: 'failed',
        code: 'CONNECT_FAILED',
        message: '未能连接百炼，请检查网络或代理设置后重新确认制作。',
        providerRequestId,
      };
    }
    if (latest?.state === 'received') {
      errorCode ??= 'SAVE_FAILED';
      return {
        ok: false,
        state: 'received',
        code: 'DOWNLOAD_FAILED',
        message: '音频校验或保存失败，请在导演台处理下载回执。',
        providerRequestId,
      };
    }
    errorCode ??= 'NETWORK_UNKNOWN';
    if (latest?.state === 'sending') {
      db.prepare(
        "UPDATE requests SET state = 'unknown', remote_receipt = 'NETWORK_UNKNOWN' WHERE id = ? AND state = 'sending'"
      ).run(requestId);
    }
    return {
      ok: false,
      state: 'unknown',
      code: timedOut ? 'POST_TIMEOUT' : 'NETWORK_UNKNOWN',
      message: timedOut
        ? `等待千问响应已达 ${responseLimitSeconds} 秒，结果待核账，不会自动重发。`
        : errorCode === 'UND_ERR_BODY_TIMEOUT'
          ? '读取千问响应时连续 95 秒未收到数据，结果待核账，不会自动重发。'
          : '网络中断或结果不明，已记为待核账且不会自动重发，请先核对百炼账单。',
      providerRequestId,
    };
  } finally {
    activeControllers.delete(activeKey);
    if (startedAt !== null) {
      const end = Date.now();
      db.prepare(
        `UPDATE requests SET finished_at=?, failure_stage=?, error_code=?, wait_ms=?, headers_ms=?, download_ms=?, save_ms=?
         WHERE id=?`
      ).run(
        end,
        errorCode ? stage : null,
        errorCode,
        waitMs ?? Math.max(0, end - startedAt),
        headersMs,
        downloadMs ?? (downloadStart === null ? null : Math.max(0, end - downloadStart)),
        saveStart === null ? null : Math.max(0, end - saveStart),
        requestId
      );
      traceReceipt(db, requestId);
    }
  }
};
