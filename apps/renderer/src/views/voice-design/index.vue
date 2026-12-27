<template>
  <base-page ref="page" @reach-bottom="loadMore">
    <section
      class="library-hub voice-hub"
      :class="{ 'library-hub--with-player': Boolean(player.currentTrack.value) && !batching }"
      aria-label="音色设计"
    >
      <div class="voice-hub__engines">
        <base-segmented v-model="engine" :options="engineOptions" aria-label="配音引擎" />
        <button v-if="engine === 'ark'" type="button" class="voice-hub__why" @click="showReason = true">
          音色设计 · 规划中 <span>了解原因</span><base-icon icon="CircleHelp" :size="14" />
        </button>
      </div>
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
            {{ tab.label }}<small v-if="tab.value === 'preset'" class="voice-hub__recommended">推荐</small
            ><span v-if="engine !== 'ark' || tab.value !== 'clone'" class="library-tabs__count u-tabular">{{
              tab.count
            }}</span>
            <small v-else>规划中</small>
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
          <base-button
            v-else-if="!batching && engine === 'qwen' && activeTab === 'clone'"
            size="sm"
            variant="primary"
            @click="openClone"
          >
            <base-icon icon="Mic" :size="15" aria-hidden="true" />克隆音色
          </base-button>
        </div>
      </header>

      <section v-if="engine === 'ark' && activeTab === 'clone'" class="voice-hub__planned">
        <base-icon icon="Mic" :size="24" />
        <h3>火山音色克隆 · 规划中</h3>
        <p>
          需要已获授权的干声和专属音色槽位。后付费槽位公开价 ¥{{
            VOICE_RATES.arkSlotYuan
          }}／个，首次正式合成可能收取槽位费，试镜与配音另计。首次付费启用后，音色将锁定。
        </p>
        <p>
          豆包语音的复刻槽位与方舟配音分开授权。幕声还需核实剩余训练次数、覆盖影响和方舟引用权限。现在无需购买槽位。
        </p>
        <base-button size="sm" @click="activeTab = 'preset'">浏览内置音色</base-button>
      </section>
      <template v-else>
        <p class="voice-hub__hint">
          <base-icon icon="Info" :size="14" />
          <ark-catalog-status v-if="engine === 'ark'">
            内置音色无需购买专属槽位。试听已有样例、选用和绑定不产生合成费用，正式配音按生成时长 ¥{{
              VOICE_RATES.arkYuanPerMinute
            }}／分钟计费。
          </ark-catalog-status>
          <span v-else-if="activeTab === 'clone'"
            >克隆创建免费，需本人或已授权的干声。Plus 试镜按 ¥{{
              VOICE_RATES.plusMicrosPerUnit / 100
            }}／万计费字符估算，正式配音另计。</span
          >
          <span v-else
            >设计音色免费，占用千问云端音色名额。可直接试听随创建返回的样音，另行合成和正式配音按用量计费。</span
          >
        </p>
        <div class="library-hub__tools">
          <div class="library-hub__filters">
            <base-select
              v-if="engine === 'qwen'"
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
              :placeholder="engine === 'ark' ? '搜索音色、语言、方言或风格' : '搜索音色名称、描述'"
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
          :title="engine === 'ark' ? '暂无内置音色' : activeTab === 'clone' ? '还没有克隆音色' : '还没有设计音色'"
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
                :src="voice.avatarUrl ?? voice.designMeta?.coverUrl ?? voice.cloneMeta?.coverUrl"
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
                :aria-label="
                  batching
                    ? undefined
                    : voice.source === 'preset'
                      ? '试听内置音色' + voice.label
                      : '查看' + voice.label + '详情'
                "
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
              <div v-else-if="voice.source !== 'preset'" class="voice-card__actions">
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
      </template>
    </section>
    <base-dialog v-model="showReason" title="火山音色设计 · 规划中" :width="480" align-center>
      <div class="voice-hub__explanation">
        <p>
          火山支持根据文字或角色图片设计音色。每个专属槽位对应一个音色 ID，首档公开价约 ¥{{
            VOICE_RATES.arkSlotYuan
          }}／个，设计次数有限，正式配音另计。
        </p>
        <p>
          幕声还需核对槽位归属、剩余次数、重新设计对已有角色的影响，以及整段配音的兼容性。当前可先选用内置音色，无需购买槽位。
        </p>
      </div>
    </base-dialog>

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
import { VOICE_RATES } from '@foleystage/shared';
import type BasePage from '@/components/base/base-page/index.vue';
import ArkCatalogStatus from '@/components/business/ark-catalog-status/index.vue';
import VoiceDesignDialog from '@/components/business/voice-design-dialog/index.vue';
import { formatVoiceAgeGroup, formatVoiceGender, projectAvatar } from '@/utils';

import VoiceCardActions from './components/voice-card-actions/index.vue';
import VoiceDetailDialog from './components/voice-detail-dialog/index.vue';
import { useVoiceDesignList } from './composables/use-voice-design-list';

const showReason = ref(false);
const engineOptions = [
  { value: 'qwen', label: '千问' },
  { value: 'ark', label: '火山' },
] as const;
const {
  engine,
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
