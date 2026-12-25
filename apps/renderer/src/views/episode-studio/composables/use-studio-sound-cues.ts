import { toast } from '@/composables';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import { useAssetLibraryStore, useWorkbenchStore } from '@/stores';
import type { EpisodeLine, EpisodeSoundCue, EpisodeStudioDetail } from '@foleystage/shared';
import type {
  AudioPlayerController,
  MixDialogSavePayload,
  StudioMixEditorState,
  UseEpisodeStudioReturn,
} from '@/types';

/**
 * 导演台声音安排子逻辑：音效/配乐统计、待匹配定位与批量选择、声音安排编辑弹窗与本地试听。
 */
export const useStudioSoundCues = (deps: {
  detail: Ref<EpisodeStudioDetail>;
  work: ComputedRef<EpisodeStudioDetail['work']>;
  episode: ComputedRef<EpisodeStudioDetail['episode']>;
  lines: ComputedRef<EpisodeLine[]>;
  lineIndexById: ComputedRef<Map<string, number>>;
  scrollRef: Readonly<Ref<HTMLElement | null>>;
  current: Ref<number>;
  quoted: Ref<boolean>;
  range: Ref<[number, number]>;
  isMutating: Ref<boolean>;
  undoTargetRev: Ref<number | null>;
  player: AudioPlayerController;
  locate: (index: number, scrollIntoView?: boolean, quoteTarget?: boolean) => void;
}): Pick<
  UseEpisodeStudioReturn,
  | 'soundSummary'
  | 'cuesByLineIndex'
  | 'pendingSounds'
  | 'pendingEffects'
  | 'scheduledEffects'
  | 'focusedCueId'
  | 'cuePosition'
  | 'focusSound'
  | 'setSoundChoice'
  | 'cueEndIndex'
  | 'mixEditor'
  | 'openMixEditor'
  | 'closeMixEditor'
  | 'handleSaveMixCue'
  | 'handleRemoveMixCue'
  | 'handlePreviewCue'
