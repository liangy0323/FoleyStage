import { desktopBridge } from '@/services/modules/desktop';
import { planEffects, runEffects } from './effect-batch';
import { confirmDialog, toast, useAudioPlayer } from '@/composables';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import { useAppStore, useAssetLibraryStore, useSettingsStore, useVoiceLibraryStore, useWorkbenchStore } from '@/stores';
import type {
  AiPromptSendOptions,
  DirectorDiscussProgress,
  DirectorLineChange,
  DirectorProposal,
  EpisodeDirectorMessage,
  EpisodeIssueKind,
  EpisodeLine,
  EpisodeMixSummary,
  EpisodePrepareProgress,
  EpisodeProduceProgress,
  EpisodeSegment,
  EpisodeSoundCue,
  EpisodeStudioDetail,
  MixDialogSavePayload,
  SegmentHeadView,
  StudioIssueGroup,
  StudioMixEditorState,
  StudioPrepareViewState,
  StudioProduceProgressState,
  StudioProduceState,
  StudioTrialState,
  UseEpisodeStudioReturn,
  VoiceActorOption,
  WorkCharacterSummary,
} from '@/types';

const createOperationId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `prep-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

const ISSUE_LABELS: Record<EpisodeIssueKind, string> = {
  speaker: '说话人待确认',
  unbound: '未选音色',
  unavailable: '音色不可用',
  delivery: '缺演播指导',
  segment: '分段超限',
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
): UseEpisodeStudioReturn => {
  const router = useRouter();
  const appStore = useAppStore();
  const settingsStore = useSettingsStore();
  const workbenchStore = useWorkbenchStore();
  const voiceStore = useVoiceLibraryStore();
  const assetStore = useAssetLibraryStore();
  const player = useAudioPlayer();

  const detail = initialDetail;
  const scrollRef = useTemplateRef<HTMLElement>('scroll');
  const chatRef = useTemplateRef<HTMLElement>('chat');

  const current = ref(0);
  const quoted = ref(false);
  const anchor = ref(0);
  const range = ref<[number, number]>([0, 0]);
  const dialog = ref<'' | 'source' | 'batch' | 'scene' | 'history' | 'export'>('');
  const showCast = ref(false);
  const isMutating = ref(false);
  const isCheckingGenerate = ref(false);
  const directorDraft = ref('');
  const directorBusy = ref(false);
  const directorPhase = ref<'' | 'thinking' | 'streaming' | 'validating'>('');
  const directorProposal = ref<DirectorProposal | null>(null);
  const undoTargetRev = ref<number | null>(null);
  const mixEditor = ref<StudioMixEditorState | null>(null);
  const sceneSegment = ref<SegmentHeadView | null>(null);
  const sceneSoundDraft = ref('');
  const trialState = ref<StudioTrialState | null>(null);
  const produceState = ref<StudioProduceState | null>(null);
  const produceProgress = ref<StudioProduceProgressState | null>(null);
  const playingSegmentId = ref('');
  let activeDirectorOp = '';

  const selectedMixRev = ref<number | null>(initialDetail.value.episode.mixRev);
  const mixAudioPlaying = ref(false);
  const mixAudioLoading = ref(false);
  const mixAudioElapsedSec = ref(0);
  let mixAudioEl: HTMLAudioElement | null = null;
  let mixAudioUrl = '';
  let loadedMixRev: number | null = null;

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
  const mixes = computed<EpisodeMixSummary[]>(() => detail.value.mixes ?? []);
  const canRemixOnly = computed<boolean>(() => Boolean(detail.value.canRemixOnly));
  const soundCues = computed<EpisodeSoundCue[]>(() => detail.value.soundCues.filter((c) => c.decision !== 'skipped'));
  const directorMessages = computed<EpisodeDirectorMessage[]>(() => detail.value.directorMessages ?? []);

  const selectedMix = computed<EpisodeMixSummary | null>(() => {
    const list = mixes.value;
    if (!list.length) return null;
    if (selectedMixRev.value !== null) {
      const hit = list.find((m) => m.rev === selectedMixRev.value);
      if (hit) return hit;
    }
    return list.find((m) => m.isCurrent) ?? list[0] ?? null;
  });

  const mixAudioDurationSec = computed<number>(() => {
    if (!selectedMix.value) return 0;
    return Math.max(1, Math.round(selectedMix.value.durationMs / 1000));
  });

  const disposeMixAudio = (): void => {
    if (mixAudioEl) {
      mixAudioEl.pause();
      mixAudioEl.src = '';
      mixAudioEl = null;
    }
    if (mixAudioUrl) {
      URL.revokeObjectURL(mixAudioUrl);
      mixAudioUrl = '';
    }
    loadedMixRev = null;
    mixAudioPlaying.value = false;
    mixAudioElapsedSec.value = 0;
  };

  const pauseMixAudio = (): void => {
    if (mixAudioEl && !mixAudioEl.paused) {
      mixAudioEl.pause();
    }
    mixAudioPlaying.value = false;
  };

  const ensureMixAudioLoaded = async (rev: number): Promise<HTMLAudioElement | null> => {
    if (mixAudioEl && loadedMixRev === rev) return mixAudioEl;
    disposeMixAudio();
    mixAudioLoading.value = true;
    try {
      const bytes = await getEpisodesService().readMixAudio({
        workId: work.value.id,
        episodeId: episode.value.id,
        mixRev: rev,
      });
      const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' }));
      const audio = new Audio(url);
      audio.preload = 'auto';
      audio.addEventListener('timeupdate', () => {
        mixAudioElapsedSec.value = Math.floor(audio.currentTime || 0);
      });
      audio.addEventListener('ended', () => {
        mixAudioPlaying.value = false;
        mixAudioElapsedSec.value = 0;
      });
      audio.addEventListener('pause', () => {
        mixAudioPlaying.value = false;
      });
      audio.addEventListener('play', () => {
        mixAudioPlaying.value = true;
      });
      mixAudioUrl = url;
      mixAudioEl = audio;
      loadedMixRev = rev;
      return audio;
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '读取整集混音音频失败，请重试。'));
      return null;
    } finally {
      mixAudioLoading.value = false;
    }
  };

  const handleToggleMixPlay = async (): Promise<void> => {
    const target = selectedMix.value;
    if (!target || mixAudioLoading.value) return;
    if (mixAudioPlaying.value) {
      pauseMixAudio();
      return;
    }
    player.closePlayer();
    const audio = await ensureMixAudioLoaded(target.rev);
    if (!audio) return;
    try {
      await audio.play();
      mixAudioPlaying.value = true;
    } catch {
      mixAudioPlaying.value = false;
    }
  };

  const handleSeekMix = (seconds: number): void => {
    const clamped = Math.max(0, Math.min(mixAudioDurationSec.value, Math.round(seconds)));
    mixAudioElapsedSec.value = clamped;
    if (mixAudioEl) {
      mixAudioEl.currentTime = clamped;
    }
  };

  const handleRecovery = async (action: 'restore' | 'download' | 'acknowledge', requestId?: string) => {
    const { id: episodeId, scriptRev, mixRev } = episode.value;
    const workId = work.value.id;
    const target = selectedMix.value;
    if (isMutating.value || !scriptRev) return;
    if (
      action === 'restore' &&
      (!target ||
        !mixRev ||
        !(await confirmDialog({
          title: '恢复录音版本 ' + target.rev,
          message: '将同时恢复这版剧本和对应混音。原稿、其他版本与角色当前选声保持不变，不会重新合成。',
          confirmText: '恢复这一版',
        })))
    )
      return;
    if (
      action === 'acknowledge' &&
      !(await confirmDialog({
        type: 'danger',
        title: '已核对百炼账单？',
        message: '关闭回执后无法再下载这次结果。此次操作不会发起合成或退款，之后重新录制可能再次收费。',
        confirmText: '已核对，关闭回执',
      }))
    )
      return;
    isMutating.value = true;
    try {
      const updated = await getEpisodesService().recover(
        action === 'restore'
          ? { action, workId, episodeId, mixRev: target!.rev, baseMixRev: mixRev!, baseScriptRev: scriptRev }
          : { action, workId, episodeId, requestId: requestId! }
      );
      if (work.value.id !== workId || episode.value.id !== episodeId) return;
      if (action === 'restore') {
        disposeMixAudio();
        selectedMixRev.value = updated.episode.mixRev;
        directorProposal.value = null;
        undoTargetRev.value = null;
      }
      detail.value = updated;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success(
        action === 'download'
          ? '录音已下载，继续制作时将复用可用录音'
          : action === 'restore'
            ? '已恢复剧本与录音'
            : '已关闭回执，未重新合成'
      );
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '录音处理失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleSelectMixVersion = (mixRev: number): void => {
    if (selectedMixRev.value !== mixRev) {
      disposeMixAudio();
      selectedMixRev.value = mixRev;
    }
    dialog.value = '';
    toast.info(`已切换到版本 ${mixRev}，点击播放即可回听`);
  };

  const handleExportCompleted = async (updated: EpisodeStudioDetail): Promise<void> => {
    detail.value = updated;
    await workbenchStore.syncAfterEpisodeChange(true, false);
  };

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
    const limits = new Set(segments.value.filter((s) => s.limit).map((s) => s.firstLineId));
    return lines.value.map((line) => {
      const list: EpisodeIssueKind[] = [];
      if (limits.has(line.id)) list.push('segment');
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
        if (
          role.voicePreviewOnly ||
          catalogVoice?.previewOnly ||
          missingFromCatalog ||
          workspaceMismatch ||
          !role.voiceName
        ) {
          list.push('unavailable');
        }
      }
      if (!line.direction?.trim()) {
        list.push('delivery');
      }
      return list;
    });
  });

  const issues = computed<number[]>(() => flags.value.flatMap((row, index) => (row.length > 0 ? [index] : [])));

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
    const limited = segments.value.filter((seg) => seg.limit);
    if (limited.length)
      out.push({
        kind: 'segment',
        label: ISSUE_LABELS.segment,
        count: limited.length,
        unit: '段',
        first: limited[0].firstPosition - 1,
      });
    if (speakerLines.length) {
      out.push({
        kind: 'speaker',
        label: ISSUE_LABELS.speaker,
        count: speakerLines.length,
        unit: '句',
        first: speakerLines[0],
      });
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
      out.push({
        kind: 'delivery',
        label: ISSUE_LABELS.delivery,
        count: deliveryLines.length,
        unit: '句',
        first: deliveryLines[0],
      });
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

  const locate = (index: number, scrollIntoView = true, quoteTarget = false): void => {
    if (!lines.value.length) return;
    const clamped = Math.max(0, Math.min(lines.value.length - 1, index));
    current.value = clamped;
    quoted.value = quoteTarget;
    anchor.value = clamped;
    range.value = [clamped, clamped];
    if (scrollIntoView) {
      void nextTick(() => {
        const target = scrollRef.value?.querySelector<HTMLElement>(`[data-line="${clamped}"]`);
        target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    }
  };

  const focusedCueId = ref('');
  const pendingSounds = computed(() =>
    soundCues.value
      .filter((c) => c.decision === 'pending' && !c.autoGenerate)
      .sort((a, b) => (lineIndexById.value.get(a.startLineId) ?? 0) - (lineIndexById.value.get(b.startLineId) ?? 0))
  );
  const pendingEffects = computed(() => pendingSounds.value.filter((c) => c.kind !== 'bgm'));
  const scheduledEffects = computed(() =>
    soundCues.value.filter((c) => c.decision === 'pending' && c.autoGenerate && c.kind !== 'bgm')
  );
  const cuePosition = computed(() => pendingSounds.value.findIndex((c) => c.id === focusedCueId.value) + 1);
  const showCue = (cue?: EpisodeSoundCue) => {
    focusedCueId.value = cue?.id ?? '';
    if (!cue) return;
    locate(lineIndexById.value.get(cue.startLineId) ?? 0, false);
    void nextTick(() =>
      scrollRef.value
        ?.querySelector<HTMLElement>(`[data-cue-id="${CSS.escape(cue.id)}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    );
  };
  const focusSound = (step: number) => {
    const n = pendingSounds.value.length;
    if (n)
      showCue(pendingSounds.value[step === 0 ? 0 : ((cuePosition.value || (step < 0 ? 1 : 0)) - 1 + step + n) % n]);
  };
  const goToSounds = async () => {
    await handleCancelProduce();
    focusSound(0);
  };
  const setSoundChoice = async (cues: EpisodeSoundCue[], remove = false) => {
    if (isMutating.value || !cues.length || episode.value.scriptRev === null) return;
    const index = Math.max(
      0,
      pendingSounds.value.findIndex((c) => c.id === cues[0].id)
    );
    const scope = { workId: work.value.id, episodeId: episode.value.id, baseScriptRev: episode.value.scriptRev };
    isMutating.value = true;
    try {
      const result = remove
        ? await getEpisodesService().removeSoundCue({ ...scope, cueId: cues[0].id })
        : await getEpisodesService().skipPendingCues({ ...scope, generateCueIds: cues.map((c) => c.id) });
      detail.value = result.detail;
      undoTargetRev.value = result.previousScriptRev;
      showCue(pendingSounds.value[index] ?? pendingSounds.value[0]);
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存音效选择失败，请重试。'));
    } finally {
      isMutating.value = false;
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
    locate(next, true, true);
  };

  const focusIssue = (kind: EpisodeIssueKind): void => {
    const matching = lines.value.flatMap((_line, idx) => (flags.value[idx]?.includes(kind) ? [idx] : []));
    if (!matching.length) return;
    const next = matching.find((idx) => idx > current.value) ?? matching[0];
    locate(next, true, true);
  };

  // 自动前进规则（D / D3）：当前句由待处理变为完全可配音时自动定位下一处问题句；若当前句仍有缺项则停留！
  watch([current, () => flags.value[current.value]?.length ?? 0], ([idx, count], [prevIdx, prevCount]) => {
    if (idx === prevIdx && prevCount > 0 && count === 0 && issues.value.length > 0) {
      jump(1);
    }
  });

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
        const remainingSame = updated.lines.some((l) => l.characterId === null && l.unresolvedName === prevUnresolved);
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
        const remainingSame = updated.lines.some((l) => l.characterId === null && l.unresolvedName === prevUnresolved);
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
    if (
      !targetLine ||
      !trimmed ||
      targetLine.direction === trimmed ||
      episode.value.scriptRev === null ||
      isMutating.value
    ) {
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

  const effectBatch = ref({ count: 0, requests: 0, retries: 0, message: '', running: false, task: '' });
  let prepared: Awaited<ReturnType<typeof planEffects>>['entries'] = [];
  let planVersion = 0;
  let preparedRev: number | null = null;
  let stopRequested = false;
  let disposed = false;
  const stopEffects = () => {
    stopRequested = true;
  };
  const prepareEffects = async (version: number, seg?: SegmentHeadView) => {
    if (version !== planVersion) return;
    preparedRev = episode.value.scriptRev;
    effectBatch.value = { count: 0, requests: 0, retries: 0, message: '', running: false, task: '' };
    prepared = [];
    const cues = scheduledEffects.value.filter((c) => !seg || seg.lineIds.includes(c.startLineId));
    if (!cues.length) return;
    const { entries, requests, retries } = await planEffects(desktopBridge().speech, cues);
    if (version !== planVersion) return;
    prepared = entries;
    effectBatch.value = { ...effectBatch.value, count: entries.length, requests, retries };
  };
  const executeEffects = async () => {
    const scope = { workId: work.value.id, episodeId: episode.value.id };
    let rev = episode.value.scriptRev!;
    let target = prepared[0].cue;
    stopRequested = false;
    effectBatch.value.running = true;
    try {
      const current = await getEpisodesService().get(scope.workId, scope.episodeId);
      if (!current || current.episode.scriptRev !== preparedRev || preparedRev !== rev)
        throw new Error('剧本已变化，请重新核对制作范围。');
      await runEffects(
        desktopBridge().speech,
        prepared,
        () => stopRequested || disposed,
        (message, cue, task) => {
          target = cue;
          effectBatch.value.message = message;
          effectBatch.value.task = task;
        },
        async (cue, libraryItemId) => {
          const result = await getEpisodesService().saveSoundCue({
            ...scope,
            baseScriptRev: rev,
            libraryItemId,
            kind: 'sfx',
            cueId: cue.id,
            startLineId: cue.startLineId,
            endLineId: cue.endLineId,
            anchorKind: cue.anchorKind,
            gainDb: cue.gainDb,
            fadeInMs: cue.fadeInMs,
            fadeOutMs: cue.fadeOutMs,
            playMode: cue.playMode,
            waitBeforeNextLine: !!cue.waitBeforeLineId,
          });
          rev = result.detail.episode.scriptRev!;
          if (!disposed) detail.value = result.detail;
        }
      );
      if (stopRequested || disposed) throw new Error('已停止后续生成。');
      effectBatch.value.message = '音效已就绪，正在核对人声范围…';
      return rev;
    } catch (err) {
      if (!disposed) {
        trialState.value = null;
        produceState.value = null;
        showCue(target);
        toast.error(
          `第 ${(lineIndexById.value.get(target.startLineId) ?? 0) + 1} 句 · ${extractWorkErrorMessage(err, '请重试或移除此音效。')}`
        );
      }
      return null;
    } finally {
      effectBatch.value.running = false;
      effectBatch.value.task = '';
      void assetStore.loadCatalog();
      void workbenchStore.syncAfterEpisodeChange(true, false);
    }
  };
  const loadProducePlan = async (): Promise<void> => {
    if (episode.value.scriptRev === null) return;
    const version = ++planVersion;
    produceState.value = {
      loading: true,
      skippingCues: false,
      submitting: false,
      plan: null,
      error: '',
    };
    try {
      const plan = await getEpisodesService().planEpisodeProduce({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
      });
      if (!produceState.value) return;
      if (plan.ok) await prepareEffects(version);
      if (!produceState.value || version !== planVersion) return;
      if (!plan.ok && plan.firstIssueLineId && plan.code === 'LIMIT') {
        produceState.value = null;
        const updated = await getEpisodesService().get(work.value.id, episode.value.id);
        if (updated) detail.value = updated;
        locate(lineIndexById.value.get(plan.firstIssueLineId) ?? 0);
        toast.info(plan.message);
        return;
      }
      produceState.value = {
        ...produceState.value,
        loading: false,
        plan,
      };
    } catch (error) {
      if (!produceState.value) return;
      produceState.value = {
        ...produceState.value,
        loading: false,
        error: extractWorkErrorMessage(error, '生成整集配音预览失败，请重试。'),
      };
    }
  };

  /**
   * 点击「生成配音 / 更新混音」：先执行服务端权威复检，缺项定位首处问题句；全部就绪后展示新录/复用与计费确认框。
   */
  const handleGeneratePrecheck = async (): Promise<void> => {
    if (isCheckingGenerate.value || episode.value.scriptRev === null || produceProgress.value) return;
    isCheckingGenerate.value = true;
    try {
      const result = await getEpisodesService().precheckGenerate(work.value.id, episode.value.id);
      if (!result.ok) {
        if (result.issues.some((issue) => issue.kind === 'segment')) await onReload();
        const firstIdx = result.firstIssueLineId
          ? (lineIndexById.value.get(result.firstIssueLineId) ?? issues.value[0] ?? 0)
          : (issues.value[0] ?? 0);
        locate(firstIdx);
        toast.info(`还有未确认的配音条件，已定位到第 ${firstIdx + 1} 句`);
        return;
      }
      await loadProducePlan();
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '配音前复检失败，请重试。'));
    } finally {
      isCheckingGenerate.value = false;
    }
  };

  const handleRefreshProducePlan = async (): Promise<void> => {
    const prevPlan = produceState.value?.plan;
    if (prevPlan && prevPlan.ok && prevPlan.quoteId) {
      await getEpisodesService()
        .cancelProduceQuote({ workId: work.value.id, episodeId: episode.value.id, quoteId: prevPlan.quoteId })
        .catch(() => false);
    }
    await loadProducePlan();
  };

  const handleSkipPendingCuesInProduce = async (): Promise<void> => {
    const state = produceState.value;
    if (!state || state.skippingCues || state.submitting || episode.value.scriptRev === null) return;
    const prevPlan = state.plan;
    produceState.value = { ...state, skippingCues: true, error: '' };
    try {
      if (prevPlan && prevPlan.ok && prevPlan.quoteId) {
        await getEpisodesService()
          .cancelProduceQuote({ workId: work.value.id, episodeId: episode.value.id, quoteId: prevPlan.quoteId })
          .catch(() => false);
      }
      const res = await getEpisodesService().skipPendingCues({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
      });
      detail.value = res.detail;
      undoTargetRev.value = res.previousScriptRev;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      await loadProducePlan();
    } catch (error) {
      if (produceState.value) {
        produceState.value = {
          ...produceState.value,
          skippingCues: false,
          error: extractWorkErrorMessage(error, '略过待匹配素材失败，请重试。'),
        };
      }
    }
  };

  const handleCancelProduce = async (): Promise<void> => {
    planVersion++;
    const state = produceState.value;
    produceState.value = null;
    if (state?.plan && state.plan.ok && state.plan.quoteId && !state.submitting) {
      await getEpisodesService()
        .cancelProduceQuote({ workId: work.value.id, episodeId: episode.value.id, quoteId: state.plan.quoteId })
        .catch(() => false);
    }
  };

  const handleConfirmProduce = async (approveCost: boolean, consentToUpload: boolean): Promise<void> => {
    const state = produceState.value;
    if (!state || !state.plan || !state.plan.ok || state.submitting || episode.value.scriptRev === null) return;
    let plan = state.plan;
    if (
      plan.pendingCueLabels.length ||
      ((effectBatch.value.requests || plan.recordSegments.length) && !approveCost) ||
      (plan.recordSegments.length && !consentToUpload)
    )
      return;
    if (prepared.length) {
      produceState.value = { ...state, submitting: true };
      const scope = { workId: work.value.id, episodeId: episode.value.id };
      try {
        if (plan.quoteId) await getEpisodesService().cancelProduceQuote({ ...scope, quoteId: plan.quoteId });
        const baseScriptRev = await executeEffects();
        if (!baseScriptRev || disposed) return;
        const next = await getEpisodesService().planEpisodeProduce({ ...scope, baseScriptRev });
        if (disposed) return;
        const fingerprint = (item: typeof plan) =>
          JSON.stringify([
            item.mode,
            item.workspaceId,
            item.model,
            item.references,
            item.recordSegments,
            item.reuseSegments,
          ]);
        if (!next.ok || next.pendingCueLabels.length || fingerprint(plan) !== fingerprint(next)) {
          toast.info('制作范围已变化，请重新确认。');
          await loadProducePlan();
          return;
        }
        plan = next;
      } catch (err) {
        produceState.value = null;
        toast.error(extractWorkErrorMessage(err, '请重新核对制作范围。'));
        return;
      }
    }

    pauseMixAudio();
    player.closePlayer();
    produceState.value = null;
    produceProgress.value = {
      mode: plan.mode,
      stepIndex: 0,
      doneSegments: 0,
      totalSegments: plan.recordSegments.length,
      doneLines: 0,
      totalLines: plan.newLineCount,
      reusedLines: plan.reusedLineCount,
      message: plan.mode === 'remix_only' ? '正在核对可复用录音与素材…' : '正在校验参考干声与授权…',
    };

    try {
      const result = await getEpisodesService().confirmEpisodeProduce({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        mode: plan.mode,
        ...(plan.quoteId ? { quoteId: plan.quoteId } : {}),
        approveCost,
        consentToUpload,
      });

      produceProgress.value = null;

      if (result.state === 'ready') {
        detail.value = result.detail;
        disposeMixAudio();
        selectedMixRev.value = result.mix.rev;
        await workbenchStore.syncAfterEpisodeChange(true, false);
        toast.success(
          result.recordedCount === 0
            ? `已更新混音（版本 ${result.mix.rev}，新增人声请求为 0）`
            : `整集配音与混音完成（版本 ${result.mix.rev}，新录 ${result.recordedCount} 段 · 复用 ${result.reusedCount} 段）`
        );
        return;
      }

      if (result.detail) {
        detail.value = result.detail;
        await workbenchStore.syncAfterEpisodeChange(true, false);
      }
      if (!result.detail) await onReload();
      if (result.state === 'partial') {
        toast.info(result.message);
      } else {
        toast.error(result.message);
      }
    } catch (error) {
      produceProgress.value = null;
      await onReload();
      toast.error(extractWorkErrorMessage(error, '整集配音或混音失败，旧版录音已保留。'));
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

    activePrepOp = '';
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

  const scrollChatBottom = (): void => {
    void nextTick(() => {
      if (chatRef.value) {
        chatRef.value.scrollTop = chatRef.value.scrollHeight;
      }
    });
  };

  const proposalIsStale = computed<boolean>(
    () => Boolean(directorProposal.value) && directorProposal.value?.baseScriptRev !== episode.value.scriptRev
  );

  const proposalRangeLabel = computed<string>(() => {
    const proposal = directorProposal.value;
    if (!proposal || !proposal.changes.length) return '声音安排';
    const positions = proposal.changes.map((item) => item.linePosition).sort((a, b) => a - b);
    const first = positions[0];
    const last = positions[positions.length - 1];
    return first === last ? `第 ${first} 句` : `第 ${first}–${last} 句`;
  });

  const proposalManualChanges = computed<DirectorLineChange[]>(() =>
    (directorProposal.value?.changes ?? []).filter((item) => item.overwritesManual)
  );

  const proposalImpactLabel = computed<string>(() => {
    const proposal = directorProposal.value;
    if (!proposal) return '';
    if (!proposal.changes.length) return '只更新混音，无需返录人声';
    const segNumbers = segments.value
      .map((seg, idx) => ({ seg, number: idx + 1 }))
      .filter(({ seg }) => proposal.rerecordSegmentIds.includes(seg.id))
      .map(({ seg, number }) =>
        seg.firstPosition === seg.lastPosition
          ? `第 ${number} 段（第 ${seg.firstPosition} 句）`
          : `第 ${number} 段（第 ${seg.firstPosition}–${seg.lastPosition} 句）`
      );
    const segNote = segNumbers.length ? ` · 涉及连录范围：${segNumbers.join('、')}` : '';
    return episode.value.mixRev === null ? `采纳后用于首次录制${segNote}` : `采纳后需返录受影响连录段${segNote}`;
  });

  const canUndoDirector = computed<boolean>(
    () =>
      undoTargetRev.value !== null &&
      episode.value.scriptRev !== null &&
      undoTargetRev.value + 1 === episode.value.scriptRev &&
      !isMutating.value &&
      !directorBusy.value
  );

  const canToggleBreak = computed<boolean>(
    () => quoted.value && range.value[0] === range.value[1] && range.value[0] > 0
  );

  const isCurrentLineManualBreak = computed<boolean>(() => {
    const idx = range.value[0];
    const head = segmentHeads.value.get(idx);
    return Boolean(head && idx > 0);
  });

  const openMixEditor = (kind: 'sfx' | 'bgm', startIndex?: number, cue?: EpisodeSoundCue): void => {
    const baseStart =
      startIndex !== undefined
        ? startIndex
        : cue
          ? (lineIndexById.value.get(cue.startLineId) ?? current.value)
          : quoted.value
            ? range.value[0]
            : current.value;
    const baseEnd = cue ? cueEndIndex(cue) : quoted.value && kind === 'bgm' ? range.value[1] : baseStart;
    mixEditor.value = {
      kind,
      startIndex: Math.max(0, Math.min(lines.value.length - 1, baseStart)),
      endIndex: Math.max(baseStart, Math.min(lines.value.length - 1, baseEnd)),
      cue,
    };
  };

  const closeMixEditor = (): void => {
    mixEditor.value = null;
  };

  const handleSaveMixCue = async (payload: MixDialogSavePayload): Promise<void> => {
    const editorState = mixEditor.value;
    if (!editorState || episode.value.scriptRev === null || isMutating.value) return;
    isMutating.value = true;
    try {
      const oldCueIndex = pendingSounds.value.findIndex((c) => c.id === mixEditor.value?.cue?.id);
      const result = await getEpisodesService().saveSoundCue({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        cueId: editorState.cue?.id,
        kind: editorState.kind,
        libraryItemId: payload.libraryItemId,
        startLineId: payload.startLineId,
        endLineId: payload.endLineId,
        anchorKind: payload.anchorKind,
        waitBeforeNextLine: payload.waitBeforeNextLine,
        playMode: payload.playMode,
        gainDb: payload.gainDb,
        fadeInMs: payload.fadeInMs,
        fadeOutMs: payload.fadeOutMs,
      });
      detail.value = result.detail;
      undoTargetRev.value = result.previousScriptRev;
      if (mixEditor.value?.cue?.decision === 'pending') {
        const n = oldCueIndex;
        showCue(pendingSounds.value[n] ?? pendingSounds.value[0]);
      }
      mixEditor.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success(editorState.kind === 'bgm' ? '配乐安排已更新' : '音效安排已更新');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存声音安排失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleRemoveMixCue = async (): Promise<void> => {
    const cue = mixEditor.value?.cue;
    if (!cue || episode.value.scriptRev === null || isMutating.value) return;
    isMutating.value = true;
    try {
      const oldCueIndex = pendingSounds.value.findIndex((c) => c.id === mixEditor.value?.cue?.id);
      const result = await getEpisodesService().removeSoundCue({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        cueId: cue.id,
      });
      detail.value = result.detail;
      undoTargetRev.value = result.previousScriptRev;
      if (mixEditor.value?.cue?.decision === 'pending') {
        const n = oldCueIndex;
        showCue(pendingSounds.value[n] ?? pendingSounds.value[0]);
      }
      mixEditor.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success(cue.kind === 'bgm' ? '已移除本段配乐' : '已移除本处音效');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '移除声音安排失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleToggleSegmentBreak = async (fitLimits = false): Promise<void> => {
    if ((!fitLimits && !canToggleBreak.value) || episode.value.scriptRev === null || isMutating.value) return;
    const targetLine = lines.value[range.value[0]];
    if (!targetLine) return;
    isMutating.value = true;
    try {
      const result = await getEpisodesService().toggleSegmentBreak({
        fitLimits,
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        lineId: targetLine.id,
      });
      detail.value = result.detail;
      undoTargetRev.value = result.previousScriptRev;
      clearSelection();
      await workbenchStore.syncAfterEpisodeChange(true, false);
      if (fitLimits && issues.value.length) locate(issues.value[0]);
      else if (fitLimits) locate(targetLine.position - 1);
      toast.success(fitLimits ? '已按建议拆分超限段，可撤销。请重新确认制作范围。' : '已更新连录段切分');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '调整分段失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const openSceneSoundDialog = (seg: SegmentHeadView): void => {
    sceneSegment.value = seg;
    sceneSoundDraft.value = seg.sceneSound ?? '';
    dialog.value = 'scene';
  };

  const handleSaveSceneSound = async (): Promise<void> => {
    if (!sceneSegment.value || episode.value.scriptRev === null || isMutating.value) return;
    isMutating.value = true;
    try {
      const result = await getEpisodesService().updateSegmentSound({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        segmentId: sceneSegment.value.id,
        sceneSound: sceneSoundDraft.value.trim() || null,
      });
      detail.value = result.detail;
      undoTargetRev.value = result.previousScriptRev;
      dialog.value = '';
      sceneSegment.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success('随段场景声音已保存');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存场景声音失败，请重试。'));
    } finally {
      isMutating.value = false;
    }
  };

  const openSegmentTrial = async (seg: SegmentHeadView, forceRerecord = false): Promise<void> => {
    if (episode.value.scriptRev === null) return;
    const version = ++planVersion;
    trialState.value = {
      segment: seg,
      forceRerecord,
      loading: true,
      submitting: false,
      plan: null,
      error: '',
    };
    try {
      const plan = await getEpisodesService().planSegmentTrial({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        segmentId: seg.id,
        forceRerecord,
      });
      if (plan.ok) await prepareEffects(version, seg);
      if (version !== planVersion) return;
      if (!trialState.value || trialState.value.segment.id !== seg.id) return;
      trialState.value = {
        ...trialState.value,
        loading: false,
        plan,
      };
    } catch (error) {
      if (!trialState.value || trialState.value.segment.id !== seg.id) return;
      trialState.value = {
        ...trialState.value,
        loading: false,
        error: extractWorkErrorMessage(error, '检查单段试制条件失败，请重试。'),
      };
    }
  };

  const handleRefreshTrialPlan = async (): Promise<void> => {
    if (!trialState.value) return;
    const prevPlan = trialState.value.plan;
    if (prevPlan && prevPlan.ok && prevPlan.quoteId) {
      await getEpisodesService()
        .cancelTrialQuote({ workId: work.value.id, episodeId: episode.value.id, quoteId: prevPlan.quoteId })
        .catch(() => false);
    }
    await openSegmentTrial(trialState.value.segment, true);
  };

  const handleCancelTrial = async (): Promise<void> => {
    planVersion++;
    const state = trialState.value;
    trialState.value = null;
    if (state?.plan && state.plan.ok && state.plan.quoteId && !state.submitting) {
      await getEpisodesService()
        .cancelTrialQuote({ workId: work.value.id, episodeId: episode.value.id, quoteId: state.plan.quoteId })
        .catch(() => false);
    }
  };

  const handleConfirmTrial = async (approveCost: boolean, consentToUpload: boolean): Promise<void> => {
    const state = trialState.value;
    if (
      !state?.plan?.ok ||
      state.submitting ||
      (!state.plan.reused && (!approveCost || !consentToUpload)) ||
      (effectBatch.value.requests && !approveCost)
    )
      return;
    trialState.value = { ...state, submitting: true, error: '' };
    let plan = state.plan;
    try {
      if (prepared.length) {
        const scope = { workId: work.value.id, episodeId: episode.value.id };
        if (plan.quoteId) await getEpisodesService().cancelTrialQuote({ ...scope, quoteId: plan.quoteId });
        const baseScriptRev = await executeEffects();
        if (!baseScriptRev || disposed) return;
        if (plan.reused) {
          trialState.value = null;
          await handlePlaySegmentTrial(state.segment);
          return;
        }
        const next = await getEpisodesService().planSegmentTrial({
          ...scope,
          baseScriptRev,
          segmentId: state.segment.id,
          forceRerecord: state.forceRerecord,
        });
        if (disposed) return;
        const fingerprint = (item: typeof plan) =>
          JSON.stringify([item.reused, item.workspaceId, item.model, item.references, item.compiledPreview]);
        if (!next.ok || fingerprint(plan) !== fingerprint(next)) {
          toast.info('本段范围已变化，请重新确认。');
          await openSegmentTrial(state.segment, state.forceRerecord);
          return;
        }
        plan = next;
        prepared = [];
        effectBatch.value.message = '';
        trialState.value = { ...trialState.value!, plan };
      }
      const result = await getEpisodesService().confirmSegmentTrial({
        workId: work.value.id,
        episodeId: episode.value.id,
        quoteId: plan.quoteId,
        approveCost,
        consentToUpload,
      });
      if (result.state === 'ready') {
        detail.value = result.detail;
        trialState.value = null;
        await workbenchStore.syncAfterEpisodeChange(true, false);
        toast.success(`第 ${state.segment.number} 段试制完成，现可直接回听`);
        return;
      }
      await onReload();
      if (trialState.value) {
        trialState.value = {
          ...trialState.value,
          submitting: false,
          error: result.message,
        };
      }
    } catch (error) {
      if (trialState.value) {
        trialState.value = {
          ...trialState.value,
          submitting: false,
          error: extractWorkErrorMessage(error, '执行单段试制失败，请核对回执。'),
        };
      }
    }
  };

  const handlePlaySegmentTrial = async (seg: SegmentHeadView): Promise<void> => {
    const rec = seg.recording;
    if (!rec) return;
    const trackId = `segment-trial-${rec.requestId}`;
    if (player.isTrackActive(trackId)) {
      player.togglePlay();
      return;
    }
    try {
      pauseMixAudio();
      const bytes = await getEpisodesService().readSegmentAudio({
        workId: work.value.id,
        episodeId: episode.value.id,
        requestId: rec.requestId,
      });
      const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'audio/wav' }));
      playingSegmentId.value = seg.id;
      player.playTrack({
        id: trackId,
        title: `${work.value.title} · 第 ${seg.number} 段试制`,
        subtitle: `第 ${seg.firstPosition}–${seg.lastPosition} 句 · ${seg.names}`,
        audioUrl: url,
        duration: Math.max(0.1, rec.durationMs / 1000),
        releaseOnClose: true,
      });
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '读取本段试制音频失败，请重试。'));
    }
  };

  const handleDirectorDiscuss = async (text: string, options: AiPromptSendOptions): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || directorBusy.value || isMutating.value || episode.value.scriptRev === null) return;

    const opId = createOperationId();
    activeDirectorOp = opId;
    directorBusy.value = true;
    directorPhase.value = '';
    const backup = directorDraft.value;
    directorDraft.value = '';

    const selectedLineIds = quoted.value
      ? lines.value.slice(range.value[0], range.value[1] + 1).map((line) => line.id)
      : [];

    try {
      const result = await getEpisodesService().directorDiscuss({
        operationId: opId,
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: episode.value.scriptRev,
        request: trimmed,
        selectedLineIds,
        providerId: options.providerId || undefined,
        model: options.model || undefined,
        effort: options.effort ?? null,
      });

      if (activeDirectorOp !== opId) return;

      if (result.state === 'succeeded') {
        detail.value = {
          ...detail.value,
          directorMessages: [...detail.value.directorMessages, result.authorMessage, result.assistantMessage],
        };
        directorProposal.value = result.proposal;
        scrollChatBottom();
        return;
      }

      directorDraft.value = backup;
      if (result.state === 'cancelled') {
        toast.info(result.message || '已停止本次讨论，剧本保持原样');
      } else if (result.code === 'CONFIG') {
        toast.info(result.message);
        appStore.openSettings('models');
      } else {
        toast.error(result.message || '与 AI 导演沟通失败，原剧本未变动。');
      }
    } catch (error) {
      if (activeDirectorOp !== opId) return;
      directorDraft.value = backup;
      toast.error(extractWorkErrorMessage(error, '与 AI 导演沟通失败，原剧本未变动。'));
    } finally {
      if (activeDirectorOp === opId) {
        directorBusy.value = false;
        directorPhase.value = '';
        activeDirectorOp = '';
      }
    }
  };

  const handleDirectorStop = async (): Promise<void> => {
    if (!directorBusy.value || !activeDirectorOp) return;
    await getEpisodesService().directorStop({
      workId: work.value.id,
      episodeId: episode.value.id,
      operationId: activeDirectorOp,
    });
  };

  const handleDiscardProposal = (): void => {
    directorProposal.value = null;
  };

  const handleAcceptProposal = async (): Promise<void> => {
    const proposal = directorProposal.value;
    if (!proposal || episode.value.scriptRev === null || isMutating.value || directorBusy.value) return;

    if (proposal.baseScriptRev !== episode.value.scriptRev) {
      toast.info('本集剧本已更新，旧提案不能覆盖最新修改，请基于最新版重新讨论');
      directorProposal.value = null;
      return;
    }

    isMutating.value = true;
    try {
      const result = await getEpisodesService().directorAccept({
        workId: work.value.id,
        episodeId: episode.value.id,
        baseScriptRev: proposal.baseScriptRev,
        proposalId: proposal.id,
        soundChanges: proposal.soundChanges?.map(({ label: _label, ...patch }) => patch),
        changes: proposal.changes.map((item) => ({
          lineId: item.lineId,
          direction: item.direction,
          ...(item.expression !== undefined ? { expression: item.expression } : {}),
          ...(item.intent !== undefined ? { intent: item.intent } : {}),
          ...(item.gapAfterMs !== undefined ? { gapAfterMs: item.gapAfterMs } : {}),
        })),
      });
      detail.value = result.detail;
      undoTargetRev.value = result.previousScriptRev;
      directorProposal.value = null;
      const firstLineIdx = proposal.changes[0] ? lineIndexById.value.get(proposal.changes[0].lineId) : undefined;
      if (firstLineIdx !== undefined) {
        locate(firstLineIdx, true, false);
      }
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success('已采纳导演调整，可撤销');
    } catch (error) {
      const msg = extractWorkErrorMessage(error, '采纳演法调整失败，原剧本未变动。');
      if (msg.includes('旧提案') || msg.includes('已更新')) {
        directorProposal.value = null;
      }
      toast.error(msg);
    } finally {
      isMutating.value = false;
    }
  };

  const handleUndoDirector = async (): Promise<void> => {
    if (undoTargetRev.value === null || episode.value.scriptRev === null || isMutating.value || directorBusy.value) {
      return;
    }

    isMutating.value = true;
    try {
      const updated = await getEpisodesService().directorUndo({
        workId: work.value.id,
        episodeId: episode.value.id,
        currentScriptRev: episode.value.scriptRev,
        targetScriptRev: undoTargetRev.value,
      });
      detail.value = updated;
      undoTargetRev.value = null;
      directorProposal.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success('已撤销上次演法调整');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '撤销演法调整失败，原剧本未变动。'));
    } finally {
      isMutating.value = false;
    }
  };

  const handleBackToWork = (): void => {
    void router.push({ name: 'drama-detail', params: { dramaId: work.value.id } });
  };

  const handleOpenModelSettings = (): void => {
    appStore.openSettings('models');
  };

  let unsubscribeProgress: (() => void) | null = null;
  let unsubscribeDirectorProgress: (() => void) | null = null;
  let unsubscribeProduceProgress: (() => void) | null = null;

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
        message: event.message ?? '',
        draft: event.draft,
        updatedAt: event.updatedAt,
      };
    });

    unsubscribeDirectorProgress = getEpisodesService().onDirectorProgress((event: DirectorDiscussProgress) => {
      if (event.workId !== work.value.id || event.episodeId !== episode.value.id) return;
      if (event.operationId !== activeDirectorOp) return;
      directorPhase.value = event.phase;
    });

    unsubscribeProduceProgress = getEpisodesService().onProduceProgress((event: EpisodeProduceProgress) => {
      if (event.workId !== work.value.id || event.episodeId !== episode.value.id) return;
      if (!produceProgress.value) return;
      produceProgress.value = {
        ...produceProgress.value,
        mode: event.mode,
        stepIndex: event.stepIndex,
        doneSegments: event.doneSegments,
        totalSegments: event.totalSegments,
        doneLines: event.doneLines,
        totalLines: event.totalLines,
        message: event.message ?? produceProgress.value.message,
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
      scrollChatBottom();
    }
  });

  // 剧本发生手工变动后，若存在旧的撤销点则自动清除，避免撤销错版本
  watch(
    () => episode.value.scriptRev,
    (nextRev, prevRev) => {
      if (prevRev !== null && nextRev !== null && nextRev !== prevRev) {
        if (playingSegmentId.value) {
          const rec = segments.value.find((seg) => seg.id === playingSegmentId.value)?.recording;
          if (rec && player.isTrackActive('segment-trial-' + rec.requestId)) player.closePlayer();
          playingSegmentId.value = '';
        }
        if (undoTargetRev.value !== null && undoTargetRev.value !== prevRev) {
          undoTargetRev.value = null;
        }
      }
    }
  );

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

  watch(
    () => episode.value.mixRev,
    (nextMixRev) => {
      if (nextMixRev !== null && selectedMixRev.value === null) {
        selectedMixRev.value = nextMixRev;
      }
    }
  );

  onBeforeUnmount(() => {
    planVersion++;
    disposed = true;
    stopEffects();
    disposeMixAudio();
    unsubscribeProgress?.();
    unsubscribeProgress = null;
    unsubscribeDirectorProgress?.();
    unsubscribeDirectorProgress = null;
    unsubscribeProduceProgress?.();
    unsubscribeProduceProgress = null;
    if (prepareState.value?.status === 'running') {
      void getEpisodesService().stopPrepare({
        workId: work.value.id,
        episodeId: episode.value.id,
        operationId: prepareState.value.operationId,
      });
    }
    if (directorBusy.value && activeDirectorOp) {
      void getEpisodesService().directorStop({
        workId: work.value.id,
        episodeId: episode.value.id,
        operationId: activeDirectorOp,
      });
    }
  });

  return {
    work,
    episode,
    lines,
    scenes,
    segments,
    mixes,
    canRemixOnly,
    selectedMix,
    mixAudioPlaying,
    mixAudioLoading,
    mixAudioElapsedSec,
    mixAudioDurationSec,
    segmentHeads,
    soundSummary,
    pendingSounds,
    pendingEffects,
    scheduledEffects,
    focusedCueId,
    focusSound,
    setSoundChoice,
    cuePosition,
    goToSounds,
    effectBatch,
    stopEffects,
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
    directorMessages,
    directorBusy,
    directorPhase,
    directorProposal,
    proposalIsStale,
    proposalRangeLabel,
    proposalImpactLabel,
    proposalManualChanges,
    canUndoDirector,
    mixEditor,
    sceneSegment,
    sceneSoundDraft,
    trialState,
    produceState,
    produceProgress,
    playingSegmentId,
    canToggleBreak,
    isCurrentLineManualBreak,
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
    handleRefreshProducePlan,
    handleSkipPendingCuesInProduce,
    handleCancelProduce,
    handleConfirmProduce,
    handleToggleMixPlay,
    handleSeekMix,
    handleRecovery,
    handleSelectMixVersion,
    handleExportCompleted,
    handleStopPrepare,
    handleRetryPrepare,
    handleBackToWork,
    handleOpenModelSettings,
    handleDirectorDiscuss,
    handleDirectorStop,
    handleDiscardProposal,
    handleAcceptProposal,
    handleUndoDirector,
    openMixEditor,
    closeMixEditor,
    handleSaveMixCue,
    handleRemoveMixCue,
    handleToggleSegmentBreak,
    openSceneSoundDialog,
    handleSaveSceneSound,
    openSegmentTrial,
    handleRefreshTrialPlan,
    handleCancelTrial,
    handleConfirmTrial,
    handlePlaySegmentTrial,
  };
};
