<template>
  <base-dialog v-model="isOpen" :title="dialogTitle" :width="800" align-center :body-padding="false">
    <div class="voice-picker">
      <header class="voice-picker__tabs" role="tablist" aria-label="音色来源分类">
        <button
          v-for="tab in sourceTabs"
          :key="tab.value"
          type="button"
          role="tab"
          class="voice-picker__tab"
          :aria-selected="activeTab === tab.value"
          @click="activeTab = tab.value"
        >
          <span>{{ tab.label }}</span>
          <span class="voice-picker__tab-count u-tabular">{{ tab.count }}</span>
        </button>
      </header>

      <p v-if="isOpen && props.engine === 'ark'" class="voice-picker__notice">
        <ark-catalog-status>
          火山内置音色 · 试听已有样例和绑定不占专属槽位，正式配音 ¥{{ VOICE_RATES.arkYuanPerMinute }}／分钟。
        </ark-catalog-status>
      </p>
      <div class="voice-picker__toolbar">
        <div class="voice-picker__filters">
          <base-segmented v-model="genderFilter" :options="genderOptions" size="sm" aria-label="声线性别筛选" />
        </div>

        <base-input
          v-model="keyword"
          type="search"
          size="sm"
          clearable
          class="voice-picker__search"
          aria-label="搜索配音演员"
          :placeholder="props.engine === 'ark' ? '搜索音色、语言、方言或风格' : '搜索音色、风格或关联角色'"
        >
          <template #prefix>
            <base-icon icon="Search" :size="14" aria-hidden="true" />
          </template>
        </base-input>
      </div>

      <base-scrollbar class="voice-picker__scroll" :max-height="420">
        <div v-if="voiceStore.loadFailed && voices.length === 0" class="voice-picker__empty">
          <base-empty size="sm" title="暂时无法读取音色库" description="请检查本地数据库或网络设置后重试。">
            <base-button variant="secondary" size="sm" @click="handleReloadCatalog">
              <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />重试
            </base-button>
          </base-empty>
        </div>

        <div v-else-if="filteredVoices.length === 0" class="voice-picker__empty">
          <base-empty
            size="sm"
            :title="
              voices.length
                ? `当前「${currentTabLabel}」下没有匹配的音色`
                : props.engine === 'ark'
                  ? '暂无可用内置音色'
                  : '暂无可绑定音色，请返回角色卡设计音色或先克隆声音'
            "
          >
            <base-button v-if="hasActiveFilter" variant="secondary" size="sm" @click="handleResetFilters">
              重置筛选条件
            </base-button>
          </base-empty>
        </div>

        <div v-else class="voice-picker__grid">
          <article
            v-for="voice in filteredVoices"
            :key="voice.id"
            class="voice-item"
            :class="{
              'voice-item--selected': draftVoiceId === voice.id,
              'voice-item--playing': isTrackPlaying(voice.id),
            }"
          >
            <button
              type="button"
              class="voice-item__select"
              :aria-label="`选择 ${voice.label}`"
              :aria-pressed="draftVoiceId === voice.id"
              @click="draftVoiceId = voice.id"
              @dblclick="handleConfirmVoice(voice)"
            />
            <button
              type="button"
              class="voice-item__play"
              :class="{ 'voice-item__play--playing': isTrackPlaying(voice.id) }"
              :disabled="loadingVoiceId === voice.id"
              :aria-label="isTrackPlaying(voice.id) ? `暂停试听 ${voice.label}` : `试听 ${voice.label}`"
              :title="isTrackPlaying(voice.id) ? '暂停试听' : '点击试听'"
              @click.stop="handlePreviewVoice(voice)"
            >
              <base-poster
                v-if="voice.avatarUrl"
                class="voice-item__avatar"
                :src="voice.avatarUrl"
                :fallback="projectAvatar(voice.id)"
              />
              <base-loading v-if="loadingVoiceId === voice.id" :size="14" />
              <base-icon v-else :icon="isTrackPlaying(voice.id) ? 'Pause' : 'Play'" :size="14" aria-hidden="true" />
            </button>

            <div class="voice-item__body">
              <div class="voice-item__top">
                <strong class="voice-item__name" :title="voice.label">{{ voice.label }}</strong>
                <span
                  class="voice-item__check"
                  :class="{ 'voice-item__check--visible': draftVoiceId === voice.id }"
                  aria-hidden="true"
                >
                  <base-icon icon="Check" :size="14" />
                </span>
              </div>

              <div class="voice-item__tags">
                <span
                  class="voice-item__tag"
                  :class="{ 'voice-item__tag--clone': voice.source === 'design' || voice.source === 'clone' }"
                >
                  {{ voice.previewOnly ? '仅试听 · 不可配音' : currentTabLabel }}
                </span>
                <span v-if="voice.designMeta?.linkedCharacterName" class="voice-item__tag">
                  {{ voice.designMeta.linkedCharacterName }}
                </span>
                <span v-if="formatVoiceTraits(voice)" class="voice-item__tag">
                  {{ formatVoiceTraits(voice) }}
                </span>
              </div>

              <p class="voice-item__style">{{ voice.style }}</p>
            </div>
          </article>
        </div>
      </base-scrollbar>
    </div>

    <template #footer="{ close }">
      <div class="voice-picker__foot">
        <span class="voice-picker__selected">
          {{
            selectedVoice?.previewOnly
              ? '该样音仅供试听，请选择已授权的音色'
              : selectedVoice
                ? `已选：${selectedVoice.label}`
                : '点击播放可在右下角即时试听，双击卡片或点确认完成绑定'
          }}
        </span>

        <div class="voice-picker__actions">
          <base-button variant="secondary" @click="close">取消</base-button>
          <base-button variant="primary" :disabled="!selectedVoice || selectedVoice.previewOnly" @click="handleConfirm"
            >确认选择</base-button
          >
        </div>
      </div>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { VOICE_RATES } from '@foleystage/shared';
