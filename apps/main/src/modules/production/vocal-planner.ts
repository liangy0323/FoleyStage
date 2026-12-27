import type { DatabaseSync } from 'node:sqlite';
import type {
  EpisodeStudioDetail,
  ProduceSegmentPlanItem,
  ProductionJobMode,
  ProductionJobScope,
  SegmentRecordingSummary,
  TrialReferenceDisclosure,
} from '@foleystage/shared';
import type { SettingsService } from '@/modules/settings';
import { SettingsError } from '@/modules/settings';
import { NEXT } from '@/modules/voices/qwen';
import { readAudio } from '@/infrastructure/storage';
import { logDiagnostic } from '@/infrastructure/logging';
import { rootOf } from '@/modules/works/shared';
import { ARK_MODEL, PromptLimitError } from './audio-request';
import { sceneAdapters } from './scene-adapters';
import { VOICE_RATES } from '@foleystage/shared';
import type {
  PlannedVocalSegmentJob,
  ResolvedVoiceReference,
  ArkSegmentPlan,
  VocalPlanFailure,
  VocalRole,
} from '@/types';
import {
  actingDirection,
  compileNextSegmentPrompt,
  compileScenePrompt,
  isSilentSeparator,
  matchesQwenSceneRecording,
} from './prompt-compiler';
import { resolveAuthorizedVoiceRef } from './references';
import { arkRecordingUnavailable, hashJson, PENDING_REQUEST_SQL } from './schemas';
import { computeVocalScopeHash } from './scope-hash';
import { planBoundaries } from './segment-limits';

/**
 * 纯只读人声范围规划（零数据库写入、零计费请求）：
 * 统一用于单段试制与整集制作的预检报价，以及音效完成后 verifying_scope 的范围复核。
 */
export const planVocalScope = async (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'speechConnection'> & Partial<Pick<SettingsService, 'recordingConnection'>>,
  detail: EpisodeStudioDetail,
  params: {
    scope: ProductionJobScope;
    segmentId?: string | null;
    forceRerecord?: boolean;
  }
): Promise<
  | {
      ok: true;
      engine: 'qwen';
      scope: ProductionJobScope;
      mode: ProductionJobMode;
      model: string;
      workspaceId: string;
      vocalScopeHash: string;
      recordSegments: ProduceSegmentPlanItem[];
      reuseSegments: ProduceSegmentPlanItem[];
      plannedJobs: PlannedVocalSegmentJob[];
      newLineCount: number;
      reusedLineCount: number;
      references: TrialReferenceDisclosure[];
      pendingCueLabels: string[];
      trial?: {
        segmentId: string;
        segmentNumber: number;
        firstPosition: number;
        lastPosition: number;
        lineCount: number;
        sceneSound: string | null;
        reused: boolean;
        reusedRecording: SegmentRecordingSummary | null;
        compiledPreview: string;
      };
    }
  | VocalPlanFailure
  | {
      ok: true;
      engine: 'ark';
      model: string;
      accountScope: string;
      plannedJobs: ArkSegmentPlan[];
      estimatedMicros: number | null;
    }
