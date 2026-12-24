<template>
  <base-page ref="page" @reach-bottom="loadMore">
    <section
      class="library-hub asset-hub"
      :class="{ 'library-hub--with-player': Boolean(player.currentTrack.value) && !batching }"
      aria-label="素材"
    >
      <header class="library-tabs">
        <div class="library-tabs__list" role="tablist" aria-label="素材类型">
          <button
            v-for="tab in tabOptions"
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
        <div class="asset-hub__actions">
          <base-button v-if="!batching && activeTab === 'sfx'" size="sm" variant="secondary" @click="generating = true">
            <base-icon icon="Sparkles" :size="15" aria-hidden="true" />千问生成音效
          </base-button>
          <base-button v-if="!batching" size="sm" variant="primary" @click="isImportDialogOpen = true">
            <base-icon icon="Upload" :size="15" aria-hidden="true" />外部导入
          </base-button>
        </div>
      </header>

      <div class="library-hub__tools">
        <div class="library-hub__filters">
          <base-select
            v-model="group"
            class="library-hub__filter"
            :class="{ 'library-hub__filter--active': group !== 'all' }"
            :options="groupOptions"
            size="sm"
            variant="ghost"
            :dropdown-min-width="120"
            :aria-label="activeTab === 'sfx' ? '筛选分类' : '筛选情绪'"
          />
          <base-select
            v-model="sourceFilter"
            class="library-hub__filter"
            :class="{ 'library-hub__filter--active': sourceFilter !== 'all' }"
            :options="sourceOptions"
            size="sm"
            variant="ghost"
            :dropdown-min-width="120"
            aria-label="筛选来源"
          />
          <base-select
            v-model="loopFilter"
            class="library-hub__filter"
            :class="{ 'library-hub__filter--active': loopFilter !== 'all' }"
            :options="loopOptions"
            size="sm"
            variant="ghost"
            :dropdown-min-width="120"
            aria-label="筛选播放模式"
          />
        </div>
        <div class="library-hub__search">
          <base-input
            v-model="keyword"
            class="library-hub__input"
            size="sm"
            clearable
            :aria-label="'搜索' + typeLabel"
            :placeholder="activeTab === 'sfx' ? '搜索音效名称、匹配词' : '搜索曲名、情绪或场景'"
          >
            <template #suffix><base-icon icon="Search" :size="15" aria-hidden="true" /></template>
          </base-input>
          <base-button size="sm" variant="secondary" @click="reset">
            <base-icon icon="RotateCcw" :size="14" aria-hidden="true" />重置
          </base-button>
          <base-button v-if="!batching" size="sm" variant="secondary" :disabled="!rows.length" @click="batching = true">
            <base-icon icon="ListChecks" :size="15" aria-hidden="true" />批量操作
          </base-button>
        </div>
      </div>

      <p v-if="isReady && !assetStore.packAvailable" role="status" class="asset-pack-notice">
        未找到内置素材包，请检查安装文件。仍可导入本地音频。
      </p>
      <base-empty v-if="loadFailed" class="library-hub__empty" title="素材库读取失败">
        <base-button variant="secondary" size="sm" @click="retryCatalog">重试</base-button>
      </base-empty>
      <base-empty v-else-if="!isReady" class="library-hub__empty" title="正在读取素材库" />
      <base-empty
        v-else-if="!rows.length"
        class="library-hub__empty"
        size="sm"
        :title="hasFilter ? '没有找到匹配的' + typeLabel : '暂无' + typeLabel"
      >
        <base-button v-if="hasFilter" variant="secondary" size="sm" @click="reset">清空筛选</base-button>
      </base-empty>
      <template v-else>
        <ul class="asset-hub__list">
          <li
            v-for="item in rows"
            :key="item.id"
            class="asset-row"
            :class="{
              'asset-row--playing': !batching && playing(item),
              'asset-row--checked': batching && selectedIds.has(item.id),
            }"
            :tabindex="batching ? 0 : undefined"
            :aria-selected="batching ? selectedIds.has(item.id) : undefined"
            @keydown.space.prevent="batching && toggleRowSelection(item)"
          >
            <label v-if="batching" class="asset-row__select">
              <input
                v-model="selectedIds"
                type="checkbox"
                class="library-check"
                :value="item.id"
                :aria-label="'选择素材' + item.name"
              />
            </label>
            <button
              v-else
              type="button"
              class="asset-row__play"
              :class="{ 'asset-row__play--disabled': !item.playable }"
              :disabled="!item.playable"
              :title="item.playable ? (playing(item) ? '暂停' : '试听') : '暂无本地可播放音频'"
              :aria-pressed="item.playable ? playing(item) : undefined"
              :aria-label="
                item.playable
                  ? (playing(item) ? '暂停' : '试听') + typeLabel + '「' + item.name + '」'
                  : typeLabel + '「' + item.name + '」暂无本地可播放音频'
              "
              @click="play(item)"
            >
              <base-icon :icon="playing(item) ? 'Pause' : 'Play'" :size="15" fill="currentColor" aria-hidden="true" />
            </button>

            <div class="asset-row__body">
              <div class="asset-row__head">
                <strong class="asset-row__name" :title="item.name">{{ item.name }}</strong>
                <span class="asset-row__pill" :class="{ 'asset-row__pill--mood': 'mood' in item }">
                  {{ 'category' in item ? item.category : item.mood }}
                </span>
                <span class="asset-row__source" :class="{ 'asset-row__source--local': item.source !== 'builtin' }">
                  {{ item.source === 'builtin' ? '内置' : item.source === 'qwen' ? '千问生成' : '外部导入' }}
                </span>
                <span v-if="!item.playable" class="asset-row__unplayable">缺少音频</span>
              </div>
              <div class="asset-row__meta">
                <span class="asset-row__kw" :title="description(item)">{{ description(item) }}</span>
              </div>
            </div>

            <div v-if="'wave' in item" class="asset-row__wave" aria-hidden="true">
              <span
                v-for="(bar, idx) in item.wave"
                :key="idx"
                class="asset-row__bar"
                :style="{ height: `${Math.max(16, bar)}%` }"
              />
            </div>

            <span class="asset-row__mode" :class="{ 'asset-row__mode--loop': item.loop }">
              {{ item.loop ? (activeTab === 'sfx' ? '↻ 循环' : '↻ 循环铺底') : '单次' }}
            </span>

            <div class="asset-row__spec u-tabular" :title="spec(item)">{{ spec(item) }}</div>

            <div class="asset-row__ops">
              <sfx-download-button
                v-if="!batching && activeTab === 'sfx' && item.source === 'qwen' && item.playable"
                :job-id="item.id"
                :name="item.name"
                icon-only
              />
              <base-button
                v-if="!batching"
                variant="icon"
                size="sm"
                title="从素材库移除"
                :aria-label="'删除' + typeLabel + '「' + item.name + '」'"
                @click="remove(item)"
              >
                <base-icon icon="Trash2" :size="15" aria-hidden="true" />
              </base-button>
            </div>
          </li>
        </ul>

        <div v-if="appendError || isLoadingMore" class="library-hub__pager" aria-live="polite">
          <template v-if="appendError">
            <span class="library-hub__pager-error">{{ appendError }}</span>
            <base-button size="xs" variant="secondary" @click="retryLoadMore">重试加载更多</base-button>
          </template>
          <span v-else>正在加载更多素材…</span>
        </div>
      </template>
    </section>

    <template #footer>
      <transition name="library-batch">
        <footer
          v-if="batching"
          class="library-batch"
          :class="{ 'library-batch--with-player': Boolean(player.currentTrack.value) }"
          aria-label="素材批量操作"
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

    <asset-import-dialog
      v-model="isImportDialogOpen"
      :initial-kind="activeTab"
      lock-kind
      @imported-sfx="afterImport"
      @imported-bgm="afterImport"
    />
    <qwen-sfx-dialog v-if="generating" @close="generating = false" @saved="afterImport" />
  </base-page>
</template>

<script setup lang="ts">
import { useAssetLibraryStore } from '@/stores';
import SfxDownloadButton from '@/components/business/sfx-download-button/index.vue';
import AssetImportDialog from '@/components/business/asset-import-dialog/index.vue';
import QwenSfxDialog from '@/components/business/qwen-sfx-dialog/index.vue';

import { useAssetLibrary } from './composables/use-asset-library';

const {
  page,
  isReady,
  loadFailed,
  retryCatalog,
  activeTab,
  typeLabel,
  tabOptions,
  keyword,
  group,
  sourceFilter,
  loopFilter,
  groupOptions,
  sourceOptions,
  loopOptions,
  isImportDialogOpen,
  generating,
  hasFilter,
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
  toggleRowSelection,
  batching,
  exitBatch,
  player,
  playing,
  play,
  remove,
  reset,
  description,
  spec,
  afterImport,
} = useAssetLibrary();

const assetStore = useAssetLibraryStore();
const scrollElement = computed(() => page.value?.scrollElement);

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
