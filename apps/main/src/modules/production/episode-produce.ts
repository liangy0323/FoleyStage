import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CancelProduceQuoteInput,
  ConfirmEpisodeProduceInput,
  ConfirmEpisodeProduceResult,
  EpisodeProduceProgress,
  EpisodeStudioDetail,
  PlanEpisodeProduceInput,
  PlanEpisodeProduceResult,
  ReadMixAudioInput,
} from '@foleystage/shared';
import { sha, SpeechError } from '@/infrastructure/audio';
import { transaction } from '@/infrastructure/database';
import { readAudio } from '@/infrastructure/storage';
import type { SettingsService } from '@/modules/settings';
import { SettingsError } from '@/modules/settings';
import { NEXT } from '@/modules/voices/qwen';
import { rootOf, WorkError } from '@/modules/works/shared';
import type { SecretCodec, SpeechConnection, SpeechTransport } from '@/types';
import { renderAndCommitMix } from './mix-commit';
import { planAuthorizedScope } from './vocal-planner';
import { recordingCast } from './recording-cast';
import { RECORDING_POLICIES } from '@/utils/modules/recording-policies';
import { executeSendingRequest } from './recordings';
import { cancelQuoteSchema, confirmProduceSchema, hashJson, planProduceSchema, readMixAudioSchema } from './schemas';

export const createProduceActions = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'speechConnection'>,
  deps: {
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    transport: SpeechTransport;
    activeControllers: Map<string, AbortController>;
    activeProduceLocks: Set<string>;
    codec?: SecretCodec;
    quoteTtlMs: number;
  }
): {
  planEpisodeProduce: (rawInput: PlanEpisodeProduceInput) => Promise<PlanEpisodeProduceResult>;
  cancelProduceQuote: (rawInput: CancelProduceQuoteInput) => boolean;
  confirmEpisodeProduce: (
    rawInput: ConfirmEpisodeProduceInput,
    report: (event: EpisodeProduceProgress) => void
  ) => Promise<ConfirmEpisodeProduceResult>;
  readMixAudio: (rawInput: ReadMixAudioInput) => Promise<Uint8Array>;
} => ({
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
    const plan = await planAuthorizedScope(db, settings, detail, { scope: 'episode' });
    if (!plan.ok) return plan;
    const { recordSegments, reuseSegments, plannedJobs, references: disclosures, pendingCueLabels, workspaceId } = plan;
    if (plan.mode === 'remix_only')
      return {
        ok: true,
        mode: 'remix_only',
        quoteId: '',
        model: plan.model,
        workspaceId,
        expiresAtMs: Date.now() + deps.quoteTtlMs,
        estimatedMicros: 0,
        recordSegments,
        reuseSegments,
        newLineCount: 0,
        reusedLineCount: plan.reusedLineCount,
        references: disclosures,
        pendingCueLabels,
      };
    const now = Date.now();
    const expiresAtMs = now + deps.quoteTtlMs;
    const quoteId = randomUUID();
    const manifest = {
      schemaVersion: 1,
      scope: 'episode',
      workId,
      episodeId,
      scriptRev: detail.episode.scriptRev,
      workspaceId,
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
        workspaceId,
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
      cast: recordingCast(db, detail, recordSegments),
      quoteId,
      model: NEXT,
      workspaceId,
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
    if (deps.activeProduceLocks.has(lockKey)) {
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

    deps.activeProduceLocks.add(lockKey);
    try {
      const current = await deps.readDetail(workId, episodeId);
      if (!current || current.work.speechEngine !== 'qwen' || current.episode.scriptRev !== baseScriptRev) {
        return {
          state: 'expired',
          code: 'STALE',
          message: '剧本或配音引擎已更新，请重新核对制作范围。',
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
        const { detail: refreshed, mix } = await renderAndCommitMix(db, deps.readDetail, {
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
          adapterVersion: number;
          textPrompt: string;
          format: string;
          sampleRate: number;
          channels: number;
          lines: Array<{ lineId: string; body: string }>;
          refs: Array<{ slot: number; assetId: string; sha256: string; mime: string }>;
        },
      }));
      if (parsedJobs.some((j) => j.compiled.adapterVersion !== RECORDING_POLICIES.qwen.adapterVersion)) {
        return {
          state: 'expired',
          code: 'STALE',
          message: '配音方案已更新，请重新确认制作范围。',
          completedSegments: 0,
          totalSegments: 0,
          providerRequestId: null,
          detail: current,
        };
      }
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

        const outcome = await executeSendingRequest(db, deps.transport, deps.activeControllers, deps.codec, {
          onProgress: (label) =>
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
              message: `第 ${i + 1} / ${totalSegments} 段 · ${label}`,
            }),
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

      const { detail: refreshed, mix } = await renderAndCommitMix(db, deps.readDetail, {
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
      deps.activeProduceLocks.delete(lockKey);
    }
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
});
