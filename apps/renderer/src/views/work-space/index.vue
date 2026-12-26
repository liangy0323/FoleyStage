<template>
  <role-review
    v-if="work && extractingCast"
    :work-id="work.id"
    :title="work.title"
    :engine="work.speechEngine"
    :mode="work.defaultMode"
    :excerpts="castSampleExcerpts"
    :outline-md="work.outlineMd || ''"
    :existing="work.characters"
    :scope="castSampleExcerpts.length <= 1 ? '首集原稿' : `前 ${castSampleExcerpts.length} 集原稿`"
    action="加入角色管理"
    retry
    :submitting="applyingCast"
    @back="handleCloseCastExtract"
    @confirm="handleApplyExtractedCast"
  />

  <book-review
    v-else-if="work && resumingManuscript"
    v-model="resumeParts"
    :work-id="work.id"
    :title="work.title"
    :file-name="resumingManuscript.fileName"
    :body="resumingManuscript.body"
    :engine="work.speechEngine"
    :mode="work.defaultMode"
    :outline-md="work.outlineMd || ''"
    :existing="work.characters"
    resume
    :submitting="confirmingBookPlan"
    @back="resumingManuscript = null"
    @confirm="handleConfirmPendingPlan"
  />

  <base-page v-else @reach-bottom="handleLoadMoreEpisodes">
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
        <div v-if="pendingManuscript" class="work-space__continue">
          <base-icon icon="BookOpenText" :size="22" aria-hidden="true" />
          <div>
            <strong>{{ pendingManuscript.fileName || '完整原稿' }} · 待确认分集</strong>
            <p class="u-tabular">已保留完整原稿和 {{ pendingManuscript.parts.length }} 条分集建议</p>
          </div>
          <base-button size="sm" variant="primary" @click="handleResumeReview">继续确认分集</base-button>
        </div>

        <base-empty
          v-if="work.episodes.length === 0 && !pendingManuscript"
          title="还没有剧集"
          description="拿到第一集原稿后，可以随时添加。"
        >
          <base-button size="sm" @click="handleCreateEpisode">
            <base-icon icon="Plus" :size="14" aria-hidden="true" />添加第一集
          </base-button>
        </base-empty>

        <base-empty
          v-else-if="work.episodes.length > 0 && filteredEpisodes.length === 0"
          title="没有找到符合条件的剧集"
        >
          <base-button size="sm" @click="handleClearEpisodeFilters">清空筛选</base-button>
        </base-empty>

        <div v-else-if="filteredEpisodes.length > 0" class="work-space__episodes">
          <div
            role="button"
            tabindex="0"
            @keydown.enter.self="handleOpenEpisode(ep.id)"
            @keydown.space.self.prevent="handleOpenEpisode(ep.id)"
            v-for="ep in filteredEpisodes.slice(0, episodeLimit)"
            :key="ep.id"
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
            <base-button
              v-if="episodeState(ep) === 'ready' && ep.mixRev"
              size="sm"
              variant="ghost"
              @click.stop="handleListen(ep.id)"
            >
              <base-icon icon="Play" :size="14" aria-hidden="true" />听成片
            </base-button>
            <span class="work-space__action">
              {{ episodeState(ep) === 'planned' ? '开始制作' : '继续制作' }}
              <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
            </span>
          </div>

          <p v-if="filteredEpisodes.length > 50" class="work-space__count u-tabular">
            已显示 {{ Math.min(episodeLimit, filteredEpisodes.length) }} / {{ filteredEpisodes.length }} 集
          </p>
        </div>
      </section>

      <story-partner v-else-if="activeTab === 'outline'" :key="work.id" :work="work" @updated="handleWorkUpdated" />

      <section v-else class="work-space__panel" aria-label="原稿目录">
        <div v-if="readingBook" class="work-space__state" role="status"><base-loading :size="20" />正在读取原稿…</div>
        <base-button v-else-if="!manuscripts.length && work.manuscriptCount" @click="handleReadBook"
          >重新读取原稿</base-button
        >
        <div v-else-if="pendingManuscript" class="work-space__continue">
          <base-icon icon="BookOpenText" :size="20" aria-hidden="true" />
          <div>
            <strong>{{ pendingManuscript.fileName || '完整原稿' }} · 待确认分集</strong>
            <p class="u-tabular">共 {{ pendingManuscript.parts.length }} 条分集建议等待确认</p>
          </div>
          <base-button size="sm" variant="primary" @click="handleResumeReview">继续确认分集</base-button>
        </div>

        <template v-else-if="activeBook && activePlanPart">
          <div class="work-space__continue">
            <base-select
              v-model="selectedBookIndex"
              :options="bookSelectOptions"
              aria-label="选择原稿"
              @update:model-value="selectedPlanIndex = 0"
            />
            <base-button size="sm" variant="primary" :loading="openingPlanEpisode" @click="handleOpenOrCreatePlanPart">
              {{ activePlanPart.episodeId ? '打开本集' : '制作这一集' }}
            </base-button>
          </div>
          <reading-plan
            v-model:index="selectedPlanIndex"
            :manuscript="activeBook"
            :busy="updatingPlan"
            @update-parts="handleUpdatePlanParts"
          />
        </template>

        <base-empty
          v-else
          title="还没有导入的原稿"
          description="整本导入后可在这里管理分集，单集原文可在导演台对照。"
        />
      </section>
    </section>

    <base-dialog v-if="work" v-model="showCast" title="角色管理" :width="1024" align-center>
      <work-cast :work="work" @updated="handleWorkUpdated" />
      <template v-if="canExtractFromBook" #footer>
        <base-button size="sm" :loading="readingBook" @click="handleStartCastExtract">
          <base-icon icon="Users" :size="14" aria-hidden="true" />从原稿提取角色
        </base-button>
      </template>
    </base-dialog>
  </base-page>
