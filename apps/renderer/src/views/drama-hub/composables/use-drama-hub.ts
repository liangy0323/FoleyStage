import { useWorkbenchStore } from '@/stores';
import type { DramaHubController, DramaHubRow } from '@/types';
import { formatEpisodeFullTitle, formatWorkTime, matchesWorkSearch, resumeEpisode, workTimestamp } from '@/utils';

const compareIdsAsc = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * 有声剧列表页组合逻辑：复用工作台共享作品 Store，
 * 严格遵循 PRD 3.1 的总数统计、连续文本检索与按编辑时间降序排列规则。
 */
export const useDramaHub = (): DramaHubController => {
  const router = useRouter();
  const workbenchStore = useWorkbenchStore();
  const { works, worksSection } = storeToRefs(workbenchStore);

  const keyword = ref('');

  const isEmpty = computed<boolean>(() => worksSection.value.status === 'ready' && works.value.length === 0);

  const rows = computed<DramaHubRow[]>(() =>
    works.value
      .filter((drama) => matchesWorkSearch(drama, keyword.value))
      .sort((a, b) => workTimestamp(b) - workTimestamp(a) || compareIdsAsc(a.id, b.id))
      .map((drama) => {
        const episode = resumeEpisode(drama);
        const episodeCount = drama.episodeCount ?? drama.episodes.length;
        const { short, full } = formatWorkTime(workTimestamp(drama));
        const detailRoute = { name: 'drama-detail', params: { dramaId: drama.id } };
        const actionRoute = episode
          ? { name: 'episode', params: { dramaId: drama.id, episodeId: episode.id } }
          : detailRoute;
        const episodeMetaText = episode
          ? formatEpisodeFullTitle(episode)
          : episodeCount > 0
            ? `共 ${episodeCount} 集`
            : '尚未创建剧集';

        return {
          drama,
          episode,
          updatedAtLabel: short,
          updatedAtFull: full,
          episodeMetaText,
          detailRoute,
          actionRoute,
        };
      })
  );

  const handleResetFilters = (): void => {
    keyword.value = '';
  };

  const handleRetry = (): void => {
    void workbenchStore.loadWorks();
  };

  const handleCreateDrama = (): void => {
    void router.push({ name: 'drama-create' });
  };

  if (getCurrentInstance()) {
    onMounted(() => {
      void workbenchStore.ensureLoaded();
    });
  }

  return {
    works,
    worksSection,
    keyword,
    rows,
    isEmpty,
    handleResetFilters,
    handleRetry,
    handleCreateDrama,
  };
};
