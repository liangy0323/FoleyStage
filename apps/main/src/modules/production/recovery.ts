import type { DatabaseSync } from 'node:sqlite';
import type { EpisodeStudioDetail } from '@foleystage/shared';
import { z } from 'zod';
import { logDiagnostic, traceReceipt } from '@/infrastructure/logging';
import { transaction } from '@/infrastructure/database';
import { readAudio } from '@/infrastructure/storage';
import type { SettingsService } from '@/modules/settings';
import { rootOf, WorkError } from '@/modules/works/shared';
import type { SecretCodec, SpeechTransport } from '@/types';
import { Agent, ProxyAgent } from 'undici';
import { downloadArkAudio } from './ark';
import { persistRecording, readSegmentRecordingsMap } from './recordings';
import { idSchema } from './schemas';

/**
 * 恢复历史成片版本、重试已返回下载回执或由用户显式核账关闭未知请求。
 */
export const recoverProductionItem = async (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'speechConnection'> & Partial<Pick<SettingsService, 'recordingConnection'>>,
  deps: {
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    transport: SpeechTransport;
    activeControllers: Map<string, AbortController>;
    arkDispatcher?: import('undici').Dispatcher;
    codec?: SecretCodec;
  },
  raw: unknown
): Promise<EpisodeStudioDetail> => {
  const common = { workId: idSchema, episodeId: idSchema };
  const input = z
    .union([
      z.strictObject({
        ...common,
        action: z.literal('restore'),
        mixRev: z.int().positive(),
        baseMixRev: z.int().positive(),
        baseScriptRev: z.int().positive(),
      }),
      z.strictObject({
        ...common,
        action: z.enum(['adopt', 'discard']),
        requestId: idSchema,
        baseScriptRev: z.int().positive(),
      }),
      z.strictObject({ ...common, action: z.enum(['download', 'acknowledge']), requestId: idSchema }),
    ])
    .parse(raw);

  const { workId, episodeId } = input;
  const started = Date.now();
  const meta = { workId, episodeId, kind: input.action, requestId: 'requestId' in input ? input.requestId : undefined };
  logDiagnostic('production', 'recovery-start', { meta });
  if (input.action === 'adopt' || input.action === 'discard') {
    const { requestId, baseScriptRev } = input;
    if (input.action === 'adopt') {
      const rec = db
        .prepare(
          'SELECT r.asset_id FROM recordings r JOIN requests req ON req.id=r.request_id JOIN quotes q ON q.id=req.quote_id WHERE r.request_id=? AND q.work_id=? AND q.episode_id=?'
        )
        .get(requestId, workId, episodeId);
      if (!rec) throw new WorkError('试制录音不存在。');
      await readAudio(db, rootOf(db), String(rec.asset_id));
    }
    transaction(db, () => {
      const candidates = new Map<string, NonNullable<EpisodeStudioDetail['segments'][number]['candidate']>>();
      readSegmentRecordingsMap(db, workId, episodeId, baseScriptRev, candidates);
      const segment = [...candidates].find(([, item]) => item.requestId === requestId)?.[0];
      if (
        !segment ||
        !db
          .prepare('SELECT 1 FROM episodes WHERE work_id=? AND id=? AND script_rev=? AND archived_at IS NULL')
          .get(workId, episodeId, baseScriptRev)
      )
        throw new WorkError('试制录音或剧本已变更，请刷新后再试。');
      const adopt = input.action === 'adopt';
      db.prepare("UPDATE requests SET trial_choice=? WHERE id=? AND trial_choice='pending'").run(
        adopt ? 'adopted' : 'discarded',
        requestId
      );
      if (adopt)
        db.prepare(
          `INSERT INTO segment_picks(work_id,episode_id,script_rev,segment_id,request_id)
        VALUES (?,?,?,?,?) ON CONFLICT(work_id,episode_id,script_rev,segment_id) DO UPDATE SET request_id=excluded.request_id`
        ).run(workId, episodeId, baseScriptRev, segment, requestId);
    });
  } else if (input.action === 'restore') {
    const target = db
      .prepare(
        `SELECT m.script_rev, m.master_asset_id FROM mixes m
         JOIN scripts s ON s.work_id=m.work_id AND s.episode_id=m.episode_id AND s.rev=m.script_rev
         WHERE m.work_id=? AND m.episode_id=? AND m.rev=? AND s.source_rev=(
           SELECT max(rev) FROM sources WHERE work_id=m.work_id AND episode_id=m.episode_id)`
      )
      .get(workId, episodeId, input.mixRev);
    if (!target) throw new WorkError('录音与当前原稿不一致，仍可回听。');
    await readAudio(db, rootOf(db), String(target.master_asset_id));
    transaction(db, () => {
      const now = Date.now();
      const result = db
        .prepare(
          `UPDATE episodes SET script_rev=?,mix_rev=?,updated_at=?,last_edited_at=?
           WHERE work_id=? AND id=? AND script_rev=? AND mix_rev=? AND archived_at IS NULL`
        )
        .run(
          Number(target.script_rev),
          input.mixRev,
          now,
          now,
          workId,
          episodeId,
          input.baseScriptRev,
          input.baseMixRev
        );
      if (!result.changes) throw new WorkError('当前版本已变化，请刷新后重试。');
      db.prepare(
        `INSERT INTO segment_picks(work_id,episode_id,script_rev,segment_id,request_id)
         SELECT work_id,episode_id,?,segment_id,request_id FROM mix_items WHERE work_id=? AND episode_id=? AND mix_rev=?
         ON CONFLICT(work_id,episode_id,script_rev,segment_id) DO UPDATE SET request_id=excluded.request_id`
      ).run(Number(target.script_rev), workId, episodeId, input.mixRev);
      db.prepare('UPDATE works SET updated_at=? WHERE id=?').run(now, workId);
    });
  } else {
    const requestId = input.requestId;
    const key = [workId, episodeId, requestId].join(':');
    if (deps.activeControllers.has(key)) throw new WorkError('正在处理该录音，请稍候。');
    const row = db
      .prepare(
        `SELECT r.*, q.script_rev, q.workspace_id,q.engine,q.account_scope FROM requests r JOIN quotes q ON q.id=r.quote_id
         WHERE r.id=? AND q.work_id=? AND q.episode_id=? AND r.state IN ('received','unknown')`
      )
      .get(requestId, workId, episodeId);
    if (!row) throw new WorkError('回执已处理或不存在。');
    if (input.action === 'acknowledge') {
      db.prepare(
        "UPDATE requests SET state='failed',remote_receipt=? WHERE id=? AND state IN ('received','unknown')"
      ).run('USER_CLOSED_' + String(row.state), requestId);
      traceReceipt(db, requestId);
    } else {
      const ctrl = new AbortController();
      deps.activeControllers.set(key, ctrl);
      try {
        const receipt = JSON.parse(String(row.remote_receipt));
        if (row.state !== 'received' || !receipt.sealed || !deps.codec || receipt.until <= Date.now()) {
          throw new WorkError('没有有效下载地址，请先核对账单。');
        }
        const url = await deps.codec.decrypt(Buffer.from(receipt.sealed, 'base64'));
        const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(120000)]);
        let audio: Buffer;
        if (row.engine === 'ark') {
          const config = await settings.recordingConnection?.('ark');
          if (config?.engine !== 'ark' || config.accountScope !== row.account_scope)
            throw new WorkError('请切回原火山账号后重试下载。');
          const dispatcher = deps.arkDispatcher ?? (config.proxyUrl ? new ProxyAgent(config.proxyUrl) : new Agent());
          try {
            audio = await downloadArkAudio(url, dispatcher, signal);
          } finally {
            if (!deps.arkDispatcher) await dispatcher.destroy();
          }
        } else {
          const config = await settings.speechConnection();
          if (row.workspace_id !== config.workspaceId) throw new WorkError('请切回原百炼业务空间后重试下载。');
          audio = await deps.transport.download(url, config.proxyUrl, signal);
        }
        await persistRecording(
          db,
          workId,
          episodeId,
          Number(row.script_rev),
          String(row.segment_id),
          requestId,
          JSON.parse(String(row.compiled_input_json)),
          audio,
          receipt.duration
        );
      } catch (error) {
        if (error instanceof WorkError) throw error;
        throw new WorkError('下载或保存未完成，旧回执仍保留，未重新合成。');
      } finally {
        deps.activeControllers.delete(key);
        traceReceipt(db, requestId);
      }
    }
  }
  const updated = await deps.readDetail(workId, episodeId);
  if (!updated) throw new WorkError('该集已移除。');
  logDiagnostic('production', 'recovery-complete', { durationMs: Date.now() - started, meta });
  return updated;
};