</template>

<script setup lang="ts">
import BookReview from '@/components/business/book-review/index.vue';
import ReadingPlan from '@/components/business/reading-plan/index.vue';
import RoleReview from '@/components/business/role-review/index.vue';
import WorkCast from '@/components/business/work-cast/index.vue';
import { toast } from '@/composables';
import { extractWorkErrorMessage, getWorksService } from '@/services';
import { useVoiceLibraryStore, useWorkbenchStore } from '@/stores';
import type {
  BookPlanPart,
  DraftCastCharacter,
  EpisodeStatus,
  WorkBookManuscript,
  WorkDetail,
  WorkEpisodeSummary,
} from '@foleystage/shared';
import type { SectionLoadStatus, SegmentedOption, SelectOption } from '@/types';
import { collectBookRoleExcerpts, formatDramaDuration, formatEpisodeFullTitle } from '@/utils';

import DramaHero from './components/drama-hero/index.vue';
import StoryPartner from './components/story-partner/index.vue';

const route = useRoute();
const router = useRouter();
const workbenchStore = useWorkbenchStore();
const voiceStore = useVoiceLibraryStore();

const work = ref<WorkDetail | null>(null);
const manuscripts = ref<WorkBookManuscript[]>([]);
const readingBook = ref(false);
const status = ref<SectionLoadStatus>('loading');
const errorMessage = ref('');
const activeTab = ref<'episodes' | 'outline' | 'books'>('episodes');
const episodeKeyword = ref('');
const episodeStatusFilter = ref<'all' | EpisodeStatus>('all');
const episodeLimit = ref(50);
const showCast = ref(false);

const selectedBookIndex = ref(0);
const selectedPlanIndex = ref(0);
const updatingPlan = ref(false);
const openingPlanEpisode = ref(false);

const resumingManuscript = ref<WorkBookManuscript | null>(null);
const resumeParts = ref<BookPlanPart[]>([]);
const confirmingBookPlan = ref(false);
let pendingConfirmOpId = '';

const extractingCast = ref(false);
const applyingCast = ref(false);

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

