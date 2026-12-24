<template>
  <base-page ref="page" @reach-bottom="loadMore">
    <section
      class="library-hub voice-hub"
      :class="{ 'library-hub--with-player': Boolean(player.currentTrack.value) && !batching }"
      aria-label="音色设计"
    >
      <header class="library-tabs">
        <div class="library-tabs__list" role="tablist" aria-label="音色库分类">
          <button
            v-for="tab in tabs"
            :key="tab.value"
            type="button"
            role="tab"
            class="library-tabs__item"
            :aria-selected="activeTab === tab.value"
            @click="activeTab = tab.value"
          >
            {{ tab.label }}<span class="library-tabs__count u-tabular">{{ tab.count }}</span>
          </button>
        </div>
        <div class="voice-hub__actions">
          <base-button
            v-if="!batching && activeTab === 'design'"
            size="sm"
            variant="primary"
            @click="isDesignDialogOpen = true"
          >
            <base-icon icon="Sparkles" :size="15" aria-hidden="true" />新建音色
          </base-button>
          <base-button v-else-if="!batching && activeTab === 'clone'" size="sm" variant="primary" @click="openClone">
            <base-icon icon="Mic" :size="15" aria-hidden="true" />克隆音色
          </base-button>
        </div>
      </header>

      <div class="library-hub__tools">
        <div class="library-hub__filters">
          <base-select
            v-if="activeTab !== 'preset'"
            v-model="age"
            class="library-hub__filter"
            :class="{ 'library-hub__filter--active': age !== 'all' }"
            :options="ageOptions"
            variant="ghost"
            size="sm"
            :dropdown-min-width="120"
            aria-label="筛选年龄"
          />
          <base-select
            v-model="gender"
            class="library-hub__filter"
            :class="{ 'library-hub__filter--active': gender !== 'all' }"
            :options="genderOptions"
            variant="ghost"
            size="sm"
            :dropdown-min-width="120"
            aria-label="筛选性别"
          />
        </div>
        <div class="library-hub__search">
          <base-input
            v-model="keyword"
            class="library-hub__input"
            size="sm"
            clearable
            placeholder="搜索音色名称、描述"
            aria-label="搜索音色"
          >
            <template #suffix><base-icon icon="Search" :size="15" aria-hidden="true" /></template>
          </base-input>
          <base-button variant="secondary" size="sm" @click="reset">
            <base-icon icon="RotateCcw" :size="14" aria-hidden="true" />重置
          </base-button>
        </div>
      </div>

      <base-empty v-if="loadFailed" class="library-hub__empty" title="音色库读取失败">
        <base-button variant="secondary" size="sm" @click="retryCatalog">重试</base-button>
      </base-empty>
      <base-empty v-else-if="!isReady" class="library-hub__empty" title="正在读取音色库" />
      <base-empty
        v-else-if="!voices.length"
        class="library-hub__empty"
        :title="activeTab === 'clone' ? '还没有克隆音色' : activeTab === 'design' ? '还没有设计音色' : '暂无内置声音'"
      />
      <base-empty v-else-if="!rows.length" class="library-hub__empty" size="sm" title="没有找到匹配的音色">
        <base-button variant="secondary" size="sm" @click="reset">清空筛选</base-button>
      </base-empty>
      <template v-else>
        <ul class="voice-hub__grid">
          <li
            v-for="voice in rows"
            :key="voice.id"
            class="app-card app-card--interactive voice-card"
            :class="{
              'app-card--active': batching ? selectedIds.has(voice.id) : player.isTrackPlaying(voice.id),
            }"
            :tabindex="batching ? 0 : undefined"
            :aria-selected="batching ? selectedIds.has(voice.id) : undefined"
            @keydown.space.prevent="batching && toggleCardSelection(voice)"
          >
            <base-poster
              class="voice-card__cover"
              :src="voice.designMeta?.coverUrl ?? voice.cloneMeta?.coverUrl"
              :fallback="projectAvatar(voice.id)"
            >
              <button
                v-if="!batching"
                type="button"
                class="voice-card__play"
                :disabled="loadingVoice === voice.id"
                :aria-busy="loadingVoice === voice.id"
                :aria-pressed="player.isTrackPlaying(voice.id)"
                :aria-label="(player.isTrackPlaying(voice.id) ? '暂停试听' : '试听') + voice.label"
                @click="preview(voice)"
              >
                <base-icon
                  v-if="loadingVoice !== voice.id"
                  :icon="player.isTrackPlaying(voice.id) ? 'Pause' : 'Play'"
                  :size="18"
                  fill="currentColor"
                  aria-hidden="true"
                />
                <span v-else>…</span>
              </button>
            </base-poster>
            <component
              :is="batching ? 'div' : 'button'"
              :type="batching ? undefined : 'button'"
              class="voice-card__body"
              :aria-label="batching ? undefined : '查看' + voice.label + '详情'"
              @click="!batching && openDetail(voice)"
            >
              <span class="voice-card__head">
                <strong class="voice-card__title" :title="voice.label">{{ voice.label }}</strong>
                <span class="voice-card__tag">
                  {{ formatVoiceAgeGroup(voice.ageGroup) }}{{ formatVoiceGender(voice.gender) }}
                </span>
              </span>
              <span class="voice-card__desc" :title="voice.style || voice.designMeta?.prompt">{{
                voice.style || voice.designMeta?.prompt
              }}</span>
            </component>
            <label v-if="batching" class="voice-card__select">
              <input
                v-model="selectedIds"
                class="library-check"
                type="checkbox"
                :value="voice.id"
                :aria-label="'选择音色' + voice.label"
              />
            </label>
            <div v-else class="voice-card__actions">
              <voice-card-actions :voice="voice" @edit="openDetail" @batch="beginBatch" @remove="remove" />
            </div>
          </li>
        </ul>

        <div v-if="appendError || isLoadingMore" class="library-hub__pager" aria-live="polite">
          <template v-if="appendError">
            <span class="library-hub__pager-error">{{ appendError }}</span>
            <base-button size="xs" variant="secondary" @click="retryLoadMore">重试加载更多</base-button>
          </template>
          <span v-else>正在加载更多音色…</span>
        </div>
      </template>
    </section>

    <template #footer>
      <transition name="library-batch">
        <footer
          v-if="batching"
          class="library-batch"
          :class="{ 'library-batch--with-player': Boolean(player.currentTrack.value) }"
          aria-label="音色批量操作"
        >
          <label class="library-batch__all">
            <input
              class="library-check"
              type="checkbox"
              :checked="allSelected"
              :indeterminate="!!selected.length && !allSelected"
              :disabled="!rows.length"
              @change="toggleAll"
            />
            全选
          </label>
          <span class="library-batch__count u-tabular" aria-live="polite">
            已选 <strong>{{ selected.length }}</strong> / {{ rows.length }}
          </span>
          <base-button size="sm" variant="ghost" @click="exitBatch">取消</base-button>
          <base-button size="sm" variant="danger" :disabled="!selected.length" @click="remove()">
            <base-icon icon="Trash2" :size="14" aria-hidden="true" />批量删除
          </base-button>
        </footer>
      </transition>
    </template>

    <voice-design-dialog v-model="isDesignDialogOpen" @created="reset" />
    <voice-detail-dialog v-model="isDetailOpen" :voice="editingVoice" />
  </base-page>
