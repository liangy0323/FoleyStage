import { toast } from '@/composables';
import { extractWorkErrorMessage, getEpisodesService } from '@/services';
import { useSettingsStore, useVoiceLibraryStore, useWorkbenchStore } from '@/stores';
import type {
  EpisodeIssueKind,
  EpisodeLine,
  EpisodeScene,
  EpisodeSegment,
  EpisodeStudioDetail,
  WorkCharacterSummary,
} from '@foleystage/shared';
import type { SegmentHeadView, StudioIssueGroup, UseEpisodeStudioReturn, VoiceActorOption } from '@/types';

const ISSUE_LABELS: Record<EpisodeIssueKind, string> = {
  speaker: '说话人待确认',
  unbound: '未选音色',
  unavailable: '音色不可用',
  delivery: '缺演播指导',
  segment: '分段超限',
};

/**
 * 导演台剧本核对与编辑子逻辑：问题句统计、逐句跳转/引用、说话人归属与批量归属、演播指导编辑、拆段与随段场景声编辑。
 */
export const useStudioScriptEdit = (deps: {
  detail: Ref<EpisodeStudioDetail>;
  work: ComputedRef<EpisodeStudioDetail['work']>;
  episode: ComputedRef<EpisodeStudioDetail['episode']>;
  lines: ComputedRef<EpisodeLine[]>;
  scenes: ComputedRef<EpisodeScene[]>;
  segments: ComputedRef<EpisodeSegment[]>;
  scrollRef: Readonly<Ref<HTMLElement | null>>;
  current: Ref<number>;
  quoted: Ref<boolean>;
  anchor: Ref<number>;
  range: Ref<[number, number]>;
  dialog: Ref<'' | 'source' | 'batch' | 'scene' | 'history' | 'export'>;
  isMutating: Ref<boolean>;
  undoTargetRev: Ref<number | null>;
  onReload: () => Promise<void>;
}): Pick<
  UseEpisodeStudioReturn,
  | 'who'
  | 'flags'
  | 'issues'
  | 'lineStatus'
  | 'groups'
  | 'segmentHeads'
  | 'currentSceneIndex'
  | 'currentSceneNotes'
  | 'formattedScriptText'
  | 'locate'
  | 'quote'
  | 'clearSelection'
  | 'jump'
  | 'focusIssue'
  | 'batch'
  | 'batchRows'
  | 'batchRole'
  | 'checkedBatchIds'
  | 'openBatch'
  | 'applyBatch'
  | 'handleAssign'
  | 'handleAddSpeaker'
  | 'confirmDelivery'
  | 'handleBindVoice'
  | 'handleCastUpdated'
  | 'canToggleBreak'
  | 'isCurrentLineManualBreak'
  | 'handleToggleSegmentBreak'
  | 'sceneSegment'
  | 'sceneSoundDraft'
  | 'openSceneSoundDialog'
  | 'handleSaveSceneSound'