import ArkCatalogStatus from '@/components/business/ark-catalog-status/index.vue';
import { toast, useAudioPlayer } from '@/composables';
import { speechError } from '@/services/modules/desktop-voice';
import { useSettingsStore, useVoiceLibraryStore } from '@/stores';
import type { SegmentedOption, VoiceActorOption, VoiceSource } from '@/types';
import { formatVoiceAgeGroup, formatVoiceGender, matchesVoice, projectAvatar, voiceGenderOptions } from '@/utils';

const isOpen = defineModel<boolean>({ default: false });

/**
 * 音色选择器入参
 */
interface Props {
  engine?: import('@foleystage/shared').SpeechEngine;
  /**
   * 打开时已绑定的音色标识
   */
  selectedVoiceId?: string | null;

  /**
   * 正在配置声音的角色名称
   */
  characterName?: string;
}

const props = withDefaults(defineProps<Props>(), {
  engine: 'qwen',
  selectedVoiceId: '',
  characterName: '',
});

/**
 * 音色选择器事件
 */
interface Emits {
  /**
   * 用户显式确认当前选中的音色
   */
  select: [voice: VoiceActorOption];
}

const emits = defineEmits<Emits>();

const voiceStore = useVoiceLibraryStore();
const settings = useSettingsStore();
const voices = computed(() =>
  voiceStore.voices.filter(
    (v) =>
      !v.previewOnly &&
      (v.source === 'preset') === (props.engine === 'ark') &&
      (!v.workspaceId || !settings.speech.workspaceId || v.workspaceId === settings.speech.workspaceId)
  )
);
const player = useAudioPlayer();
const { isTrackPlaying } = player;

const genderOptions: readonly SegmentedOption<string>[] = [
  { value: 'all', label: '全部' },
  ...voiceGenderOptions.map((item) => ({ value: String(item.value), label: item.label })),
];

const activeTab = ref<VoiceSource>('design');
const genderFilter = ref<string>('all');
const keyword = ref('');
const draftVoiceId = ref('');
const loadingVoiceId = ref('');
let previewSeq = 0;

const sourceTabs = computed<readonly { value: VoiceSource; label: string; count: number }[]>(() =>
  props.engine === 'ark'
    ? [{ value: 'preset', label: '内置音色 · 推荐', count: voices.value.length }]
    : [
        { value: 'design', label: '音色设计', count: voices.value.filter((v) => v.source === 'design').length },
        { value: 'clone', label: '音色克隆', count: voices.value.filter((v) => v.source === 'clone').length },
      ]
);

const currentTabLabel = computed<string>(
  () => sourceTabs.value.find((tab) => tab.value === activeTab.value)?.label ?? '音色库'
);

