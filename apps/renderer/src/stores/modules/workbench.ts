import { getEpisodesService, getWorkbenchService, getWorksService } from '@/services';
import type {
  BindCharacterVoiceInput,
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  CreateWorkInput,
  DeleteCharacterInput,
  SaveCharacterInput,
  UpdateWorkInput,
  WorkDetail,
} from '@foleystage/shared';
import type {
  CreationActivityEvent,
  StudioStatsSnapshot,
  WorkbenchDramaSummary,
  WorkbenchEpisodeSummary,
  WorkbenchSectionState,
} from '@/types';
import { aggregateDailyActivity, buildRecentEpisodes, recentWorks } from '@/utils';

import { useVoiceLibraryStore } from './voice-library';

const createSectionState = (): WorkbenchSectionState => ({
  status: 'idle',
  errorMessage: '',
});

/**
 * 工作台与侧栏共享数据源 Store
 *
 * 首页最近创作（按作品去重）与侧栏最近编辑（按单集展示）共用同一份作品摘要列表，
 * 各区块独立加载与重试，读取失败时显式展示错误而不伪装为空库。
 */
export const useWorkbenchStore = defineStore('workbench', () => {
  const works = shallowRef<WorkbenchDramaSummary[]>([]);
  const worksSection = reactive<WorkbenchSectionState>(createSectionState());

  const stats = ref<StudioStatsSnapshot>({
    dramaCount: 0,
    bgmCount: 0,
    sfxCount: 0,
    voiceCount: 0,
  });
  const statsSection = reactive<WorkbenchSectionState>(createSectionState());

  const activityEvents = shallowRef<CreationActivityEvent[]>([]);
  const isActivityDemo = ref(false);
  const activitySection = reactive<WorkbenchSectionState>(createSectionState());

  let worksRequestSeq = 0;
  let statsRequestSeq = 0;
  let activityRequestSeq = 0;

  const recentWorkCards = computed(() => recentWorks(works.value));
  const recentEpisodes = computed(() => buildRecentEpisodes(works.value));
  const dailyActivityMap = computed(() => aggregateDailyActivity(activityEvents.value));

  const loadWorks = async (): Promise<void> => {
    const seq = ++worksRequestSeq;
    worksSection.status = 'loading';
    worksSection.errorMessage = '';
    try {
      const list = await getWorkbenchService().fetchWorks();
      if (seq !== worksRequestSeq) return;
      works.value = list;
      worksSection.status = 'ready';
    } catch (error) {
      if (seq !== worksRequestSeq) return;
      worksSection.status = 'error';
      worksSection.errorMessage = error instanceof Error && error.message ? error.message : '暂时无法读取最近创作';
    }
  };

  const loadStats = async (): Promise<void> => {
    const seq = ++statsRequestSeq;
    statsSection.status = 'loading';
    statsSection.errorMessage = '';
    try {
      const next = await getWorkbenchService().fetchStudioStats();
      if (seq !== statsRequestSeq) return;
      stats.value = next;
      statsSection.status = 'ready';
    } catch (error) {
      if (seq !== statsRequestSeq) return;
      statsSection.status = 'error';
      statsSection.errorMessage = error instanceof Error && error.message ? error.message : '暂时无法读取工作室统计';
    }
  };

  const loadActivity = async (): Promise<void> => {
    const seq = ++activityRequestSeq;
    activitySection.status = 'loading';
    activitySection.errorMessage = '';
    try {
      const snapshot = await getWorkbenchService().fetchCreationActivity();
      if (seq !== activityRequestSeq) return;
      activityEvents.value = snapshot.events;
      isActivityDemo.value = snapshot.isDemoData;
      activitySection.status = 'ready';
    } catch (error) {
      if (seq !== activityRequestSeq) return;
      activitySection.status = 'error';
      activitySection.errorMessage = error instanceof Error && error.message ? error.message : '暂时无法读取创作足迹';
    }
  };

  const loadAll = async (): Promise<void> => {
    await Promise.all([loadWorks(), loadStats(), loadActivity()]);
  };

  const ensureLoaded = async (): Promise<void> => {
    const tasks: Promise<void>[] = [];
    if (worksSection.status === 'idle') tasks.push(loadWorks());
    if (statsSection.status === 'idle') tasks.push(loadStats());
    if (activitySection.status === 'idle') tasks.push(loadActivity());
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  };

  const findDramaById = (dramaId: string): WorkbenchDramaSummary | undefined =>
    works.value.find((item) => item.id === dramaId);

  const findEpisodeById = (dramaId: string, episodeId: string): WorkbenchEpisodeSummary | undefined =>
    findDramaById(dramaId)?.episodes.find((ep) => ep.id === episodeId);

  const syncVoiceCount = (voiceCount: number): void => {
    stats.value = {
      ...stats.value,
      voiceCount: Math.max(0, voiceCount),
    };
  };

  const syncAssetCounts = (counts: { bgmCount: number; sfxCount: number }): void => {
    stats.value = {
      ...stats.value,
      bgmCount: Math.max(0, counts.bgmCount),
      sfxCount: Math.max(0, counts.sfxCount),
    };
  };

  const syncVoiceBindingsIfLoaded = async (): Promise<void> => {
    const voiceStore = useVoiceLibraryStore();
    if (voiceStore.ready) {
      await voiceStore.loadCatalog();
    }
  };

  /**
   * 写入类操作成功后统一刷新共享作品列表与统计（删除同步刷新创作足迹），
   * 确保工作台、侧栏、有声剧列表与作品空间始终读取同一份真实持久化状态。
   */
  const syncAfterWorkMutation = async (includeActivity = false, syncVoices = false): Promise<void> => {
    const tasks: Promise<void>[] = [loadWorks(), loadStats()];
    if (includeActivity) tasks.push(loadActivity());
    if (syncVoices) tasks.push(syncVoiceBindingsIfLoaded());
    await Promise.all(tasks);
  };

  const getWorkDetail = async (id: string): Promise<WorkDetail | null> => getWorksService().get(id);

  const createWork = async (input: CreateWorkInput): Promise<WorkDetail> => {
    const created = await getWorksService().create(input);
    await syncAfterWorkMutation(false, false);
    return created;
  };

  const updateWork = async (input: UpdateWorkInput): Promise<WorkDetail> => {
    const updated = await getWorksService().update(input);
    await syncAfterWorkMutation(false, true);
    return updated;
  };

  const deleteWork = async (id: string): Promise<void> => {
    await getWorksService().delete(id);
    await syncAfterWorkMutation(true, true);
  };

  const saveCharacter = async (input: SaveCharacterInput): Promise<WorkDetail> => {
    const updated = await getWorksService().saveCharacter(input);
    await syncAfterWorkMutation(false, true);
    return updated;
  };

  const bindCharacterVoice = async (input: BindCharacterVoiceInput): Promise<WorkDetail> => {
    const updated = await getWorksService().bindCharacterVoice(input);
    await syncAfterWorkMutation(false, true);
    return updated;
  };

  const deleteCharacter = async (input: DeleteCharacterInput): Promise<WorkDetail> => {
    const updated = await getWorksService().deleteCharacter(input);
    await syncAfterWorkMutation(false, true);
    return updated;
  };

  const createSingleEpisode = async (input: CreateSingleEpisodeInput): Promise<CreateSingleEpisodeResult> => {
    const created = await getEpisodesService().createSingle(input);
    await syncAfterWorkMutation(false, true);
    return created;
  };

  const syncAfterEpisodeChange = async (includeActivity = true, syncVoices = false): Promise<void> => {
    await syncAfterWorkMutation(includeActivity, syncVoices);
  };

  const resetWorkbench = (): void => {
    worksRequestSeq += 1;
    statsRequestSeq += 1;
    activityRequestSeq += 1;
    works.value = [];
    worksSection.status = 'idle';
    worksSection.errorMessage = '';
    stats.value = { dramaCount: 0, bgmCount: 0, sfxCount: 0, voiceCount: 0 };
    statsSection.status = 'idle';
    statsSection.errorMessage = '';
    activityEvents.value = [];
    isActivityDemo.value = false;
    activitySection.status = 'idle';
    activitySection.errorMessage = '';
  };

  return {
    works,
    worksSection,
    stats,
    statsSection,
    activityEvents,
    isActivityDemo,
    activitySection,
    recentWorkCards,
    recentEpisodes,
    dailyActivityMap,
    loadWorks,
    loadStats,
    loadActivity,
    loadAll,
    ensureLoaded,
    findDramaById,
    findEpisodeById,
    getWorkDetail,
    createWork,
    updateWork,
    deleteWork,
    saveCharacter,
    bindCharacterVoice,
    deleteCharacter,
    createSingleEpisode,
    syncAfterEpisodeChange,
    syncVoiceCount,
    syncAssetCounts,
    resetWorkbench,
  };
});
