import { toast } from '@/composables';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import { useAppStore, useWorkbenchStore } from '@/stores';
import type {
  DirectorDiscussProgress,
  DirectorLineChange,
  DirectorProposal,
  EpisodeDirectorMessage,
  EpisodeLine,
  EpisodeSegment,
  EpisodeStudioDetail,
} from '@foleystage/shared';
import type { AiPromptSendOptions, UseEpisodeStudioReturn } from '@/types';

const createOperationId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `dir-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

/**
 * 导演台 AI 导演对话子逻辑：提问、停止、流式阶段展示、提案核验与采纳/丢弃/撤销。
 */
export const useStudioDirector = (deps: {
  detail: Ref<EpisodeStudioDetail>;
  work: ComputedRef<EpisodeStudioDetail['work']>;
  episode: ComputedRef<EpisodeStudioDetail['episode']>;
  lines: ComputedRef<EpisodeLine[]>;
  segments: ComputedRef<EpisodeSegment[]>;
  lineIndexById: ComputedRef<Map<string, number>>;
  chatRef: Readonly<Ref<HTMLElement | null>>;
  quoted: Ref<boolean>;
  range: Ref<[number, number]>;
  isMutating: Ref<boolean>;
  undoTargetRev: Ref<number | null>;
  locate: (index: number, scrollIntoView?: boolean, quoteTarget?: boolean) => void;
}): Pick<
  UseEpisodeStudioReturn,
  | 'directorDraft'
  | 'directorMessages'
  | 'directorBusy'
  | 'directorPhase'
  | 'directorProposal'
  | 'proposalIsStale'
  | 'proposalRangeLabel'
  | 'proposalImpactLabel'
  | 'proposalManualChanges'
  | 'canUndoDirector'
  | 'handleDirectorDiscuss'
  | 'handleDirectorStop'
  | 'handleDiscardProposal'
  | 'handleAcceptProposal'
  | 'handleUndoDirector'
> & {
  scrollChatBottom: () => void;
  subscribeDirectorProgress: () => () => void;
  stopDirectorIfBusy: () => void;
} => {
  const appStore = useAppStore();
  const workbenchStore = useWorkbenchStore();

  const directorDraft = ref('');
  const directorBusy = ref(false);
  const directorPhase = ref<'' | 'thinking' | 'streaming' | 'validating'>('');
  const directorProposal = ref<DirectorProposal | null>(null);
  let activeDirectorOp = '';

  const directorMessages = computed<EpisodeDirectorMessage[]>(() => deps.detail.value.directorMessages ?? []);

  const scrollChatBottom = (): void => {
    void nextTick(() => {
      if (deps.chatRef.value) {
        deps.chatRef.value.scrollTop = deps.chatRef.value.scrollHeight;
      }
    });
  };

  const proposalIsStale = computed<boolean>(
    () => Boolean(directorProposal.value) && directorProposal.value?.baseScriptRev !== deps.episode.value.scriptRev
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
    const segNumbers = deps.segments.value
      .map((seg, idx) => ({ seg, number: idx + 1 }))
      .filter(({ seg }) => proposal.rerecordSegmentIds.includes(seg.id))
      .map(({ seg, number }) =>
        seg.firstPosition === seg.lastPosition
          ? `第 ${number} 段（第 ${seg.firstPosition} 句）`
          : `第 ${number} 段（第 ${seg.firstPosition}–${seg.lastPosition} 句）`
      );
    const segNote = segNumbers.length ? ` · 涉及连录范围：${segNumbers.join('、')}` : '';
    return deps.episode.value.mixRev === null ? `采纳后用于首次录制${segNote}` : `采纳后需返录受影响连录段${segNote}`;
  });

  const canUndoDirector = computed<boolean>(
    () =>
      deps.undoTargetRev.value !== null &&
      deps.episode.value.scriptRev !== null &&
      deps.undoTargetRev.value + 1 === deps.episode.value.scriptRev &&
      !deps.isMutating.value &&
      !directorBusy.value
  );

  const handleDirectorDiscuss = async (text: string, options: AiPromptSendOptions): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || directorBusy.value || deps.isMutating.value || deps.episode.value.scriptRev === null) return;

    const opId = createOperationId();
    activeDirectorOp = opId;
    directorBusy.value = true;
    directorPhase.value = '';
    const backup = directorDraft.value;
    directorDraft.value = '';

    const selectedLineIds = deps.quoted.value
      ? deps.lines.value.slice(deps.range.value[0], deps.range.value[1] + 1).map((line) => line.id)
      : [];

    try {
      const result = await getEpisodesService().directorDiscuss({
        operationId: opId,
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        request: trimmed,
        selectedLineIds,
        providerId: options.providerId || undefined,
        model: options.model || undefined,
        effort: options.effort ?? null,
      });

      if (activeDirectorOp !== opId) return;

      if (result.state === 'succeeded') {
        deps.detail.value = {
          ...deps.detail.value,
          directorMessages: [...deps.detail.value.directorMessages, result.authorMessage, result.assistantMessage],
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
      workId: deps.work.value.id,
      episodeId: deps.episode.value.id,
      operationId: activeDirectorOp,
    });
  };

  const handleDiscardProposal = (): void => {
    directorProposal.value = null;
  };

  const handleAcceptProposal = async (): Promise<void> => {
    const proposal = directorProposal.value;
    if (!proposal || deps.episode.value.scriptRev === null || deps.isMutating.value || directorBusy.value) return;

    if (proposal.baseScriptRev !== deps.episode.value.scriptRev) {
      toast.info('本集剧本已更新，旧提案不能覆盖最新修改，请基于最新版重新讨论');
      directorProposal.value = null;
      return;
    }

    deps.isMutating.value = true;
    try {
      const result = await getEpisodesService().directorAccept({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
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
      deps.detail.value = result.detail;
      deps.undoTargetRev.value = result.previousScriptRev;
      directorProposal.value = null;
      const firstLineIdx = proposal.changes[0] ? deps.lineIndexById.value.get(proposal.changes[0].lineId) : undefined;
      if (firstLineIdx !== undefined) {
        deps.locate(firstLineIdx, true, false);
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
      deps.isMutating.value = false;
    }
  };

  const handleUndoDirector = async (): Promise<void> => {
    if (
      deps.undoTargetRev.value === null ||
      deps.episode.value.scriptRev === null ||
      deps.isMutating.value ||
      directorBusy.value
    ) {
      return;
    }

    deps.isMutating.value = true;
    try {
      const updated = await getEpisodesService().directorUndo({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        currentScriptRev: deps.episode.value.scriptRev,
        targetScriptRev: deps.undoTargetRev.value,
      });
      deps.detail.value = updated;
      deps.undoTargetRev.value = null;
      directorProposal.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success('已撤销上次演法调整');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '撤销演法调整失败，原剧本未变动。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const subscribeDirectorProgress = (): (() => void) =>
    getEpisodesService().onDirectorProgress((event: DirectorDiscussProgress) => {
      if (event.workId !== deps.work.value.id || event.episodeId !== deps.episode.value.id) return;
      if (event.operationId !== activeDirectorOp) return;
      directorPhase.value = event.phase;
    });

  const stopDirectorIfBusy = (): void => {
    if (directorBusy.value && activeDirectorOp) {
      void getEpisodesService().directorStop({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        operationId: activeDirectorOp,
      });
    }
  };

  return {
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
    scrollChatBottom,
    handleDirectorDiscuss,
    handleDirectorStop,
    handleDiscardProposal,
    handleAcceptProposal,
    handleUndoDirector,
    subscribeDirectorProgress,
    stopDirectorIfBusy,
  };
};