const dialogTitle = computed<string>(
  () =>
    (props.engine === 'ark' ? '火山 · ' : '千问 · ') +
    (props.characterName.trim() ? `为「${props.characterName.trim()}」选择配音演员` : '选择配音演员')
);

const hasActiveFilter = computed<boolean>(() => genderFilter.value !== 'all' || keyword.value.trim().length > 0);

const filteredVoices = computed<VoiceActorOption[]>(() =>
  voices.value.filter((voice) => {
    if (voice.source !== activeTab.value) return false;
    if (genderFilter.value !== 'all' && voice.gender !== genderFilter.value) return false;
    return matchesVoice(voice, keyword.value, voiceStore.getVoiceBindings(voice.id));
  })
);

const selectedVoice = computed<VoiceActorOption | undefined>(() =>
  voices.value.find((item) => item.id === draftVoiceId.value)
);

const formatVoiceTraits = (voice: VoiceActorOption): string =>
  [formatVoiceGender(voice.gender), formatVoiceAgeGroup(voice.ageGroup)].filter(Boolean).join(' · ');

const cancelPendingPreview = (): void => {
  previewSeq += 1;
  loadingVoiceId.value = '';
};

const handlePreviewVoice = async (voice: VoiceActorOption): Promise<void> => {
  const seq = ++previewSeq;
  loadingVoiceId.value = '';
  if (player.isTrackActive(voice.id)) {
    player.togglePlay();
    return;
  }
  player.closePlayer();
  const meta = voice.designMeta ?? voice.cloneMeta;
  loadingVoiceId.value = voice.id;
  try {
    const result = voiceStore.ensurePlayableAudioUrl(voice);
    const voiceUrlOwned = typeof result !== 'string';
    const audioUrl = await result;
    if (previewSeq !== seq || player.currentTrack.value) {
      if (voiceUrlOwned && audioUrl.startsWith('blob:')) URL.revokeObjectURL(audioUrl);
      return;
    }
    player.playTrack({
      id: voice.id,
      title: voice.label,
      subtitle: meta?.previewText || voice.style,
      badge: currentTabLabel.value,
      coverUrl: voice.avatarUrl || meta?.coverUrl || projectAvatar(voice.id),
      duration: meta?.previewDurationSec ?? 0,
      audioUrl,
      releaseOnClose: voiceUrlOwned,
    });
  } catch (error) {
    if (previewSeq === seq) {
      toast.error(speechError(error, '样音读取失败，请重试'));
    }
  } finally {
    if (previewSeq === seq) {
      loadingVoiceId.value = '';
    }
  }
};

const handleResetFilters = (): void => {
  genderFilter.value = 'all';
  keyword.value = '';
};

const handleReloadCatalog = async (): Promise<void> => {
  await voiceStore.loadCatalog();
};

const handleConfirmVoice = (voice: VoiceActorOption): void => {
  if (!voices.value.some((item) => item.id === voice.id)) return;
  if (voice.previewOnly) {
    toast.info('该声音仅供试听，请选择可用于配音的音色');
    return;
  }
  emits('select', voice);
  isOpen.value = false;
};

const handleConfirm = (): void => {
  if (!selectedVoice.value) return;
  handleConfirmVoice(selectedVoice.value);
};

const pickDefaultTab = (): VoiceSource => {
  if (props.engine === 'ark') return 'preset';
  const bound = voices.value.find((item) => item.id === draftVoiceId.value);
  if (bound) return bound.source;
  if (voices.value.some((item) => item.source === 'design')) return 'design';
  if (voices.value.some((item) => item.source === 'clone')) return 'clone';
  return 'design';
};

watch(activeTab, cancelPendingPreview);
watch(isOpen, async (isNowOpen, _, onCleanup) => {
  cancelPendingPreview();
  let active = true;
  onCleanup(() => {
    active = false;
  });
  if (!isNowOpen) return;
  draftVoiceId.value = props.selectedVoiceId || '';
  genderFilter.value = 'all';
  keyword.value = '';
  activeTab.value = pickDefaultTab();
  await voiceStore.loadCatalog();
  if (!active || !isOpen.value) return;
  activeTab.value = pickDefaultTab();
});

onBeforeUnmount(cancelPendingPreview);
</script>

<style lang="scss" src="./index.scss" scoped></style>