> => {
  const workId = detail.work.id;
  const episodeId = detail.episode.id;
  const forceRerecord = params.scope === 'trial' && Boolean(params.forceRerecord);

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
  const lineById = new Map(detail.lines.map((l) => [l.id, l]));

  let targetSegments: Array<{ seg: EpisodeStudioDetail['segments'][number]; index: number }>;
  if (params.scope === 'trial') {
    const segIdx = detail.segments.findIndex((seg) => seg.id === params.segmentId);
    if (segIdx < 0) {
      return {
        ok: false,
        code: 'STALE',
        message: '未找到要试制的连录段。',
        firstIssueLineId: null,
        issues: ['未找到要试制的连录段。'],
      };
    }
    targetSegments = [{ seg: detail.segments[segIdx], index: segIdx }];
  } else {
    targetSegments = detail.segments.map((seg, index) => ({ seg, index }));
  }
  const pending = targetSegments.find(({ seg }) => seg.candidate);
  if (pending) {
    const message = '第 ' + (pending.index + 1) + ' 段有试制录音，请先回听并选择采用或放弃，避免重复计费。';
    return { ok: false, code: 'PRECHECK', message, issues: [message], firstIssueLineId: pending.seg.lineIds[0] };
  }

  if (
    params.scope === 'episode' &&
    detail.soundCues?.some((c) => c.decision === 'matched' && c.assetId?.startsWith('builtin:'))
  ) {
    const message =
      '《' +
      detail.episode.title +
      '》使用旧版内置音轨。请先回听或导出已有母带，需重新制作时请在副本中改为随段声音。原录音和成片仍保留。';
    return { ok: false, code: 'PRECHECK', message, issues: [message], firstIssueLineId: null };
  }

  // 试制与整集都按作品引擎核对上限，只提示切点，不替作者切段。
  const engine = detail.work.speechEngine;
  const voices = new Map(detail.work.characters.map((c) => [c.id, c.voiceId]));
  for (const { seg, index } of targetSegments) {
    const check = planBoundaries(
      detail.lines.slice(seg.firstPosition - 1, seg.lastPosition),
      voices,
      sceneAdapters[engine].policy
    );
    if (check.reason) {
      const message =
        '第 ' +
        (index + 1) +
        ' 段（第 ' +
        seg.firstPosition +
        '–' +
        seg.lastPosition +
        ' 句）：' +
        (engine === 'ark' ? '火山方舟' : '千问 Next') +
        check.reason +
        (check.cuts.length ? '，建议在第 ' + check.cuts.join('、') + ' 句前拆段，请先确认。' : '');
      return { ok: false, code: 'LIMIT', message, issues: [message], firstIssueLineId: seg.firstLineId };
    }
  }
  // 试制入口优先引导补齐语音配置，已有本地录音时不要求密钥。
  let trialWorkspace: string | undefined;
  if (engine === 'qwen' && params.scope === 'trial' && (forceRerecord || !targetSegments[0].seg.recording)) {
    try {
      trialWorkspace = (await settings.speechConnection()).workspaceId;
    } catch (error) {
      const message = error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务，请前往设置完成配置。';
      return { ok: false, code: 'CONFIG', message, firstIssueLineId: null, issues: [message] };
    }
  }
  // 1. 逐句核验说话人、音色与演播指导
  const precheckIssues: string[] = [];
  let firstIssueLineId: string | null = null;
  for (const { seg } of targetSegments) {
    const segLines = seg.lineIds
      .map((id) => lineById.get(id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (!segLines.length || segLines.length !== seg.lineIds.length) {
      precheckIssues.push('连录段内没有可录制的台词。');
      continue;
    }
    for (const line of segLines) {
      const char = line.characterId ? charById.get(line.characterId) : undefined;
      let hasIssue = false;
      if (!char) {
        precheckIssues.push(`第 ${line.position} 句尚未确认说话人。`);
        hasIssue = true;
      } else if (!char.voiceId) {
        precheckIssues.push(`第 ${line.position} 句的角色「${char.name}」尚未选择音色。`);
        hasIssue = true;
      }
      if (!line.direction?.trim()) {
        precheckIssues.push(`第 ${line.position} 句缺少演播指导。`);
        hasIssue = true;
      }
      if (hasIssue && !firstIssueLineId) firstIssueLineId = line.id;
    }
  }
  if (precheckIssues.length > 0) {
    return {
      ok: false,
      code: 'PRECHECK',
      message: (engine === 'ark' ? '火山方舟：' : '') + precheckIssues[0],
      firstIssueLineId,
      issues: precheckIssues,
    };
  }

  // 复用前验证文件及冻结的输入。历史稿保留原有兼容判断，不回写旧请求。
  if (engine === 'qwen' && !forceRerecord && targetSegments.some(({ seg }) => seg.recording)) {
    const workspace = db.prepare('SELECT workspace_id FROM preferences WHERE id=1').get()?.workspace_id;
    const frozen = db.prepare(`SELECT r.compiled_input_json,r.model,q.workspace_id
      FROM requests r JOIN quotes q ON q.id=r.quote_id WHERE r.id=? AND q.work_id=? AND q.episode_id=? AND r.state='ready'`);
    const ref = db.prepare(`SELECT f.sha256,f.voice_version,f.voice_id,f.slot FROM request_refs f
      JOIN voices v ON v.id=f.voice_id AND v.version=f.voice_version AND v.speech_engine='qwen'
      JOIN voice_refs a ON a.id=f.ref_id AND a.revoked_at IS NULL AND a.asset_id=f.asset_id
      JOIN assets audio ON audio.id=a.asset_id AND audio.sha256=f.sha256
      WHERE f.request_id=? ORDER BY f.slot`);
    for (const target of targetSegments) {
      const { seg } = target;
      if (!seg.recording) continue;
      const row = frozen.get(seg.recording.requestId, workId, episodeId);
      let valid = !!row && row.model === NEXT && (!workspace || row.workspace_id === workspace);
      if (valid && detail.context?.performance && row) {
        const input = JSON.parse(String(row.compiled_input_json)) as PlannedVocalSegmentJob['compiledInput'];
        const refs = ref.all(seg.recording.requestId);
        const roles = sceneAdapters.qwen.roles(
          seg.lineIds.map((id) => lineById.get(id)!.characterId!),
          charById
        );
        valid =
          input.model === NEXT &&
          input.sampleRate === 48000 &&
          input.format === 'wav' &&
          input.channels === 2 &&
          input.lines?.length === seg.lineIds.length &&
          input.lines.every((line, i) => {
            const current = lineById.get(seg.lineIds[i])!;
            return (
              line.ordinal === i + 1 &&
              line.lineId === current.id &&
              line.characterId === current.characterId &&
              line.body === current.body &&
              line.slot === roles.find((role) => role.characterId === current.characterId)?.slot
            );
          }) &&
          refs.length === input.refs?.length &&
          refs.every((r, i) => input.refs[i].sha256 === r.sha256 && input.refs[i].voiceVersion === r.voice_version) &&
          roles.every((r) => refs[r.slot - 1]?.voice_id === r.voiceId && refs[r.slot - 1].slot === r.slot) &&
          matchesQwenSceneRecording(detail, seg, roles, input.textPrompt);
      }
      if (valid) {
        try {
          await readAudio(db, rootOf(db), seg.recording.assetId);
        } catch {
          const message = '第 ' + (target.index + 1) + ' 段录音缺失或损坏，无法复用。请恢复文件或确认返录。';
          return { ok: false, code: 'REFERENCE', message, issues: [message], firstIssueLineId: seg.firstLineId };
        }
      } else target.seg = { ...seg, recording: null };
    }
  }

  // 只拦截需要新录的段。按段核账，改演法导致输入哈希变化也不能绕过旧回执。
  const needsRecording = new Map(
    targetSegments
      .filter(({ seg }) => !seg.recording || (params.scope === 'trial' && forceRerecord))
      .map(({ seg }) => [seg.id, seg.firstLineId])
  );
  const recovery = detail.recovery?.filter((item) => needsRecording.has(item.segment));
  if (recovery?.length) {
    const message = recovery.some((item) => item.state === 'unknown')
      ? '有录音结果待核账，请处理后再确认制作范围。'
      : '有录音已取得回执，请先处理下载，避免重复合成。';
    return {
      ok: false,
      code: 'IN_FLIGHT',
      message,
      issues: [message],
      firstIssueLineId: needsRecording.get(recovery[0].segment) ?? null,
      recovery,
    };
  }

  if (detail.work.speechEngine === 'ark') {
    const fail = (
      code: VocalPlanFailure['code'],
      message: string,
      firstIssueLineId: string | null = null
    ): VocalPlanFailure => ({ ok: false, code, message, issues: [message], firstIssueLineId });
    let accountScope = '';
    const canReuse = !forceRerecord && targetSegments.every(({ seg }) => !!seg.recording);
    try {
      const connection = await settings.recordingConnection?.('ark');
      if (connection?.engine !== 'ark' || !connection.accountScope) throw new Error('CONFIG');
      accountScope = connection.accountScope;
    } catch (err) {
      if (!canReuse)
        return fail('CONFIG', err instanceof SettingsError ? err.message : '请先配置火山方舟北京地域的 API Key。');
    }
    const preset = db.prepare(
      "SELECT remote_id,version FROM voices WHERE id=? AND speech_engine='ark' AND kind='builtin' AND archived_at IS NULL AND model=?"
    );
    const plannedJobs: ArkSegmentPlan[] = [];
    for (const { seg, index } of targetSegments) {
      const ids = seg.lineIds.map((id) => lineById.get(id)!.characterId!);
      const speakers: string[] = [];
      const versions: string[] = [];
      const roles: VocalRole[] = [];
      for (const char of sceneAdapters.ark.castOrder(ids, detail.work.characters)) {
        const voice = preset.get(char.voiceId!, ARK_MODEL);
        if (!voice)
          return fail('REFERENCE', '火山方舟预置音色不可用，请为「' + char.name + '」重新选声。', seg.firstLineId);
        let pos = speakers.indexOf(String(voice.remote_id));
        if (pos === -1) {
          pos = speakers.push(String(voice.remote_id)) - 1;
          versions.push(String(voice.version));
        }
        roles.push({ characterId: char.id, characterName: char.name, voiceId: char.voiceId!, slot: pos + 1 });
      }
      try {
        const prompt = compileScenePrompt(detail, seg, roles, 'ark');
        const request = sceneAdapters.ark.buildRequest(prompt, speakers);
        const frozen =
          !forceRerecord && seg.recording
            ? db
                .prepare(
                  `SELECT r.input_hash,q.account_scope FROM requests r JOIN quotes q ON q.id=r.quote_id
           WHERE r.id=? AND q.work_id=? AND q.episode_id=? AND q.engine='ark' AND r.state='ready' AND r.model=?`
                )
                .get(seg.recording.requestId, workId, episodeId, ARK_MODEL)
            : null;
        const inputHash = hashJson({
          engine: 'ark',
          accountScope: accountScope || frozen?.account_scope,
          request,
          versions,
        });
        if (frozen?.input_hash === inputHash && seg.recording) {
          try {
            await readAudio(db, rootOf(db), seg.recording.assetId);
          } catch {
            return fail('REFERENCE', '录音文件损坏，请恢复后再试。', seg.firstLineId);
          }
          continue;
        }
        if (!accountScope) return fail('CONFIG', '需要新录，请配置火山方舟北京地域的 API Key。');
        if (detail.recovery?.some((item) => item.segment === seg.id))
          return { ...fail('IN_FLIGHT', '存在待处理的火山录音回执。', seg.firstLineId), recovery: detail.recovery };

        const estimatedMicros =
          seg.estimatedMs && seg.estimatedMs > 0
            ? Math.round((seg.estimatedMs * VOICE_RATES.arkYuanPerMinute * 1000000) / 60000)
            : null;
        plannedJobs.push({
          versions,
          accountScope,
          segmentId: seg.id,
          segmentNumber: index + 1,
          request,
          inputHash,
          roles,
          estimatedMicros,
        });
      } catch (err) {
        return fail(
          err instanceof PromptLimitError ? 'LIMIT' : 'REFERENCE',
          '第 ' + (index + 1) + ' 段：' + (err instanceof Error ? err.message : '火山声音脚本无效。'),
          seg.firstLineId
        );
      }
    }
    return {
      ok: true,
      engine: 'ark',
      model: ARK_MODEL,
      accountScope,
      plannedJobs,
      estimatedMicros: plannedJobs.reduce<number | null>(
        (sum, j) => (sum === null || j.estimatedMicros === null ? null : sum + j.estimatedMicros),
        0
      ),
    };
  }

  const pendingCueLabels =
    params.scope === 'episode'
      ? detail.soundCues.filter((c) => c.decision === 'pending' && !c.autoGenerate).map((c) => c.label)
      : [];

  // 全复用只读本地空间，不要求凭据，也不读取参考音。
  let workspaceId: string;
  if (needsRecording.size === 0)
    workspaceId = String(db.prepare('SELECT workspace_id FROM preferences WHERE id=1').get()?.workspace_id ?? '');
  else {
    try {
      workspaceId = trialWorkspace ?? (await settings.speechConnection()).workspaceId;
    } catch (error) {
      const msg = error instanceof SettingsError ? error.message : '尚未配置百炼千问语音服务，请前往设置完成配置。';
      return { ok: false, code: 'CONFIG', message: msg, firstIssueLineId: null, issues: [msg] };
    }
  }
  const root = rootOf(db);
  const resolvedRefCache = new Map<string, Awaited<ReturnType<typeof resolveAuthorizedVoiceRef>>>();
  const recordSegments: ProduceSegmentPlanItem[] = [];
  const reuseSegments: ProduceSegmentPlanItem[] = [];
  const reuseHashItems: Parameters<typeof computeVocalScopeHash>[0]['reuseSegments'] = [];
  const plannedJobs: PlannedVocalSegmentJob[] = [];
  const uniqueDisclosures = new Map<string, TrialReferenceDisclosure>();
  const refIssues: string[] = [];
  let rightsFailure = false;
  let trialMeta:
    | {
        segmentId: string;
        segmentNumber: number;
        firstPosition: number;
        lastPosition: number;
        lineCount: number;
        sceneSound: string | null;
        reused: boolean;
        reusedRecording: SegmentRecordingSummary | null;
        compiledPreview: string;
      }
    | undefined;

  for (const { seg, index: segIndex } of targetSegments) {
    const segLines = seg.lineIds.map((id) => lineById.get(id)!).filter(Boolean);
    const names = [...new Set(segLines.map((l) => charById.get(l.characterId!)?.name || '待确认'))];

    if (!forceRerecord && seg.recording) {
      if (params.scope === 'trial') {
        const source = db
          .prepare("SELECT json_extract(compiled_input_json,'$.textPrompt') AS prompt FROM requests WHERE id=?")
          .get(seg.recording.requestId);
        trialMeta = {
          segmentId: seg.id,
          segmentNumber: segIndex + 1,
          firstPosition: seg.firstPosition,
          lastPosition: seg.lastPosition,
          lineCount: segLines.length,
          sceneSound: seg.sceneSound,
          reused: true,
          reusedRecording: seg.recording,
          compiledPreview: String(source?.prompt ?? ''),
        };
      }
      reuseSegments.push({
        segmentId: seg.id,
        segmentNumber: segIndex + 1,
        firstPosition: seg.firstPosition,
        lastPosition: seg.lastPosition,
        lineCount: segLines.length,
        sceneSound: seg.sceneSound,
        characterNames: names,
        reused: true,
        legacyMultiVoice: seg.recording.legacyMultiVoice,
        reusedDurationMs: seg.recording.durationMs,
      });
      reuseHashItems.push({
        segmentId: seg.id,
        firstPosition: seg.firstPosition,
        lastPosition: seg.lastPosition,
        sceneSound: seg.sceneSound,
        reusedRequestId: seg.recording.requestId,
        lineSignature: segLines.map((l) => ({
          lineId: l.id,
          characterId: l.characterId,
          voiceId: l.characterId ? (charById.get(l.characterId)?.voiceId ?? null) : null,
          body: l.body,
          direction: l.direction,
        })),
      });
      continue;
    }

    if (segLines.every(isSilentSeparator)) {
      const message = '第 ' + (segIndex + 1) + ' 段只有无声分隔线，请与相邻正文合并后再录制。';
      return { ok: false, code: 'PRECHECK', message, issues: [message], firstIssueLineId: seg.firstLineId };
    }
    const roleSlots = sceneAdapters.qwen.roles(
      segLines.map((line) => line.characterId!),
      charById
    );
    const voiceSlotMap = new Map(roleSlots.map((role) => [role.voiceId, role.slot]));
    const segResolvedRefs: ResolvedVoiceReference[] = [];

    for (const { characterId, voiceId, slot } of roleSlots) {
      if (segResolvedRefs.some((r) => r.slot === slot)) continue;
      const char = charById.get(characterId)!;

      let resolved = resolvedRefCache.get(voiceId);
      if (!resolved) {
        resolved = await resolveAuthorizedVoiceRef(db, root, workspaceId, char.name, voiceId);
        resolvedRefCache.set(voiceId, resolved);
      }
      if (!resolved.ok) {
        if (resolved.code === 'RIGHTS') rightsFailure = true;
        if (!refIssues.includes(resolved.message)) refIssues.push(resolved.message);
      } else {
        segResolvedRefs.push({ slot, characterId: char.id, characterName: char.name, ...resolved });
        if (!uniqueDisclosures.has(voiceId)) {
          uniqueDisclosures.set(voiceId, {
            slot: params.scope === 'trial' ? slot : uniqueDisclosures.size + 1,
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

    if (refIssues.length > 0) continue;

    const firstScene = detail.scenes.find((s) => s.id === segLines[0].sceneId);
    const textPrompt = detail.context?.performance
      ? compileScenePrompt(detail, seg, roleSlots, 'qwen')
      : compileNextSegmentPrompt({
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
            sourceDirection: line.direction,
            direction: actingDirection(detail, line, line === segLines.at(-1)),
            body: line.body,
          })),
        });

    try {
      sceneAdapters.qwen.validate(textPrompt, segResolvedRefs.length);
    } catch (error) {
      const message =
        '第 ' + (segIndex + 1) + ' 段：' + (error instanceof Error ? error.message : '千问声音脚本无效。');
      return {
        ok: false,
        code: error instanceof PromptLimitError ? 'LIMIT' : 'REFERENCE',
        message,
        firstIssueLineId: seg.firstLineId,
        issues: [message],
      };
    }
    const compiledInput = {
      schemaVersion: 1 as const,
      adapterVersion: sceneAdapters.qwen.policy.adapterVersion,
      model: NEXT,
      workspaceId,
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
      .get(inputHash, workId, episodeId, seg.id, sceneAdapters.qwen.policy.adapterVersion);
    if (inFlight && needsRecording.has(seg.id)) {
      const msg =
        inFlight.state === 'unknown'
          ? `${params.scope === 'trial' ? '本段' : `第 ${segIndex + 1} 段`}存在结果待核账的合成请求，请先核对百炼账单后再决定是否重录。`
          : `${params.scope === 'trial' ? '本段' : `第 ${segIndex + 1} 段`}已有正在合成或待下载的请求，请勿重复提交。`;
      return { ok: false, code: 'IN_FLIGHT', message: msg, firstIssueLineId: seg.firstLineId, issues: [msg] };
    }

    if (params.scope === 'trial') {
      trialMeta = {
        segmentId: seg.id,
        segmentNumber: segIndex + 1,
        firstPosition: seg.firstPosition,
        lastPosition: seg.lastPosition,
        lineCount: segLines.length,
        sceneSound: seg.sceneSound,
        reused: false,
        reusedRecording: null,
        compiledPreview: textPrompt,
      };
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
      segmentNumber: segIndex + 1,
      firstPosition: seg.firstPosition,
      lastPosition: seg.lastPosition,
      sceneSound: seg.sceneSound,
      characterNames: names,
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

  const mode: ProductionJobMode =
    params.scope === 'trial'
      ? trialMeta?.reused
        ? 'trial_reuse'
        : 'trial_record'
      : recordSegments.length > 0
        ? 'record_and_mix'
        : 'remix_only';

  const vocalScopeHash = computeVocalScopeHash({
    scope: params.scope,
    segmentId: params.scope === 'trial' ? (params.segmentId ?? null) : null,
    forceRerecord,
    mode,
    model: NEXT,
    workspaceId,
    reuseSegments: reuseHashItems,
    recordJobs: plannedJobs,
  });

  const newLineCount = recordSegments.reduce((sum, s) => sum + s.lineCount, 0);
  const reusedLineCount = reuseSegments.reduce((sum, s) => sum + s.lineCount, 0);

  return {
    ok: true,
    engine: 'qwen',
    scope: params.scope,
    mode,
    model: NEXT,
    workspaceId,
    vocalScopeHash,
    recordSegments,
    reuseSegments,
    plannedJobs,
    newLineCount,
    reusedLineCount,
    references: [...uniqueDisclosures.values()],
    pendingCueLabels,
    ...(trialMeta ? { trial: trialMeta } : {}),
  };
};

/** 试算允许只读比较选声与切点。两套可生成报价的入口都要校对实际新录范围。 */
function checkReviewed(
  detail: EpisodeStudioDetail,
  jobs: { segmentId: string; segmentNumber: number }[]
): VocalPlanFailure | null {
  if (!jobs.length) return null;
  const confirmed = new Set(detail.speakerReview?.lines.filter((line) => line.confirmed).map((line) => line.lineId));
  const segments = new Map(detail.segments.map((seg) => [seg.id, seg]));
  for (const job of jobs) {
    const seg = segments.get(job.segmentId);
    const firstIssueLineId = seg?.lineIds.find((lineId) => !confirmed.has(lineId));
    if (!firstIssueLineId) continue;
    const line = detail.lines.find((l) => l.id === firstIssueLineId)!;
    const message = '请先校对台词归属，第 ' + job.segmentNumber + ' 段第 ' + line.position + ' 句尚未确认。';
    logDiagnostic('review', 'blocked', {
      meta: {
        workId: detail.work.id,
        episodeId: detail.episode.id,
        scriptRev: detail.episode.scriptRev,
        segmentId: job.segmentId,
        lineId: firstIssueLineId,
      },
    });
    return { ok: false, code: 'PRECHECK', message, issues: [message], firstIssueLineId };
  }
  return null;
}

/** 统一制作入口只汇总展示与派发所需信息，原始请求原样保留。 */
export async function planRunScope(...args: Parameters<typeof planVocalScope>): Promise<
  | VocalPlanFailure
  | (Omit<Extract<Awaited<ReturnType<typeof planVocalScope>>, { engine: 'qwen' }>, 'engine'> & {
      engine: 'qwen' | 'ark';
      accountScope: string;
      estimatedMicros: number | null;
    })
> {
  const plan = await planVocalScope(...args);
  if (!plan.ok) return plan;
  const [, , detail, params] = args;
  const blocker = checkReviewed(detail, plan.plannedJobs);
  if (blocker) return blocker;
  if (plan.engine === 'qwen')
    return { ...plan, accountScope: plan.workspaceId, estimatedMicros: plan.plannedJobs.length ? null : 0 };
  const plannedJobs: PlannedVocalSegmentJob[] = [];
  const recordSegments: ProduceSegmentPlanItem[] = [];
  const reuseSegments: ProduceSegmentPlanItem[] = [];
  const reused: string[] = [];
  const byId = new Map(detail.lines.map((line) => [line.id, line]));
  let trial: Extract<Awaited<ReturnType<typeof planVocalScope>>, { engine: 'qwen' }>['trial'];
  for (const [index, seg] of detail.segments.entries()) {
    if (params.scope === 'trial' && params.segmentId !== seg.id) continue;
    const ark = plan.plannedJobs.find((j) => j.segmentId === seg.id);
    const lines = seg.lineIds.map((id) => byId.get(id)!);
    const characterNames = [
      ...new Set(lines.map((line) => detail.work.characters.find((c) => c.id === line.characterId)!.name)),
    ];
    const base = {
      segmentId: seg.id,
      segmentNumber: index + 1,
      firstPosition: seg.firstPosition,
      lastPosition: seg.lastPosition,
      sceneSound: seg.sceneSound,
      characterNames,
    };
    const item = {
      ...base,
      lineCount: lines.length,
      reused: !ark,
      reusedDurationMs: ark ? null : seg.recording!.durationMs,
    };
    const prompt = ark?.request.content[0];
    const textPrompt = prompt?.type === 'text' ? prompt.text : '';
    if (params.scope === 'trial')
      trial = { ...item, reusedRecording: ark ? null : seg.recording, compiledPreview: textPrompt };
    if (!ark) {
      reuseSegments.push(item);
      reused.push(seg.recording!.requestId);
      continue;
    }
    recordSegments.push(item);
    const segLines = lines.map((l) => ({
      id: l.id,
      characterId: l.characterId!,
      slot: ark.roles.find((r) => r.characterId === l.characterId)!.slot,
    }));
    plannedJobs.push({
      ...base,
      ark,
      inputHash: ark.inputHash,
      segLines,
      refs: [],
      compiledInput: {
        schemaVersion: 1,
        adapterVersion: sceneAdapters.ark.policy.adapterVersion,
        model: plan.model,
        workspaceId: '',
        workId: detail.work.id,
        episodeId: detail.episode.id,
        segmentId: seg.id,
        sceneSound: seg.sceneSound,
        format: 'wav',
        sampleRate: 48000,
        channels: 2,
        textPrompt,
        refs: [],
        lines: lines.map((l, i) => ({
          ordinal: i + 1,
          lineId: l.id,
          characterId: l.characterId!,
          body: l.body,
          direction: l.direction!,
          slot: segLines[i].slot,
        })),
      },
    });
  }
  const mode: ProductionJobMode =
    params.scope === 'trial'
      ? trial?.reused
        ? 'trial_reuse'
        : 'trial_record'
      : plannedJobs.length
        ? 'record_and_mix'
        : 'remix_only';
  const vocalScopeHash = hashJson({
    engine: plan.engine,
    accountScope: plan.accountScope,
    model: plan.model,
    mode,
    params,
    reused,
    jobs: plannedJobs.map((j) => [j.segmentId, j.inputHash, j.ark!.estimatedMicros, j.segLines]),
  });
  return {
    ...plan,
    mode,
    workspaceId: '',
    scope: params.scope,
    vocalScopeHash,
    plannedJobs,
    recordSegments,
    reuseSegments,
    newLineCount: recordSegments.reduce((sum, s) => sum + s.lineCount, 0),
    reusedLineCount: reuseSegments.reduce((sum, s) => sum + s.lineCount, 0),
    references: [],
    pendingCueLabels: [],
    trial,
  };
}

/** 旧报价表只能表达百炼空间及本地参考音。方舟只读预检后止步，禁止借用千问授权。 */
export const planAuthorizedScope = async (
  ...args: Parameters<typeof planVocalScope>
): Promise<Exclude<Awaited<ReturnType<typeof planVocalScope>>, { engine: 'ark' }>> => {
  const plan = await planVocalScope(...args);
  if (!plan.ok) return plan;
  if (plan.engine === 'ark') return arkRecordingUnavailable;
  return checkReviewed(args[2], plan.plannedJobs) ?? plan;
};
