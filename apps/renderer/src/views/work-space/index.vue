<template>
  <base-page>
    <template #header>
      <base-page-header title="作品空间" back-label="返回有声剧列表" @back="handleBack">
        <template v-if="work" #actions>
          <base-button size="sm" @click="handleOpenCast">
            <base-icon icon="Users" :size="14" aria-hidden="true" />角色管理
          </base-button>
          <base-button variant="primary" size="sm" @click="handleCreateEpisode">
            <base-icon icon="Plus" :size="14" aria-hidden="true" />新增单集
          </base-button>
        </template>
      </base-page-header>
    </template>

    <div v-if="status === 'loading'" class="work-space__state" role="status">
      <base-loading :size="20" />
      <span>正在读取作品空间…</span>
    </div>

    <base-empty
      v-else-if="status === 'error'"
      class="work-space__empty"
      title="暂时无法读取作品资料"
      :description="errorMessage || '本地数据库读取失败，请重试。'"
    >
      <div class="work-space__empty-actions">
        <base-button variant="secondary" @click="handleLoad">
          <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />重试
        </base-button>
        <base-button variant="ghost" @click="handleBack">返回有声剧列表</base-button>
      </div>
    </base-empty>

    <base-empty
      v-else-if="!work"
      class="work-space__empty"
      title="没有找到这部作品"
      description="这部作品可能已被永久删除或不存在。"
    >
      <base-button @click="handleBack">返回作品列表</base-button>
    </base-empty>

    <section v-else class="work-space" aria-label="作品空间内容">
      <drama-hero :drama="work" :duration="durationText" @updated="handleWorkUpdated" @removed="handleWorkRemoved" />

      <div class="work-space__bar">
        <base-segmented v-model="activeTab" :options="tabs" aria-label="作品空间" />
        <template v-if="activeTab === 'episodes' && work.episodes.length > 0">
          <base-input
            v-model="episodeKeyword"
            class="work-space__search"
            clearable
            placeholder="搜索集数或标题"
            aria-label="搜索集数或标题"
          >
            <template #prefix><base-icon icon="Search" :size="14" aria-hidden="true" /></template>
          </base-input>
          <base-select
            v-model="episodeStatusFilter"
            class="work-space__filter"
            :options="episodeStatusOptions"
            aria-label="剧集状态"
          />
        </template>
      </div>

      <section v-if="activeTab === 'episodes'" class="work-space__panel" aria-label="剧集列表">
        <base-empty v-if="work.episodes.length === 0" title="还没有剧集" description="拿到第一集原稿后，可以随时添加。">
          <base-button size="sm" @click="handleCreateEpisode">
            <base-icon icon="Plus" :size="14" aria-hidden="true" />添加第一集
          </base-button>
        </base-empty>

        <base-empty v-else-if="filteredEpisodes.length === 0" title="没有找到符合条件的剧集">
          <base-button size="sm" @click="handleClearEpisodeFilters">清空筛选</base-button>
        </base-empty>

        <div v-else class="work-space__episodes">
          <button
            v-for="ep in filteredEpisodes"
            :key="ep.id"
            type="button"
            class="app-card app-card--interactive work-space__episode"
            @click="handleOpenEpisode(ep.id)"
          >
            <b class="u-tabular">第 {{ ep.index }} 集</b>
            <div>
              <strong>{{ ep.title || '未命名' }}</strong>
              <p v-if="ep.charCount || ep.excerpt">
                <span v-if="ep.charCount" class="u-tabular">{{ ep.charCount.toLocaleString() }} 字</span>
                <template v-if="ep.charCount && ep.excerpt"> · </template>
                <template v-if="ep.excerpt">{{ ep.excerpt }}</template>
              </p>
            </div>
            <small :class="{ 'is-ready': episodeState(ep) === 'ready' }">
              {{ statusLabels[episodeState(ep)] }}{{ ep.durationText ? ` · ${ep.durationText}` : '' }}
            </small>
            <span class="work-space__action">
              {{ episodeState(ep) === 'planned' ? '开始制作' : '继续制作' }}
              <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
            </span>
          </button>
        </div>
      </section>

      <story-partner v-else-if="activeTab === 'outline'" :key="work.id" :work="work" />

      <section v-else class="work-space__panel" aria-label="原稿目录">
        <base-empty title="还没有导入的原稿" description="整本导入后可在这里管理分集，单集原文可在导演台对照。" />
      </section>
    </section>

    <base-dialog v-if="work" v-model="showCast" title="角色管理" :width="1024" align-center>
      <work-cast :work="work" @updated="handleWorkUpdated" />
    </base-dialog>
  </base-page>
</template>