</template>

<script setup lang="ts">
import type BasePage from '@/components/base/base-page/index.vue';
import VoiceDesignDialog from '@/components/business/voice-design-dialog/index.vue';
import { formatVoiceAgeGroup, formatVoiceGender, projectAvatar } from '@/utils';

import VoiceCardActions from './components/voice-card-actions/index.vue';
import VoiceDetailDialog from './components/voice-detail-dialog/index.vue';
import { useVoiceDesignList } from './composables/use-voice-design-list';

const {
  player,
  loadingVoice,
  isReady,
  loadFailed,
  retryCatalog,
  activeTab,
  tabs,
  isDesignDialogOpen,
  isDetailOpen,
  editingVoice,
  voices,
  rows,
  hasMore,
  isLoadingMore,
  appendError,
  loadMore,
  retryLoadMore,
  selectedIds,
  selected,
  allSelected,
  toggleAll,
  toggleCardSelection,
  batching,
  beginBatch,
  exitBatch,
  remove,
  age,
  gender,
  ageOptions,
  genderOptions,
  keyword,
  reset,
  openClone,
  openDetail,
  preview,
} = useVoiceDesignList();

const page = useTemplateRef<InstanceType<typeof BasePage>>('page');
const scrollElement = computed(() => page.value?.scrollElement);

watch([activeTab, age, gender, keyword], () => {
  scrollElement.value?.scrollTo({ top: 0 });
});

const fillViewport = (): void => {
  const wrap = scrollElement.value;
  if (
    hasMore.value &&
    !isLoadingMore.value &&
    !appendError.value &&
    wrap &&
    wrap.clientHeight > 0 &&
    wrap.scrollHeight <= wrap.clientHeight
  ) {
    void loadMore();
  }
};

watch([rows, scrollElement], fillViewport, { flush: 'post' });
watch(scrollElement, (wrap, _, onCleanup) => {
  if (!wrap) return;
  const observer = new ResizeObserver(fillViewport);
  observer.observe(wrap);
  onCleanup(() => observer.disconnect());
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