> & {
  soundCues: ComputedRef<EpisodeSoundCue[]>;
  showCue: (cue?: EpisodeSoundCue) => void;
} => {
  const assetStore = useAssetLibraryStore();
  const workbenchStore = useWorkbenchStore();

  const mixEditor = ref<StudioMixEditorState | null>(null);
  const focusedCueId = ref('');

  const soundCues = computed<EpisodeSoundCue[]>(() =>
    deps.detail.value.soundCues.filter((c) => c.decision !== 'skipped')
  );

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
      const idx = deps.lineIndexById.value.get(cue.startLineId);
      if (idx === undefined) continue;
      const list = map.get(idx) ?? [];
      list.push(cue);
      map.set(idx, list);
    }
    return map;
  });

  const cueEndIndex = (cue: EpisodeSoundCue): number => {
    if (cue.endLineId) {
      const idx = deps.lineIndexById.value.get(cue.endLineId);
      if (idx !== undefined) return idx;
    }
    return deps.lineIndexById.value.get(cue.startLineId) ?? 0;
  };

  const pendingSounds = computed<EpisodeSoundCue[]>(() =>
    soundCues.value
      .filter((c) => c.decision === 'pending' && !c.autoGenerate)
      .sort(
        (a, b) =>
          (deps.lineIndexById.value.get(a.startLineId) ?? 0) - (deps.lineIndexById.value.get(b.startLineId) ?? 0)
      )
  );

  const pendingEffects = computed<EpisodeSoundCue[]>(() => pendingSounds.value.filter((c) => c.kind !== 'bgm'));

  const scheduledEffects = computed<EpisodeSoundCue[]>(() =>
    soundCues.value.filter((c) => c.decision === 'pending' && c.autoGenerate && c.kind !== 'bgm')
  );

  const cuePosition = computed<number>(() => pendingSounds.value.findIndex((c) => c.id === focusedCueId.value) + 1);

  const showCue = (cue?: EpisodeSoundCue): void => {
    focusedCueId.value = cue?.id ?? '';
    if (!cue) return;
    deps.locate(deps.lineIndexById.value.get(cue.startLineId) ?? 0, false);
    void nextTick(() =>
      deps.scrollRef.value
        ?.querySelector<HTMLElement>(`[data-cue-id="${CSS.escape(cue.id)}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    );
  };

  const focusSound = (step: number): void => {
    const n = pendingSounds.value.length;
    if (n) {
      showCue(pendingSounds.value[step === 0 ? 0 : ((cuePosition.value || (step < 0 ? 1 : 0)) - 1 + step + n) % n]);
    }
  };

  const setSoundChoice = async (cues: EpisodeSoundCue[], remove = false): Promise<void> => {
    if (deps.isMutating.value || !cues.length || deps.episode.value.scriptRev === null) return;
    const index = Math.max(
      0,
      pendingSounds.value.findIndex((c) => c.id === cues[0].id)
    );
    const scope = {
      workId: deps.work.value.id,
      episodeId: deps.episode.value.id,
      baseScriptRev: deps.episode.value.scriptRev,
    };
    deps.isMutating.value = true;
    try {
      const result = remove
        ? await getEpisodesService().removeSoundCue({ ...scope, cueId: cues[0].id })
        : await getEpisodesService().skipPendingCues({ ...scope, generateCueIds: cues.map((c) => c.id) });
      deps.detail.value = result.detail;
      deps.undoTargetRev.value = result.previousScriptRev;
      showCue(pendingSounds.value[index] ?? pendingSounds.value[0]);
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存音效选择失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const openMixEditor = (kind: 'sfx' | 'bgm', startIndex?: number, cue?: EpisodeSoundCue): void => {
    const baseStart =
      startIndex !== undefined
        ? startIndex
        : cue
          ? (deps.lineIndexById.value.get(cue.startLineId) ?? deps.current.value)
          : deps.quoted.value
            ? deps.range.value[0]
            : deps.current.value;
    const baseEnd = cue ? cueEndIndex(cue) : deps.quoted.value && kind === 'bgm' ? deps.range.value[1] : baseStart;
    mixEditor.value = {
      kind,
      startIndex: Math.max(0, Math.min(deps.lines.value.length - 1, baseStart)),
      endIndex: Math.max(baseStart, Math.min(deps.lines.value.length - 1, baseEnd)),
      cue,
    };
  };

  const closeMixEditor = (): void => {
    mixEditor.value = null;
  };

  const handleSaveMixCue = async (payload: MixDialogSavePayload): Promise<void> => {
    const editorState = mixEditor.value;
    if (!editorState || deps.episode.value.scriptRev === null || deps.isMutating.value) return;
    deps.isMutating.value = true;
    try {
      const oldCueIndex = pendingSounds.value.findIndex((c) => c.id === mixEditor.value?.cue?.id);
      const result = await getEpisodesService().saveSoundCue({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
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
      deps.detail.value = result.detail;
      deps.undoTargetRev.value = result.previousScriptRev;
      if (mixEditor.value?.cue?.decision === 'pending') {
        showCue(pendingSounds.value[oldCueIndex] ?? pendingSounds.value[0]);
      }
      mixEditor.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success(editorState.kind === 'bgm' ? '配乐安排已更新' : '音效安排已更新');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存声音安排失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const handleRemoveMixCue = async (): Promise<void> => {
    const cue = mixEditor.value?.cue;
    if (!cue || deps.episode.value.scriptRev === null || deps.isMutating.value) return;
    deps.isMutating.value = true;
    try {
      const oldCueIndex = pendingSounds.value.findIndex((c) => c.id === mixEditor.value?.cue?.id);
      const result = await getEpisodesService().removeSoundCue({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        cueId: cue.id,
      });
      deps.detail.value = result.detail;
      deps.undoTargetRev.value = result.previousScriptRev;
      if (mixEditor.value?.cue?.decision === 'pending') {
        showCue(pendingSounds.value[oldCueIndex] ?? pendingSounds.value[0]);
      }
      mixEditor.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success(cue.kind === 'bgm' ? '已移除本段配乐' : '已移除本处音效');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '移除声音安排失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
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
    if (deps.player.isTrackActive(track.id)) {
      deps.player.togglePlay();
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
      deps.player.playTrack(track);
    } catch {
      toast.error('素材试听加载失败，请重试');
    }
  };

  return {
    soundCues,
    soundSummary,
    cuesByLineIndex,
    pendingSounds,
    pendingEffects,
    scheduledEffects,
    focusedCueId,
    cuePosition,
    showCue,
    focusSound,
    setSoundChoice,
    cueEndIndex,
    mixEditor,
    openMixEditor,
    closeMixEditor,
    handleSaveMixCue,
    handleRemoveMixCue,
    handlePreviewCue,
  };
};
