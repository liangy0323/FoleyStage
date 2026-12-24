import { getWorkbenchService } from '@/services';
import type {
  CreationActivityEvent,
  StudioStatsSnapshot,
  WorkbenchDramaSummary,
  WorkbenchEpisodeSummary,
  WorkbenchSectionState,
} from '@/types';
import { aggregateDailyActivity, buildRecentEpisodes, recentWorks } from '@/utils';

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
    syncVoiceCount,
    syncAssetCounts,
    resetWorkbench,
  };
});