> & {
  lineIndexById: ComputedRef<Map<string, number>>;
} => {
  const settingsStore = useSettingsStore();
  const workbenchStore = useWorkbenchStore();
  const voiceStore = useVoiceLibraryStore();

  const batch = ref<{ speaker: string; roleId: string } | null>(null);
  const checkedBatchIds = ref<string[]>([]);
  const sceneSegment = ref<SegmentHeadView | null>(null);
  const sceneSoundDraft = ref('');

  const castMap = computed<Map<string, WorkCharacterSummary>>(
    () => new Map(deps.work.value.characters.map((role) => [role.id, role]))
  );
  const who = (line?: EpisodeLine): WorkCharacterSummary | undefined =>
    line?.characterId ? castMap.value.get(line.characterId) : undefined;

  const flags = computed<EpisodeIssueKind[][]>(() => {
    const activeWorkspace = settingsStore.speech.workspaceId;
    const limits = new Set(deps.segments.value.filter((s) => s.limit).map((s) => s.firstLineId));
    return deps.lines.value.map((line) => {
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

    deps.lines.value.forEach((line, index) => {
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
    const limited = deps.segments.value.filter((seg) => seg.limit);
    if (limited.length) {
      out.push({
        kind: 'segment',
        label: ISSUE_LABELS.segment,
        count: limited.length,
        unit: '段',
        first: limited[0].firstPosition - 1,
      });
    }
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
    () => new Map(deps.lines.value.map((line, index) => [line.id, index]))
  );

  const segmentHeads = computed<Map<number, SegmentHeadView>>(() => {
    const map = new Map<number, SegmentHeadView>();
    deps.segments.value.forEach((seg, idx) => {
      const startIndex = lineIndexById.value.get(seg.firstLineId);
      if (startIndex === undefined) return;
      const roleNames = seg.lineIds.map((id) => {
        const line = deps.lines.value[lineIndexById.value.get(id) ?? -1];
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

  const currentSceneIndex = computed<number>(() => {
    const sceneId = deps.lines.value[deps.current.value]?.sceneId;
    const idx = deps.scenes.value.findIndex((s) => s.id === sceneId);
    return idx >= 0 ? idx : 0;
  });

  const currentSceneNotes = computed<string[]>(() => {
    const sceneId = deps.lines.value[deps.current.value]?.sceneId;
    if (!sceneId) return [];
    const savedNotes = deps.detail.value.context?.sceneNotes?.[sceneId];
    if (savedNotes?.length) return savedNotes;
    const scene = deps.scenes.value.find((s) => s.id === sceneId);
    return scene?.direction ? [scene.direction] : [];
  });

  const formattedScriptText = computed<string>(() =>
    deps.lines.value
      .map((line) => {
        const speaker = who(line)?.name || line.unresolvedName || line.publicName || '待确认';
        const dir = line.direction?.trim() ? `（${line.direction.trim()}）` : '';
        return `${speaker}${dir}：${line.body}`;
      })
      .join('\n')
  );

  const locate = (index: number, scrollIntoView = true, quoteTarget = false): void => {
    if (!deps.lines.value.length) return;
    const clamped = Math.max(0, Math.min(deps.lines.value.length - 1, index));
    deps.current.value = clamped;
    deps.quoted.value = quoteTarget;
    deps.anchor.value = clamped;
    deps.range.value = [clamped, clamped];
    if (scrollIntoView) {
      void nextTick(() => {
        const target = deps.scrollRef.value?.querySelector<HTMLElement>(`[data-line="${clamped}"]`);
        target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    }
  };

  const quote = (index: number, extend = false): void => {
    if (!deps.lines.value.length) return;
    const clamped = Math.max(0, Math.min(deps.lines.value.length - 1, index));
    if (extend && deps.quoted.value) {
      deps.range.value = deps.anchor.value <= clamped ? [deps.anchor.value, clamped] : [clamped, deps.anchor.value];
    } else {
      deps.anchor.value = clamped;
      deps.range.value = [clamped, clamped];
    }
    deps.current.value = clamped;
    deps.quoted.value = true;
  };

  const clearSelection = (): void => {
    deps.quoted.value = false;
    deps.range.value = [deps.current.value, deps.current.value];
  };

  const jump = (dir: 1 | -1): void => {
    if (!issues.value.length) return;
    const order = dir > 0 ? issues.value : [...issues.value].reverse();
    const next = order.find((i) => (dir > 0 ? i > deps.current.value : i < deps.current.value)) ?? order[0];
    locate(next, true, true);
  };

  const focusIssue = (kind: EpisodeIssueKind): void => {
    const matching = deps.lines.value.flatMap((_line, idx) => (flags.value[idx]?.includes(kind) ? [idx] : []));
    if (!matching.length) return;
    const next = matching.find((idx) => idx > deps.current.value) ?? matching[0];
    locate(next, true, true);
  };

  watch([deps.current, () => flags.value[deps.current.value]?.length ?? 0], ([idx, count], [prevIdx, prevCount]) => {
    if (idx === prevIdx && prevCount > 0 && count === 0 && issues.value.length > 0) {
      jump(1);
    }
  });

  const batchRows = computed<number[]>(() => {
    if (!batch.value) return [];
    const targetName = batch.value.speaker;
    return deps.lines.value.flatMap((line, idx) =>
      line.characterId === null && line.unresolvedName === targetName ? [idx] : []
    );
  });

  const batchRole = computed<WorkCharacterSummary | undefined>(() =>
    batch.value ? castMap.value.get(batch.value.roleId) : undefined
  );

  const openBatch = (): void => {
    checkedBatchIds.value = batchRows.value.map((idx) => deps.lines.value[idx].id);
    deps.dialog.value = 'batch';
  };

  const applyBatch = async (): Promise<void> => {
    if (
      !batch.value ||
      !checkedBatchIds.value.length ||
      deps.episode.value.scriptRev === null ||
      deps.isMutating.value
    ) {
      return;
    }
    deps.isMutating.value = true;
    try {
      const updated = await getEpisodesService().batchAssignSpeaker({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        lineIds: [...checkedBatchIds.value],
        characterId: batch.value.roleId,
      });
      deps.detail.value = updated;
      deps.dialog.value = '';
      batch.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '批量确认说话人失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const handleAssign = async (lineIndex: number, characterId: string): Promise<void> => {
    const targetLine = deps.lines.value[lineIndex];
    if (!targetLine || deps.episode.value.scriptRev === null || deps.isMutating.value) return;
    const prevUnresolved = targetLine.characterId === null ? targetLine.unresolvedName : null;

    deps.isMutating.value = true;
    try {
      const updated = await getEpisodesService().updateLine({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        lineId: targetLine.id,
        characterId,
      });
      deps.current.value = lineIndex;
      deps.detail.value = updated;
      if (prevUnresolved) {
        const remainingSame = updated.lines.some((l) => l.characterId === null && l.unresolvedName === prevUnresolved);
        batch.value = remainingSame ? { speaker: prevUnresolved, roleId: characterId } : null;
      }
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '修改说话人失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const handleAddSpeaker = async (lineIndex: number, name: string): Promise<void> => {
    const targetLine = deps.lines.value[lineIndex];
    const trimmed = name.trim();
    if (!targetLine || !trimmed || deps.episode.value.scriptRev === null || deps.isMutating.value) return;
    const prevUnresolved = targetLine.characterId === null ? targetLine.unresolvedName : null;

    deps.isMutating.value = true;
    try {
      const updated = await getEpisodesService().updateLine({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        lineId: targetLine.id,
        newCharacterName: trimmed,
      });
      deps.current.value = lineIndex;
      deps.detail.value = updated;
      const assignedRoleId = updated.lines[lineIndex]?.characterId;
      if (prevUnresolved && assignedRoleId) {
        const remainingSame = updated.lines.some((l) => l.characterId === null && l.unresolvedName === prevUnresolved);
        batch.value = remainingSame ? { speaker: prevUnresolved, roleId: assignedRoleId } : null;
      }
      await workbenchStore.syncAfterEpisodeChange(true, true);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '新建角色并归属失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const confirmDelivery = async (direction: string): Promise<void> => {
    const targetLine = deps.lines.value[deps.current.value];
    const trimmed = direction.trim();
    if (
      !targetLine ||
      !trimmed ||
      targetLine.direction === trimmed ||
      deps.episode.value.scriptRev === null ||
      deps.isMutating.value
    ) {
      return;
    }

    deps.isMutating.value = true;
    try {
      const updated = await getEpisodesService().updateLine({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        lineId: targetLine.id,
        direction: trimmed,
      });
      deps.detail.value = updated;
      await workbenchStore.syncAfterEpisodeChange(true, false);
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存演播指导失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const handleBindVoice = async (characterId: string, voice: VoiceActorOption): Promise<void> => {
    if (deps.isMutating.value) return;
    deps.isMutating.value = true;
    try {
      await workbenchStore.bindCharacterVoice({
        workId: deps.work.value.id,
        characterId,
        voiceId: voice.id,
      });
      await deps.onReload();
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '音色绑定失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const handleCastUpdated = async (): Promise<void> => {
    await deps.onReload();
  };

  const canToggleBreak = computed<boolean>(
    () => deps.quoted.value && deps.range.value[0] === deps.range.value[1] && deps.range.value[0] > 0
  );

  const isCurrentLineManualBreak = computed<boolean>(() => {
    const idx = deps.range.value[0];
    const head = segmentHeads.value.get(idx);
    return Boolean(head && idx > 0);
  });

  const handleToggleSegmentBreak = async (fitLimits = false): Promise<void> => {
    if ((!fitLimits && !canToggleBreak.value) || deps.episode.value.scriptRev === null || deps.isMutating.value) return;
    const targetLine = deps.lines.value[deps.range.value[0]];
    if (!targetLine) return;
    deps.isMutating.value = true;
    try {
      const result = await getEpisodesService().toggleSegmentBreak({
        fitLimits,
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        lineId: targetLine.id,
      });
      deps.detail.value = result.detail;
      deps.undoTargetRev.value = result.previousScriptRev;
      clearSelection();
      await workbenchStore.syncAfterEpisodeChange(true, false);
      if (fitLimits && issues.value.length) locate(issues.value[0]);
      else if (fitLimits) locate(targetLine.position - 1);
      toast.success(fitLimits ? '已按建议拆分超限段，可撤销。请重新确认制作范围。' : '已更新连录段切分');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '调整分段失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  const openSceneSoundDialog = (seg: SegmentHeadView): void => {
    sceneSegment.value = seg;
    sceneSoundDraft.value = seg.sceneSound ?? '';
    deps.dialog.value = 'scene';
  };

  const handleSaveSceneSound = async (): Promise<void> => {
    if (!sceneSegment.value || deps.episode.value.scriptRev === null || deps.isMutating.value) return;
    deps.isMutating.value = true;
    try {
      const result = await getEpisodesService().updateSegmentSound({
        workId: deps.work.value.id,
        episodeId: deps.episode.value.id,
        baseScriptRev: deps.episode.value.scriptRev,
        segmentId: sceneSegment.value.id,
        sceneSound: sceneSoundDraft.value.trim() || null,
      });
      deps.detail.value = result.detail;
      deps.undoTargetRev.value = result.previousScriptRev;
      deps.dialog.value = '';
      sceneSegment.value = null;
      await workbenchStore.syncAfterEpisodeChange(true, false);
      toast.success('随段场景声音已保存');
    } catch (error) {
      toast.error(extractWorkErrorMessage(error, '保存场景声音失败，请重试。'));
    } finally {
      deps.isMutating.value = false;
    }
  };

  return {
    who,
    flags,
    issues,
    lineStatus,
    groups,
    lineIndexById,
    segmentHeads,
    currentSceneIndex,
    currentSceneNotes,
    formattedScriptText,
    locate,
    quote,
    clearSelection,
    jump,
    focusIssue,
    batch,
    batchRows,
    batchRole,
    checkedBatchIds,
    openBatch,
    applyBatch,
    handleAssign,
    handleAddSpeaker,
    confirmDelivery,
    handleBindVoice,
    handleCastUpdated,
    canToggleBreak,
    isCurrentLineManualBreak,
    handleToggleSegmentBreak,
    sceneSegment,
    sceneSoundDraft,
    openSceneSoundDialog,
    handleSaveSceneSound,
  };
};
