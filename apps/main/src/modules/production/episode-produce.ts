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
  ProduceSegmentPlanItem,
  ReadMixAudioInput,
  TrialReferenceDisclosure,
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
import { actingDirection, compileNextSegmentPrompt } from './prompt-compiler';
import { executeSendingRequest } from './recordings';
import { resolveAuthorizedVoiceRef } from './references';
import {
  ADAPTER_VERSION,
  cancelQuoteSchema,
  confirmProduceSchema,
  hashJson,
  PENDING_REQUEST_SQL,
  planProduceSchema,
  readMixAudioSchema,
} from './schemas';
import { MAX_NEXT_REFS, MAX_SEGMENT_ESTIMATED_MS } from './segment-limits';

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
    if (!detail.segments.length || !detail.lines.length) {
      return {
        ok: false,
        code: 'PRECHECK',
        message: '当前剧本没有任何台词或连录段。',
        firstIssueLineId: null,
        issues: ['当前剧本没有任何台词或连录段。'],
      };
    }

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
      return { ok: false, code: 'PRECHECK', message: precheckIssues[0], firstIssueLineId, issues: precheckIssues };
    }

    const blocked = detail.segments.filter((s) => s.limit);
    if (blocked.length) {
      const issues = blocked.map(
        (s) =>
          `第 ${s.firstPosition}–${s.lastPosition} 句：${s.limit!.reason}${s.limit!.cuts.length ? '，请在段头按建议拆分。' : ''}`
      );
      return { ok: false, code: 'LIMIT', firstIssueLineId: blocked[0].firstLineId, issues, message: issues[0] };
    }
    const pendingCueLabels = detail.soundCues
      .filter((c) => c.decision === 'pending' && !c.autoGenerate)
      .map((c) => c.label);
    const lineById = new Map(detail.lines.map((l) => [l.id, l]));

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
          legacyMultiVoice: seg.recording?.legacyMultiVoice,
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
        expiresAtMs: Date.now() + deps.quoteTtlMs,
        estimatedMicros: 0,
        recordSegments: [],
        reuseSegments,
        newLineCount: 0,
        reusedLineCount: detail.lines.length,
        references: [],
        pendingCueLabels,
      };
    }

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
          legacyMultiVoice: seg.recording?.legacyMultiVoice,
          reusedDurationMs: seg.recording.durationMs,
        });
        continue;
      }

      const estimatedMs = seg.estimatedMs ?? segLines.reduce((sum, l) => sum + Math.max(1200, l.body.length * 240), 0);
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

          let resolved = resolvedRefCache.get(voiceId);
          if (!resolved) {
            resolved = await resolveAuthorizedVoiceRef(db, root, speechConfig.workspaceId, char.name, voiceId);
            resolvedRefCache.set(voiceId, resolved);
          }
          if (!resolved.ok) {
            if (resolved.code === 'RIGHTS') rightsFailure = true;
            if (!refIssues.includes(resolved.message)) refIssues.push(resolved.message);
          } else {
            segResolvedRefs.push({ slot, characterId: char.id, characterName: char.name, ...resolved });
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
        sceneContext: [
          firstScene?.listener && '听众位置：' + firstScene.listener,
          firstScene?.context,
          firstScene?.turningPoint && '表演转折：' + firstScene.turningPoint,
        ]
          .filter(Boolean)
          .join('。'),
        sceneDirection: firstScene?.direction ?? null,
        carryIn: seg.carryIn,
        sceneSound: seg.sceneSound,
        roleSlots: roleSlots.map((item) => ({
          characterId: item.characterId,
          characterName: item.characterName,
          slot: item.slot,
        })),
        lines: segLines.map((line) => ({
          characterId: line.characterId!,
          characterName: charById.get(line.characterId!)!.name,
          manualDirection: line.manualFields.includes('direction'),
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

      const inFlight = db.prepare(PENDING_REQUEST_SQL).get(inputHash, workId, episodeId, seg.id, ADAPTER_VERSION);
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
    const expiresAtMs = now + deps.quoteTtlMs;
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
      if (parsedJobs.some((j) => j.compiled.adapterVersion !== ADAPTER_VERSION)) {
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
            if (Date.now() >= Number(quoteRow.expires_at)) throw new WorkError('报价已过期，请重新确认剩余制作范围。');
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
            code: Date.now() >= Number(quoteRow.expires_at) ? 'QUOTE_EXPIRED' : 'GUARD_REJECTED',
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