<script setup lang="ts">
import WorkCast from '@/components/business/work-cast/index.vue';
import { extractWorkErrorMessage } from '@/services';
import { useVoiceLibraryStore, useWorkbenchStore } from '@/stores';
import type {
  EpisodeStatus,
  SectionLoadStatus,
  SegmentedOption,
  SelectOption,
  WorkDetail,
  WorkEpisodeSummary,
} from '@/types';
import { formatDramaDuration, formatEpisodeFullTitle } from '@/utils';

import DramaHero from './components/drama-hero/index.vue';
import StoryPartner from './components/story-partner/index.vue';

const route = useRoute();
const router = useRouter();
const workbenchStore = useWorkbenchStore();
const voiceStore = useVoiceLibraryStore();

const work = ref<WorkDetail | null>(null);
const status = ref<SectionLoadStatus>('loading');
const errorMessage = ref('');
const activeTab = ref<'episodes' | 'outline' | 'books'>('episodes');
const episodeKeyword = ref('');
const episodeStatusFilter = ref<'all' | EpisodeStatus>('all');
const showCast = ref(false);
let loadSeq = 0;

const statusLabels: Record<EpisodeStatus, string> = {
  planned: '未开始',
  draft: '待配音',
  ready: '已生成',
  changed: '待更新',
};

const episodeStatusOptions: SelectOption[] = [
  { label: '全部状态', value: 'all' },
  { label: '未开始', value: 'planned' },
  { label: '待配音', value: 'draft' },
  { label: '已生成', value: 'ready' },
  { label: '待更新', value: 'changed' },
];

const episodeState = (ep: WorkEpisodeSummary): EpisodeStatus => {
  if (ep.status) return ep.status;
  return ep.planned ? 'planned' : 'draft';
};

const dramaId = computed<string>(() => String(route.params.dramaId ?? ''));
const durationText = computed<string>(() => formatDramaDuration(work.value?.totalDurationSec ?? 0));

const tabs = computed<readonly SegmentedOption<'episodes' | 'outline' | 'books'>[]>(() => [
  { label: `剧集 ${work.value?.episodeCount ?? 0}`, value: 'episodes' },
  { label: '故事档案', value: 'outline' },
  ...(work.value && work.value.manuscriptCount > 0 ? [{ label: '原稿目录', value: 'books' as const }] : []),
]);

const filteredEpisodes = computed<WorkEpisodeSummary[]>(() => {
  const episodes = [...(work.value?.episodes ?? [])].sort((a, b) => a.index - b.index);
  const query = episodeKeyword.value.trim().toLowerCase();
  return episodes.filter((ep) => {
    if (episodeStatusFilter.value !== 'all' && episodeState(ep) !== episodeStatusFilter.value) return false;
    if (!query) return true;
    return (
      formatEpisodeFullTitle(ep).toLowerCase().includes(query) ||
      ep.title.toLowerCase().includes(query) ||
      String(ep.index) === query
    );
  });
});

const handleClearEpisodeFilters = (): void => {
  episodeKeyword.value = '';
  episodeStatusFilter.value = 'all';
};

const handleCreateEpisode = (): void => {
  if (!work.value) return;
  void router.push({ name: 'episode-create', params: { dramaId: work.value.id } });
};

const handleLoad = async (): Promise<void> => {
  const targetId = dramaId.value.trim();
  const seq = ++loadSeq;
  if (!targetId) {
    work.value = null;
    status.value = 'ready';
    return;
  }

  status.value = 'loading';
  errorMessage.value = '';
  try {
    // 纯只读查询：浏览作品绝不更新 updated_at，不改变首页最近创作排序。
    const detail = await workbenchStore.getWorkDetail(targetId);
    if (seq !== loadSeq) return;
    work.value = detail;
    status.value = 'ready';
  } catch (error) {
    if (seq !== loadSeq) return;
    work.value = null;
    status.value = 'error';
    errorMessage.value = extractWorkErrorMessage(error, '读取作品资料失败，请重试。');
  }
};

const handleWorkUpdated = (updated: WorkDetail): void => {
  work.value = updated;
};

const handleWorkRemoved = (): void => {
  showCast.value = false;
  work.value = null;
  void router.replace({ name: 'dramas' });
};

const handleOpenCast = (): void => {
  showCast.value = true;
  void voiceStore.ensureLoaded();
};

const handleBack = (): void => {
  void router.push({ name: 'dramas' });
};

const handleOpenEpisode = (episodeId: string): void => {
  if (!work.value) return;
  void router.push({ name: 'episode', params: { dramaId: work.value.id, episodeId } });
};

watch(
  dramaId,
  () => {
    showCast.value = false;
    activeTab.value = 'episodes';
    episodeKeyword.value = '';
    episodeStatusFilter.value = 'all';
    void handleLoad();
  },
  { immediate: true }
);
</script>

<style lang="scss" src="./index.scss" scoped></style>