const pendingManuscript = computed<WorkBookManuscript | null>(
  () => manuscripts.value.find((item) => item.pendingReview) ?? null
);

const activeBook = computed<WorkBookManuscript | null>(() => manuscripts.value[selectedBookIndex.value] ?? null);
const activePlanPart = computed<BookPlanPart | null>(() => activeBook.value?.parts[selectedPlanIndex.value] ?? null);

const bookSelectOptions = computed<SelectOption[]>(() =>
  manuscripts.value.map((item, idx) => ({
    label: `${item.fileName || `原稿 ${idx + 1}`} · ${item.body.length.toLocaleString()} 字`,
    value: idx,
  }))
);

const castSampleExcerpts = computed<string[]>(() => {
  const firstBook = manuscripts.value[0];
  if (firstBook) {
    return collectBookRoleExcerpts(firstBook.body, firstBook.parts);
  }
  return [];
});

const canExtractFromBook = computed<boolean>(() =>
  manuscripts.value.length ? castSampleExcerpts.value.length > 0 : !!work.value?.manuscriptCount
);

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

const handleLoadMoreEpisodes = (): void => {
  if (activeTab.value === 'episodes' && episodeLimit.value < filteredEpisodes.value.length) {
    episodeLimit.value += 50;
  }
};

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
  manuscripts.value = [];
  readingBook.value = false;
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
    // 待确认分集需要首屏展示入口，已建集的作品只在查目录或提取角色时读取全文。
    if (detail?.hasPendingManuscript) {
      const books = await getWorksService().getManuscripts(targetId);
      if (seq !== loadSeq) return;
      manuscripts.value = books;
    }
    status.value = 'ready';
  } catch (error) {
    if (seq !== loadSeq) return;
    work.value = null;
    manuscripts.value = [];
    status.value = 'error';
    errorMessage.value = extractWorkErrorMessage(error, '读取作品资料失败，请重试。');
  }
};

const handleReadBook = async (): Promise<void> => {
  const id = work.value?.id;
  if (!id || manuscripts.value.length || readingBook.value) return;
  const seq = loadSeq;
  readingBook.value = true;
  try {
    const books = await getWorksService().getManuscripts(id);
    if (seq === loadSeq) manuscripts.value = books;
  } catch (error) {
    if (seq === loadSeq) toast.error(extractWorkErrorMessage(error, '读取原稿失败，请重试。'));
  } finally {
    if (seq === loadSeq) readingBook.value = false;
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

const handleStartCastExtract = async (): Promise<void> => {
  const seq = loadSeq;
  await handleReadBook();
  if (seq !== loadSeq || !showCast.value || !manuscripts.value.length) return;
  if (!castSampleExcerpts.value.length) {
    toast.info('没有可用于提取角色的原稿选段');
    return;
  }
  showCast.value = false;
  extractingCast.value = true;
};

const handleCloseCastExtract = (): void => {
  extractingCast.value = false;
  showCast.value = true;
};

const handleApplyExtractedCast = async (cast: DraftCastCharacter[]): Promise<void> => {
  if (!work.value) return;
  if (!cast.length) {
    extractingCast.value = false;
    showCast.value = true;
    return;
  }
  applyingCast.value = true;
  try {
    const updated = await getWorksService().applyCast({ workId: work.value.id, cast });
    work.value = updated;
    await workbenchStore.syncAfterEpisodeChange(true, false);
    extractingCast.value = false;
    showCast.value = true;
    toast.success('已加入角色管理');
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '保存提取角色失败，请重试。'));
  } finally {
    applyingCast.value = false;
  }
};

const handleResumeReview = (): void => {
  if (!pendingManuscript.value) return;
  pendingConfirmOpId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `plan-${Date.now()}`;
  resumingManuscript.value = pendingManuscript.value;
  resumeParts.value = pendingManuscript.value.parts.map((p) => ({ ...p }));
};

