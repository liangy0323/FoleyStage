import bookArt from '@/assets/images/home/studio-book.svg';
import dramaArt from '@/assets/images/home/studio-drama.svg';
import voiceDesignArt from '@/assets/images/home/studio-voice-design.svg';
import { toast } from '@/composables';
import { useWorkbenchStore } from '@/stores';
import type { EntryCardId, EntryCardItem, RecentWorkCard, StudioStatCardItem, WorkbenchController } from '@/types';
import { studioAvatars } from '@/utils';

/**
 * 工作台视图编排：复用共享工作台 Store 生成快捷入口、最近创作与工作室概况统计，
 * 并保持各区块独立加载与重试，避免首页与侧栏维护两份数据源。
 */
export const useWorkbench = (): WorkbenchController => {
  const router = useRouter();
  const workbenchStore = useWorkbenchStore();
  const { worksSection, stats, statsSection, activitySection, recentWorkCards } = storeToRefs(workbenchStore);

  const entryCards: readonly EntryCardItem[] = [
    {
      id: 'book',
      art: bookArt,
      title: '整本导入',
      desc: '导入整本原稿，按章分集',
      cta: '导入原稿',
    },
    {
      id: 'single',
      art: dramaArt,
      title: '单集制作',
      desc: '粘贴一集剧本，直接配戏',
      cta: '开始制作',
    },
    {
      id: 'voice-design',
      art: voiceDesignArt,
      title: '音色设计',
      desc: '设计专属声线，或复刻干声',
      cta: '开始设计',
    },
  ];

  const statItems = computed<readonly StudioStatCardItem[]>(
    () =>
      [
        {
          name: 'dramas',
          art: studioAvatars.drama,
          label: '我的有声剧',
          value: stats.value.dramaCount,
          unit: '部',
        },
        {
          name: 'assets',
          art: studioAvatars.assets,
          label: '我的素材',
          bgm: stats.value.bgmCount,
          sfx: stats.value.sfxCount,
        },
        {
          name: 'voice-design',
          art: studioAvatars.voice,
          label: '我的音色',
          value: stats.value.voiceCount,
          unit: '个',
        },
      ] as const
  );

  const shouldShowRecentSection = computed<boolean>(
    () =>
      worksSection.value.status === 'error' ||
      (worksSection.value.status === 'loading' && recentWorkCards.value.length === 0) ||
      recentWorkCards.value.length > 0
  );

  const handleCardAction = (cardId: EntryCardId): void => {
    if (cardId === 'voice-design') {
      void router.push({ name: 'voice-design', query: { action: 'design' } });
      return;
    }
    void router.push({ name: 'drama-create', query: { scope: cardId } });
  };

  const handleOpenRecentWork = (card: RecentWorkCard): void => {
    const drama = workbenchStore.findDramaById(card.id);
    if (!drama) {
      toast.warning('该作品已不存在，正在刷新工作台');
      void workbenchStore.loadAll();
      return;
    }
    void router.push(card.route);
  };

  const handleContinueRecentWork = (card: RecentWorkCard): void => {
    const drama = workbenchStore.findDramaById(card.id);
    if (!drama) {
      toast.warning('该作品已不存在，正在刷新工作台');
      void workbenchStore.loadAll();
      return;
    }
    if (
      card.quickLabel === '继续制作' &&
      typeof card.quickRoute === 'object' &&
      'params' in card.quickRoute &&
      card.quickRoute.params &&
      typeof card.quickRoute.params === 'object' &&
      'episodeId' in card.quickRoute.params
    ) {
      const epId = String(card.quickRoute.params.episodeId ?? '');
      if (epId && !workbenchStore.findEpisodeById(card.id, epId)) {
        toast.warning('该单集已失效，已返回所属作品');
        void router.push(card.route);
        return;
      }
    }
    void router.push(card.quickRoute);
  };

  const handleRetryWorks = (): void => {
    void workbenchStore.loadWorks();
  };

  const handleRetryStats = (): void => {
    void workbenchStore.loadStats();
  };

  const handleRetryActivity = (): void => {
    void workbenchStore.loadActivity();
  };

  onMounted(() => {
    void workbenchStore.ensureLoaded();
  });

  return {
    entryCards,
    recentWorkCards,
    statItems,
    worksSection,
    statsSection,
    activitySection,
    shouldShowRecentSection,
    handleCardAction,
    handleOpenRecentWork,
    handleContinueRecentWork,
    handleRetryWorks,
    handleRetryStats,
    handleRetryActivity,
  };
};
