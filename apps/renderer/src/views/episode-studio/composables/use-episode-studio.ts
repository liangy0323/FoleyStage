import { toast, useAudioPlayer } from '@/composables';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import {
  useAppStore,
  useAssetLibraryStore,
  useSettingsStore,
  useVoiceLibraryStore,
  useWorkbenchStore,
} from '@/stores';
import type {
  EpisodeIssueKind,
  EpisodeLine,
  EpisodePrepareProgress,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStudioDetail,
  VoiceActorOption,
  WorkCharacterSummary,
} from '@/types';

const createOperationId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `prep-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

export interface StudioPrepareViewState {
  operationId: string;
  attempt: number;
  stepIndex: number;
  status: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
  completedChunks: number;
  totalChunks: number | null;
  reason: string | null;
  message: string;
}

export interface StudioIssueGroup {
  kind: EpisodeIssueKind;
  label: string;
  count: number;
  unit: '句' | '人';
  first: number;
}

export interface SegmentHeadView extends EpisodeSegment {
  number: number;
  names: string;
  durationSec: number;
}

const ISSUE_LABELS: Record<EpisodeIssueKind, string> = {
  speaker: '说话人待确认',
  unbound: '未选音色',
  unavailable: '音色不可用',
  delivery: '缺演播指导',
};

/**
 * 单集导演台组合逻辑（S7.3 真实闭环）：
 * - 首次准备按 5 步真实推进（规划 → 归属 → 音色检查 → 演播指导 → 音效与配乐），支持停止、断点继续与缺模型引导；
 * - 已有剧本进入直接恢复 SQLite 持久化结果，绝不重调模型；
 * - 逐句实时复核说话人、本集出场角色音色（未出场角色不计）与演播指导，就地修改持久化为新版本并智能前进；
 * - 点击生成配音先走服务端权威复检，缺项拦截且语音请求恒为零。
 */
export const useEpisodeStudio = (
  initialDetail: Ref<EpisodeStudioDetail>,
  onReload: () => Promise<void>
) => {
  const router = useRouter();
  const appStore = useAppStore();
  const settingsStore = useSettingsStore();
  const workbenchStore = useWorkbenchStore();
  const voiceStore = useVoiceLibraryStore();
  const assetStore = useAssetLibraryStore();
  const player = useAudioPlayer();

  const detail = initialDetail;
  const scrollRef = useTemplateRef<HTMLElement>('scroll');

  const current = ref(0);
  const quoted = ref(false);
  const anchor = ref(0);
  const range = ref<[number, number]>([0, 0]);
  const dialog = ref<'' | 'source' | 'batch'>('');
  const showCast = ref(false);
  const isMutating = ref(false);
  const isCheckingGenerate = ref(false);
  const directorDraft = ref('');

  const batch = ref<{ speaker: string; roleId: string } | null>(null);
  const checkedBatchIds = ref<string[]>([]);

  const prepareState = ref<StudioPrepareViewState | null>(null);
  let activePrepOp = '';
  let activePrepAttempt = 0;

  const work = computed(() => detail.value.work);
  const episode = computed(() => detail.value.episode);
  const lines = computed<EpisodeLine[]>(() => detail.value.lines);
  const scenes = computed(() => detail.value.scenes);
  const segments = computed<EpisodeSegment[]>(() => detail.value.segments);
  const soundCues = computed<EpisodeSoundCue[]>(() => detail.value.soundCues);

  const castMap = computed<Map<string, WorkCharacterSummary>>(
    () => new Map(work.value.characters.map((role) => [role.id, role]))
  );
  const who = (line?: EpisodeLine): WorkCharacterSummary | undefined =>
    line?.characterId ? castMap.value.get(line.characterId) : undefined;

  /**
   * 计算每句待处理标志（与主进程 precheckGenerate 口径完全一致）：
   * 归属与指导按句计，缺音色与失效音色按本集实际出场发声角色去重计数。
   */
  const flags = computed<EpisodeIssueKind[][]>(() => {
    const activeWorkspace = settingsStore.speech.workspaceId;
    return lines.value.map((line) => {
      const list: EpisodeIssueKind[] = [];
      const role = who(line);
      if (!role) {
        list.push('speaker');
      } else if (!role.voiceId) {
        list.push('unbound');
      } else {
        const catalogVoice = voiceStore.ready ? voiceStore.getVoiceById(role.voiceId) : undefined;
        const missingFromCatalog = voiceStore.ready && !catalogVoice;
        const workspaceMismatch =
          Boolean(catalogVoice?.workspaceId) &&
          Boolean(activeWorkspace) &&
          catalogVoice?.workspaceId !== activeWorkspace;
        if (missingFromCatalog || workspaceMismatch || !role.voiceName) {
          list.push('unavailable');
        }
      }
      if (!line.direction?.trim()) {
        list.push('delivery');
      }
      return list;
    });
  });

  const issues = computed<number[]>(() =>
    flags.value.flatMap((row, index) => (row.length > 0 ? [index] : []))
  );

  const lineStatus = computed<string[]>(() =>
    flags.value.map((row) => row.map((kind) => ISSUE_LABELS[kind]).join(' · '))
  );

  const groups = computed<StudioIssueGroup[]>(() => {
    const speakerLines: number[] = [];
    const deliveryLines: number[] = [];
    const unboundChars = new Map<string, number>();
    const unavailableChars = new Map<string, number>();

    lines.value.forEach((line, index) => {
      const row = flags.value[index];
      if (!row?.length) return;
      if (row.includes('speaker')) speakerLines.push(index);
      if (row.includes('delivery')) deliveryLines.push(index);
      if (row.includes('unbound') && line.characterId && !unboundChars.has(line.characterId)) {
        unboundChars.set(line.characterId, index);
      }
      if (row.includes('unavailable') && line.characterId && !unavailableChars.has(line.characterId)) {
        unavailableChars.set(line.characterId, index);
      }
    });

    const out: StudioIssueGroup[] = [];
    if (speakerLines.length) {
      out.push({ kind: 'speaker', label: ISSUE_LABELS.speaker, count: speakerLines.length, unit: '句', first: speakerLines[0] });
    }
    if (unboundChars.size) {
      out.push({
        kind: 'unbound',
        label: ISSUE_LABELS.unbound,
        count: unboundChars.size,
        unit: '人',
        first: [...unboundChars.values()][0],
      });
    }
    if (unavailableChars.size) {
      out.push({
        kind: 'unavailable',
        label: ISSUE_LABELS.unavailable,
        count: unavailableChars.size,
        unit: '人',
        first: [...unavailableChars.values()][0],
      });
    }
    if (deliveryLines.length) {
      out.push({ kind: 'delivery', label: ISSUE_LABELS.delivery, count: deliveryLines.length, unit: '句', first: deliveryLines[0] });
    }
    return out;
  });

  const lineIndexById = computed<Map<string, number>>(
    () => new Map(lines.value.map((line, index) => [line.id, index]))
  );

  const segmentHeads = computed<Map<number, SegmentHeadView>>(() => {
    const map = new Map<number, SegmentHeadView>();
    segments.value.forEach((seg, idx) => {
      const startIndex = lineIndexById.value.get(seg.firstLineId);
      if (startIndex === undefined) return;
      const roleNames = seg.lineIds.map((id) => {
        const line = lines.value[lineIndexById.value.get(id) ?? -1];
        return who(line)?.name || line?.unresolvedName || line?.publicName || '待确认';
      });
      const durationSec = Math.max(1, Math.round((seg.estimatedMs ?? seg.lineIds.length * 3000) / 1000));
      map.set(startIndex, {
        ...seg,
        number: idx + 1,
        names: [...new Set(roleNames)].join(' · '),
        durationSec,
      });
    });
    return map;
  });

  const soundSummary = computed(() => {
    let effects = 0;
    let segmentsCount = 0;
    for (const cue of soundCues.value) {
      if (cue.kind === 'bgm') segmentsCount += 1;
      else effects += 1;
    }
    return { effects, segments: segmentsCount };
  });

  const cuesByLineIndex = computed<Map<number, EpisodeSoundCue[]>>(() => {
    const map = new Map<number, EpisodeSoundCue[]>();
    for (const cue of soundCues.value) {
      const idx = lineIndexById.value.get(cue.startLineId);
      if (idx === undefined) continue;
      const list = map.get(idx) ?? [];
      list.push(cue);
      map.set(idx, list);
    }
    return map;
  });

  const cueEndIndex = (cue: EpisodeSoundCue): number => {
    if (cue.endLineId) {
      const idx = lineIndexById.value.get(cue.endLineId);
      if (idx !== undefined) return idx;
    }
    return lineIndexById.value.get(cue.startLineId) ?? 0;
  };

  const currentSceneIndex = computed<number>(() => {
    const sceneId = lines.value[current.value]?.sceneId;
    const idx = scenes.value.findIndex((s) => s.id === sceneId);
    return idx >= 0 ? idx : 0;
  });

  const currentSceneNotes = computed<string[]>(() => {
    const sceneId = lines.value[current.value]?.sceneId;
    if (!sceneId) return [];
    const savedNotes = detail.value.context?.sceneNotes?.[sceneId];
    if (savedNotes?.length) return savedNotes;
    const scene = scenes.value.find((s) => s.id === sceneId);
    return scene?.direction ? [scene.direction] : [];
  });

  const formattedScriptText = computed<string>(() =>
    lines.value
      .map((line) => {
        const speaker = who(line)?.name || line.unresolvedName || line.publicName || '待确认';
        const dir = line.direction?.trim() ? `（${line.direction.trim()}）` : '';
        return `${speaker}${dir}：${line.body}`;
      })
      .join('\n')
  );

  const locate = (index: number, scrollIntoView = true): void => {
    if (!lines.value.length) return;
    const clamped = Math.max(0, Math.min(lines.value.length - 1, index));
    current.value = clamped;
    quoted.value = false;
    anchor.value = clamped;
    range.value = [clamped, clamped];
    if (scrollIntoView) {
      void nextTick(() => {
        const target = scrollRef.value?.querySelector<HTMLElement>(`[data-line="${clamped}"]`);
        target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    }
  };

  const quote = (index: number, extend = false): void => {
    if (!lines.value.length) return;
    const clamped = Math.max(0, Math.min(lines.value.length - 1, index));
    if (extend && quoted.value) {
      range.value = anchor.value <= clamped ? [anchor.value, clamped] : [clamped, anchor.value];
    } else {
      anchor.value = clamped;
      range.value = [clamped, clamped];
    }
    current.value = clamped;
    quoted.value = true;
  };

  const clearSelection = (): void => {
    quoted.value = false;
    range.value = [current.value, current.value];
  };

  const jump = (dir: 1 | -1): void => {
    if (!issues.value.length) return;
    const order = dir > 0 ? issues.value : [...issues.value].reverse();
    const next = order.find((i) => (dir > 0 ? i > current.value : i < current.value)) ?? order[0];
    locate(next);
  };

  const focusIssue = (kind: EpisodeIssueKind): void => {
    const matching = lines.value.flatMap((_line, idx) => (flags.value[idx]?.includes(kind) ? [idx] : []));
    if (!matching.length) return;
    const next = matching.find((idx) => idx > current.value) ?? matching[0];
    locate(next);
  };

  // 自动前进规则（D / D3）：当前句由待处理变为完全可配音时自动定位下一处问题句；若当前句仍有缺项则停留！
  watch(
    [current, () => flags.value[current.value]?.length ?? 0],
    ([idx, count], [prevIdx, prevCount]) => {
      if (idx === prevIdx && prevCount > 0 && count === 0 && issues.value.length > 0) {
        jump(1);
      }
    }
  );

  // 批量同署名提示条（不修改全局别名，只处理本集待确认句）
  const batchRows = computed<number[]>(() => {
    if (!batch.value) return [];
    const targetName = batch.value.speaker;
    return lines.value.flatMap((line, idx) =>
      line.characterId === null && line.unresolvedName === targetName ? [idx] : []
    );
  });

  const batchRole = computed<WorkCharacterSummary | undefined>(() =>
    batch.value ? castMap.value.get(batch.value.roleId) : undefined
  );

  const openBatch = (): void => {
    checkedBatchIds.value = batchRows.value.map((idx) => lines.value[idx].id);
    dialog.value = 'batch';
  };

  const applyBatch = async (): Promise<void> => {
    if (!batch.value || !checkedBatchIds.value.length || episode.value.scriptRev === null || isMutating.value) return;
    isMutating.value = true;
    try {
      const updated = await getEpisodesService().batchAssignSpeaker({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        lineIds: [...checkedBatchIds.value],
        characterId: batch.value.roleId,
      });
      detail.value = updated;
      dialog.value = '';
      batch.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '批量确认说话人失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleAssign = async (lineIndex: number, characterId: string): Promise<void> => {
    const targetLine = lines.value[lineIndex];
    if (!targetLine || episode.value.scriptRev === null || isMutating.value) return;
    const prevUnresolved = targetLine.characterId === null ? targetLine.unresolvedName : null;

    isMutating.value = true;
    try {
      const updated = await getEpisodesService().updateLine({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        lineId: targetLine.id,
        characterId,
      });
      current.value = lineIndex;
      detail.value = updated;
      if (prevUnresolved) {
        const remainingSame = updated.lines.some(
          (l) => l.characterId === null && l.unresolvedName === prevUnresolved
        );
        batch.value = remainingSame ? { speaker: prevUnresolved, roleId: characterId } : null;
      }
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '修改说话人失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleAddSpeaker = async (lineIndex: number, name: string): Promise<void> => {
    const targetLine = lines.value[lineIndex];
    const trimmed = name.trim();
    if (!targetLine || !trimmed || episode.value.scriptRev === null || isMutating.value) return;
    const prevUnresolved = targetLine.characterId === null ? targetLine.unresolvedName : null;

    isMutating.value = true;
    try {
      const updated = await getEpisodesService().updateLine({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        lineId: targetLine.id,
        newCharacterName: trimmed,
      });
      current.value = lineIndex;
      detail.value = updated;
      const assignedRoleId = updated.lines[lineIndex]?.characterId;
      if (prevUnresolved && assignedRoleId) {
        const remainingSame = updated.lines.some(
          (l) => l.characterId === null && l.unresolvedName === prevUnresolved
        );
        batch.value = remainingSame ? { speaker: prevUnresolved, roleId: assignedRoleId } : null;
      }
      await workbenchStore.syncAfterEpisodeChange(true, true);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '新建角色并归属失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const confirmDelivery = async (direction: string): Promise<void> => {
    const targetLine = lines.value[current.value];
    const trimmed = direction.trim();
    if (!targetLine || !trimmed || targetLine.direction === trimmed || episode.value.scriptRev === null || isMutating.value) {
      return;
    }

    isMutating.value = true;
    try {
      const updated = await getEpisodesService().updateLine({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        lineId: targetLine.id,
        direction: trimmed,
      });
      detail.value = updated;
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存演播指导失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleBindVoice = async (characterId: string, voice: VoiceActorOption): Promise<void> => {
    if (isMutating.value) return;
    isMutating.value = true;
    try {
      await workbenchStore.bindCharacterVoice({
        workId: work.value.id,
        characterId,
        voiceId: voice.id,
      });
      await onReload();
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '音色绑定失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleCastUpdated = async (): Promise<void> => {
    await onReload();
  };

  const handlePreviewCue = async (cue: EpisodeSoundCue): Promise<void> => {
    if (!cue.libraryItemId) return;
    await assetStore.ensureLoaded();
    const sfx = assetStore.sfxItems.find((item) => item.id === cue.libraryItemId);
    const bgm = assetStore.bgmItems.find((item) => item.id === cue.libraryItemId);
    const track = sfx ? assetStore.toSfxPlayerTrack(sfx) : bgm ? assetStore.toBgmPlayerTrack(bgm) : null;
    if (!track) {
      toast.info('未找到对应的本地素材音频');
      return;
    }
    if (player.isTrackActive(track.id)) {
      player.togglePlay();
      return;
    }
    try {
      if (!track.audioUrl && window.electronAPI?.library?.audio) {
        const bytes = await window.electronAPI.library.audio(cue.libraryItemId);
        track.audioUrl = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' }));
        track.releaseOnClose = true;
      }
      if (!track.audioUrl) {
        toast.info('该素材暂无本地可播音频');
        return;
      }
      player.playTrack(track);
    } catch {
      toast.error('素材试听加载失败，请重试');
    }
  };

  /**
   * 点击「生成配音」执行服务端权威复检（S7.3 阶段严禁任何付费语音请求，voiceRequests 恒为 0）。
   */
  const handleGeneratePrecheck = async (): Promise<void> => {
    if (isCheckingGenerate.value || episode.value.scriptRev === null) return;
    isCheckingGenerate.value = true;
    try {
      const result = await getEpisodesService().precheckGenerate(work.value.id, episode.value.id);
      if (!result.ok) {
        const firstIdx = result.firstIssueLineId
          ? (lineIndexById.value.get(result.firstIssueLineId) ?? issues.value[0] ?? 0)
          : (issues.value[0] ?? 0);
        locate(firstIdx);
        toast.info(`还有未确认的配音条件，已定位到第 ${firstIdx + 1} 句`);
        return;
      }
      toast.success('本集配音条件复检已全部通过（0 次语音请求），配音合成将在后续阶段接入');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '配音前复检失败，请重试。'));
    } finally {
      isCheckingGenerate.value = false;
    }
  };

  /**
   * 发起或继续 5 步单集准备任务（遵守重启不自动重发规则：仅首次新建或用户显式点击继续时触发）。
   */
  const runPrepare = async (resume?: { operationId: string; attempt: number }): Promise<void> => {
    const operationId = resume?.operationId ?? createOperationId();
    const nextAttempt = resume ? resume.attempt + 1 : 1;
    activePrepOp = operationId;
    activePrepAttempt = nextAttempt;

    prepareState.value = {
      operationId,
      attempt: nextAttempt,
      stepIndex: 0,
      status: 'running',
      completedChunks: detail.value.pendingPrepareRun?.completedChunks ?? 0,
      totalChunks: detail.value.pendingPrepareRun?.totalChunks ?? null,
      reason: null,
      message: '',
    };

    const result = await getEpisodesService().prepare({
      operationId,
      workId: work.value.id,
      episodeId: episode.value.id,
      resumeAttempt: resume?.attempt,
    });

    if (activePrepOp !== operationId || activePrepAttempt !== nextAttempt) return;

    if (result.state === 'succeeded') {
      prepareState.value = null;
      await onReload();
      await workbenchStore.syncAfterEpisodeChange(true, true);
      locate(issues.value[0] ?? 0);
      return;
    }

    prepareState.value = {
      operationId,
      attempt: result.attempt,
      stepIndex: prepareState.value?.stepIndex ?? 0,
      status: result.state === 'stale' ? 'failed' : result.state,
      completedChunks: result.completedChunks,
      totalChunks: result.totalChunks,
      reason: result.reason,
      message: result.message,
    };
    await onReload();
  };

  const handleStopPrepare = async (): Promise<void> => {
    if (!prepareState.value || prepareState.value.status !== 'running') return;
    await getEpisodesService().stopPrepare({
      workId: work.value.id,
      episodeId: episode.value.id,
      operationId: prepareState.value.operationId,
    });
  };

  const handleRetryPrepare = async (): Promise<void> => {
    const pending = detail.value.pendingPrepareRun;
    if (pending && pending.state === 'paused') {
      await runPrepare({ operationId: pending.operationId, attempt: pending.attempt });
    } else if (prepareState.value?.status === 'paused' && prepareState.value.reason !== 'CONFIG') {
      await runPrepare({ operationId: prepareState.value.operationId, attempt: prepareState.value.attempt });
    } else {
      await runPrepare();
    }
  };

  const handleBackToWork = (): void => {
    void router.push({ name: 'drama-detail', params: { dramaId: work.value.id } });
  };

  const handleOpenModelSettings = (): void => {
    appStore.openSettings('models');
  };

  let unsubscribeProgress: (() => void) | null = null;

  onMounted(() => {
    player.closePlayer();
    void voiceStore.ensureLoaded();
    void assetStore.ensureLoaded();

    unsubscribeProgress = getEpisodesService().onPrepareProgress((event: EpisodePrepareProgress) => {
      if (event.workId !== work.value.id || event.episodeId !== episode.value.id) return;
      if (event.operationId !== activePrepOp || event.attempt !== activePrepAttempt) return;
      prepareState.value = {
        operationId: event.operationId,
        attempt: event.attempt,
        stepIndex: event.stepIndex,
        status: event.status,
        completedChunks: event.completedChunks,
        totalChunks: event.totalChunks,
        reason: prepareState.value?.reason ?? null,
        message: event.message ?? prepareState.value?.message ?? '',
      };
    });

    if (episode.value.scriptRev === null) {
      const pending = detail.value.pendingPrepareRun;
      if (pending && pending.state === 'paused') {
        // 遵守重启不自动重发：展示已保存的断点与恢复入口
        prepareState.value = {
          operationId: pending.operationId,
          attempt: pending.attempt,
          stepIndex: 0,
          status: 'paused',
          completedChunks: pending.completedChunks,
          totalChunks: pending.totalChunks,
          reason: pending.reasonCode,
          message: pending.message,
        };
      } else {
        void runPrepare();
      }
    } else {
      locate(issues.value[0] ?? 0, false);
    }
  });

  // 从设置配好模型返回后，若因缺模型停住则自动开始准备，保留原稿不丢失
  watch(
    () => appStore.isSettingsOpen,
    (isOpen, wasOpen) => {
      if (
        wasOpen &&
        !isOpen &&
        episode.value.scriptRev === null &&
        prepareState.value?.reason === 'CONFIG' &&
        settingsStore.activeModel?.configured
      ) {
        void runPrepare();
      }
    }
  );

  onBeforeUnmount(() => {
    unsubscribeProgress?.();
    unsubscribeProgress = null;
    if (prepareState.value?.status === 'running') {
      void getEpisodesService().stopPrepare({
        workId: work.value.id,
        episodeId: episode.value.id,
        operationId: prepareState.value.operationId,
      });
    }
  });

  return {
    work,
    episode,
    lines,
    scenes,
    segments,
    segmentHeads,
    soundSummary,
    cuesByLineIndex,
    cueEndIndex,
    currentSceneIndex,
    currentSceneNotes,
    formattedScriptText,
    who,
    flags,
    issues,
    lineStatus,
    groups,
    current,
    quoted,
    range,
    dialog,
    showCast,
    isMutating,
    isCheckingGenerate,
    directorDraft,
    batch,
    batchRows,
    batchRole,
    checkedBatchIds,
    prepareState,
    player,
    locate,
    quote,
    clearSelection,
    jump,
    focusIssue,
    openBatch,
    applyBatch,
    handleAssign,
    handleAddSpeaker,
    confirmDelivery,
    handleBindVoice,
    handleCastUpdated,
    handlePreviewCue,
    handleGeneratePrecheck,
    handleStopPrepare,
    handleRetryPrepare,
    handleBackToWork,
    handleOpenModelSettings,
  };
};
