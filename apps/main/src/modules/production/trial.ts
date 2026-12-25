import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CancelTrialQuoteInput,
  ConfirmSegmentTrialInput,
  ConfirmSegmentTrialResult,
  EpisodeStudioDetail,
  PlanSegmentTrialInput,
  PlanSegmentTrialResult,
  ReadSegmentAudioInput,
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
import { renderAudio } from './mix-commit';
import { actingDirection, compileNextSegmentPrompt } from './prompt-compiler';
import { executeSendingRequest } from './recordings';
import { resolveAuthorizedVoiceRef } from './references';
import {
  ADAPTER_VERSION,
  cancelQuoteSchema,
  confirmTrialSchema,
  hashJson,
  PENDING_REQUEST_SQL,
  planTrialSchema,
  readAudioSchema,
} from './schemas';
import { MAX_NEXT_REFS, MAX_SEGMENT_ESTIMATED_MS } from './segment-limits';

export const createTrialActions = (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'speechConnection'>,
  deps: {
    readDetail: (workId: string, episodeId: string) => Promise<EpisodeStudioDetail | null>;
    transport: SpeechTransport;
    activeControllers: Map<string, AbortController>;
    codec?: SecretCodec;
    quoteTtlMs: number;
  }
): {
  planSegmentTrial: (rawInput: PlanSegmentTrialInput) => Promise<PlanSegmentTrialResult>;
  cancelTrialQuote: (rawInput: CancelTrialQuoteInput) => boolean;
  confirmSegmentTrial: (rawInput: ConfirmSegmentTrialInput) => Promise<ConfirmSegmentTrialResult>;
  readSegmentAudio: (rawInput: ReadSegmentAudioInput) => Promise<Uint8Array>;
} => ({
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
    const segLines = segment.lineIds
      .map((id) => lineById.get(id))
      .filter((l): l is NonNullable<typeof l> => Boolean(l));
    if (!segLines.length) {
      return { ok: false, code: 'PRECHECK', message: '本段没有可录制的台词。', issues: ['本段没有可录制的台词。'] };
    }

    let speechConfig: SpeechConnection;
    try {
      speechConfig = await settings.speechConnection();
    } catch (error) {
      const msg = error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务，请前往设置完成配置。';
      return { ok: false, code: 'CONFIG', message: msg, issues: [msg] };
    }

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
      return { ok: false, code: 'PRECHECK', message: precheckIssues[0], issues: precheckIssues };
    }

    const estimatedMs =
      segment.estimatedMs ?? segLines.reduce((sum, l) => sum + Math.max(1200, l.body.length * 240), 0);
    if (estimatedMs > MAX_SEGMENT_ESTIMATED_MS) {
      const msg = `本段预估时长约 ${Math.round(estimatedMs / 1000)} 秒，超过千问 Next 单次 120 秒上限，请先在合适位置拆段后再试制。`;
      return { ok: false, code: 'LIMIT', message: msg, issues: [msg] };
    }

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
          resolvedRefs.push({ slot, characterId: char.id, characterName: char.name, ...resolved });
        }
      }
      if (!roleSlots.some((r) => r.characterId === char.id)) {
        roleSlots.push({ characterId: char.id, characterName: char.name, voiceId, slot });
      }
    }

    if (refIssues.length > 0) {
      return { ok: false, code: rightsFailure ? 'RIGHTS' : 'REFERENCE', message: refIssues[0], issues: refIssues };
    }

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
      carryIn: segment.carryIn,
      sceneSound: segment.sceneSound,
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
        expiresAtMs: Date.now() + deps.quoteTtlMs,
        estimatedMicros: 0,
        references: disclosures,
        compiledPreview: textPrompt,
      };
    }

    const now = Date.now();
    const expiresAtMs = now + deps.quoteTtlMs;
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
      ).run(requestId, quoteId, NEXT, inputHash, segment.id, segment.sceneSound, JSON.stringify(compiledInput));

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

    const quoteRow = db
      .prepare(
        `SELECT id, work_id, episode_id, script_rev, workspace_id, expires_at, approved_at
         FROM quotes WHERE id = ? AND work_id = ? AND episode_id = ?`
      )
      .get(quoteId, workId, episodeId);

    if (!quoteRow) {
      return {
        state: 'expired',
        code: 'NOT_FOUND',
        message: '未找到对应的试制报价，请重新预览。',
        providerRequestId: null,
      };
    }
    if (quoteRow.approved_at !== null) {
      return {
        state: 'failed',
        code: 'ALREADY_APPROVED',
        message: '该报价已提交，请勿重复确认。',
        providerRequestId: null,
      };
    }
    if (Date.now() >= Number(quoteRow.expires_at)) {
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
      return {
        state: 'expired',
        code: 'REQUEST_STATE',
        message: '试制请求已取消或过期，请重新预览。',
        providerRequestId: null,
      };
    }
    const requestId = String(reqRow.id);
    const segmentId = String(reqRow.segment_id);
    const compiled = JSON.parse(String(reqRow.compiled_input_json)) as {
      adapterVersion: number;
      textPrompt: string;
      format: string;
      sampleRate: number;
      channels: number;
      lines: Array<{ lineId: string; body: string }>;
      refs: Array<{ slot: number; assetId: string; sha256: string; mime: string }>;
    };

    if (compiled.adapterVersion !== ADAPTER_VERSION) {
      return { state: 'expired', code: 'STALE', message: '试制方案已更新，请重新确认。', providerRequestId: null };
    }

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

    const outcome = await executeSendingRequest(db, deps.transport, deps.activeControllers, deps.codec, {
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
      return {
        state: 'failed',
        code: 'NOT_FOUND',
        message: '单集已不存在。',
        providerRequestId: outcome.providerRequestId,
      };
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
    const detail = await deps.readDetail(workId, episodeId);
    const seg = detail?.segments.find((item) => item.recording?.requestId === requestId);
    if (detail && seg && detail.episode.scriptRev) {
      const ids = new Set(seg.lineIds);
      const soundCues = detail.soundCues
        .filter((c) => c.kind !== 'bgm' && c.decision === 'matched' && ids.has(c.startLineId))
        .map((c) => ({
          ...c,
          endLineId: c.endLineId && !ids.has(c.endLineId) ? seg.lastLineId : c.endLineId,
          waitBeforeLineId: null,
        }));
      if (soundCues.length) {
        const lines = detail.lines.filter((l) => ids.has(l.id)).map((l, i) => ({ ...l, position: i + 1 }));
        const { rendered } = await renderAudio(
          db,
          { ...detail, lines, segments: [{ ...seg, firstPosition: 1, lastPosition: lines.length }], soundCues },
          detail.episode.scriptRev
        );
        return new Uint8Array(rendered.masterWav);
      }
    }
    const bytes = await readAudio(db, rootOf(db), String(row.asset_id));
    return new Uint8Array(bytes);
  },
});