const handleConfirmPendingPlan = async (cast: DraftCastCharacter[]): Promise<void> => {
  if (!work.value || !resumingManuscript.value || confirmingBookPlan.value) return;
  confirmingBookPlan.value = true;
  try {
    const res = await getWorksService().confirmBookPlan({
      operationId: pendingConfirmOpId || undefined,
      workId: work.value.id,
      manuscriptId: resumingManuscript.value.id,
      parts: resumeParts.value.map((p) => ({
        startOffset: p.startOffset,
        endOffset: p.endOffset,
        title: p.title,
        excluded: p.excluded,
        episodeId: p.episodeId,
      })),
      ...(cast.length ? { cast } : {}),
    });
    work.value = res.work;
    manuscripts.value = await getWorksService().getManuscripts(work.value.id);
    resumingManuscript.value = null;
    pendingConfirmOpId = '';
    activeTab.value = 'episodes';
    episodeKeyword.value = '';
    episodeStatusFilter.value = 'all';
    await workbenchStore.syncAfterEpisodeChange(true, false);
    toast.success(`已确认分集，新增 ${res.createdEpisodeIds.length} 集`);
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '确认分集失败，请重试。'));
  } finally {
    confirmingBookPlan.value = false;
  }
};

const handleUpdatePlanParts = async (nextParts: BookPlanPart[]): Promise<void> => {
  if (!work.value || !activeBook.value || updatingPlan.value) return;
  updatingPlan.value = true;
  try {
    const updated = await getWorksService().updateReadingPlan({
      workId: work.value.id,
      manuscriptId: activeBook.value.id,
      parts: nextParts.map((p) => ({
        startOffset: p.startOffset,
        endOffset: p.endOffset,
        title: p.title,
        excluded: p.excluded,
        episodeId: p.episodeId,
      })),
    });
    manuscripts.value = manuscripts.value.map((item) => (item.id === updated.id ? updated : item));
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '保存分集目录失败，原目录未变动。'));
  } finally {
    updatingPlan.value = false;
  }
};

const handleOpenOrCreatePlanPart = async (): Promise<void> => {
  if (!work.value || !activeBook.value || !activePlanPart.value || openingPlanEpisode.value) return;
  if (activePlanPart.value.episodeId) {
    void router.push({
      name: 'episode',
      params: { dramaId: work.value.id, episodeId: activePlanPart.value.episodeId },
    });
    return;
  }
  openingPlanEpisode.value = true;
  try {
    const res = await getWorksService().createEpisodeFromPlan({
      workId: work.value.id,
      manuscriptId: activeBook.value.id,
      startOffset: activePlanPart.value.startOffset,
    });
    await workbenchStore.syncAfterEpisodeChange(true, false);
    void router.push({
      name: 'episode',
      params: { dramaId: res.workId, episodeId: res.episodeId },
    });
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '创建分集失败，请重试。'));
  } finally {
    openingPlanEpisode.value = false;
  }
};

const handleBack = (): void => {
  void router.push({ name: 'dramas' });
};

const handleListen = async (episodeId: string): Promise<void> => {
  try {
    await window.electronAPI!.openPlayer(dramaId.value, episodeId);
  } catch {
    toast.error('成片暂时无法播放，请检查文件或刷新后重试。');
  }
};

const handleOpenEpisode = (episodeId: string): void => {
  if (!work.value) return;
  void router.push({ name: 'episode', params: { dramaId: work.value.id, episodeId } });
};

watch(activeTab, (tab) => {
  if (tab === 'books') void handleReadBook();
});

watch([episodeKeyword, episodeStatusFilter, activeTab], () => {
  episodeLimit.value = 50;
});

watch(
  dramaId,
  () => {
    showCast.value = false;
    resumingManuscript.value = null;
    extractingCast.value = false;
    activeTab.value = 'episodes';
    episodeKeyword.value = '';
    episodeStatusFilter.value = 'all';
    selectedBookIndex.value = 0;
    selectedPlanIndex.value = 0;
    void handleLoad();
  },
  { immediate: true }
);
</script>

<style lang="scss" src="./index.scss" scoped></style>
