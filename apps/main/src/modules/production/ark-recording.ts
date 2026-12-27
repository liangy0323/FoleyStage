import type { DatabaseSync } from 'node:sqlite';
import type { Dispatcher } from 'undici';
import type { ArkSegmentPlan, PlannedVocalSegmentJob, RecordingConnection, SecretCodec } from '@/types';
import { sendArkRecording } from './ark';
import { recordingUsage } from './usage';
import { logDiagnostic, traceReceipt } from '@/infrastructure/logging';
import { persistRecording } from './recordings';
import { verifySendingRequest } from './request-mapping';

/** 回执先于下载落库。即使下载或落盘失败，也只允许恢复已有音频。 */
export async function executeArkRequest(
  db: DatabaseSync,
  connection: Extract<RecordingConnection, { engine: 'ark' }>,
  plan: ArkSegmentPlan,
  compiled: PlannedVocalSegmentJob['compiledInput'],
  requestId: string,
  scriptRev: number,
  deps: { codec?: SecretCodec; activeControllers: Map<string, AbortController>; arkDispatcher?: Dispatcher }
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const { workId, episodeId, segmentId } = compiled;
  const rejected = verifySendingRequest(db, requestId, { engine: 'ark', body: plan.request }, compiled);
  if (rejected) return rejected;
  const key = [workId, episodeId, requestId].join(':');
  const ctrl = new AbortController();
  deps.activeControllers.set(key, ctrl);
  const start = Date.now();
  let received = 0;
  let saved = 0;
  try {
    db.prepare('UPDATE requests SET started_at=? WHERE id=?').run(start, requestId);
    logDiagnostic('production', 'sending', { meta: { workId, episodeId, requestId, segmentId, engine: 'ark' } });
    const result = await sendArkRecording(
      connection,
      plan,
      async ({ url, durationMs, providerRequestId }) => {
        const sealed = await deps.codec?.encrypt(url).catch(() => null);
        received = Date.now();
        const receipt = JSON.stringify({ sealed: sealed?.toString('base64'), until: received + 86400000 });
        const changed = db
          .prepare(
            `UPDATE requests SET state='received',provider_request_id=?,usage_json=?,remote_receipt=?,wait_ms=?
 WHERE id=? AND state='sending'`
          )
          .run(
            providerRequestId,
            durationMs === null ? null : recordingUsage('ark', { duration_ms: durationMs }),
            receipt,
            received - start,
            requestId
          );
        if (!changed.changes) throw new Error('RECEIPT');
      },
      ctrl.signal,
      deps.arkDispatcher
    );
    if (result.state === 'ready') {
      saved = Date.now();
      try {
        await persistRecording(db, workId, episodeId, scriptRev, segmentId, requestId, compiled, result.audio);
        return { ok: true as const };
      } catch {
        db.prepare("UPDATE requests SET failure_stage='save',error_code='SAVE' WHERE id=? AND state='received'").run(
          requestId
        );
        return { ok: false as const, code: 'SAVE', message: '录音未能保存，请恢复下载。' };
      }
    }
    const { state, code, providerRequestId } = result;
    if (state === 'received' && code === 'DOWNLOAD') {
      db.prepare("UPDATE requests SET failure_stage='download',error_code=? WHERE id=? AND state='received'").run(
        code,
        requestId
      );
      return { ok: false as const, code, message: '火山已返回音频，请恢复下载。' };
    }
    const failed = state === 'failed';
    db.prepare(
      "UPDATE requests SET state=?,provider_request_id=?,failure_stage=?,error_code=? WHERE id=? AND state='sending'"
    ).run(
      failed ? 'failed' : 'unknown',
      providerRequestId,
      state === 'received' ? 'receipt' : 'response',
      code,
      requestId
    );
    return {
      ok: false as const,
      code,
      message: failed ? '火山拒绝请求（' + code + '）。' : '结果待核账，请先核对火山账单。',
    };
  } finally {
    deps.activeControllers.delete(key);
    const end = Date.now();
    db.prepare('UPDATE requests SET finished_at=?,download_ms=?,save_ms=? WHERE id=?').run(
      end,
      received ? (saved || end) - received : null,
      saved ? end - saved : null,
      requestId
    );
    traceReceipt(db, requestId);
  }
}
