<template>
  <article class="app-card app-card--interactive role-card" :class="{ 'is-muted': props.review && !selected }">
    <div class="role-card__head">
      <button type="button" class="role-card__profile" :aria-label="`编辑${props.role.name}`" @click="emits('edit')">
        <base-poster class="role-card__cover" :src="props.portrait" alt="" />
        <span class="role-card__body">
          <span class="role-card__name">
            <strong :title="props.role.name">{{ props.role.name }}</strong>
            <small v-if="roleBadge">{{ roleBadge }}</small>
            <base-icon class="role-card__pencil" icon="Pencil" :size="13" aria-hidden="true" />
          </span>
          <span class="role-card__description" :title="props.role.storyProfile || undefined">
            {{
              props.role.storyProfile || (props.role.roleType === 'narrator' ? '设置本剧的旁白风格' : '添加性格描述')
            }}
          </span>
        </span>
      </button>
      <label v-if="props.review && props.role.roleType !== 'narrator'" class="role-card__check">
        <input v-model="selected" type="checkbox" class="library-check" :aria-label="`加入${props.role.name}`" />
      </label>
    </div>

    <blockquote v-if="props.review && props.evidence" class="role-card__source" :title="props.evidence">
      <span>{{ props.evidence }}</span>
    </blockquote>

    <div class="role-card__tools">
      <button
        v-if="hasBoundVoice"
        type="button"
        class="role-card__voice has-voice"
        :disabled="isPreviewLoading"
        :aria-label="`试听${boundVoiceLabel}`"
        @click="handlePreview"
      >
        <base-loading v-if="isPreviewLoading" :size="14" />
        <base-icon v-else :icon="isPlayingBoundVoice ? 'Pause' : 'Play'" :size="14" aria-hidden="true" />
        <span :title="boundVoiceLabel">{{ boundVoiceLabel }}{{ props.role.voicePreviewOnly ? ' · 仅试听' : '' }}</span>
      </button>
      <button
        type="button"
        class="role-card__voice"
        :disabled="props.busy"
        :aria-label="props.role.name + (hasBoundVoice ? '更换配音' : '选择音色')"
        @click="emits('voice', 'choose')"
      >
        <base-icon :icon="hasBoundVoice ? 'RefreshCw' : 'Mic'" :size="14" aria-hidden="true" />
        {{ hasBoundVoice ? '更换' : '选择音色' }}
      </button>
      <button
        v-if="!hasBoundVoice && props.engine !== 'ark'"
        type="button"
        class="role-card__voice"
        :disabled="props.busy"
        :aria-label="`${props.role.name}设计音色`"
        @click="emits('voice', 'design')"
      >
        <base-icon icon="Sparkles" :size="14" aria-hidden="true" />设计音色
      </button>
    </div>
  </article>
</template>

<script setup lang="ts">
import { toast, useAudioPlayer } from '@/composables';
import { speechError } from '@/services/modules/desktop-voice';
import { useVoiceLibraryStore } from '@/stores';
import type { WorkCharacterSummary } from '@foleystage/shared';
import type { VoiceActorOption } from '@/types';
import { projectAvatar } from '@/utils';

/**
 * 作品角色卡片入参
 */
interface Props {
  /** 角色只能使用本作品引擎下的音色。 */
  engine?: import('@foleystage/shared').SpeechEngine;

  /**
   * 角色持久化摘要（含旁白与普通角色）
   */
  role: WorkCharacterSummary;

  /**
   * 卡片展示头像地址（旁白固定为共用麦克风头像）
   */
  portrait?: string;

  /**
   * 是否正在提交绑定操作
   */
  busy?: boolean;

  /**
   * 是否处于选角审核模式（显示勾选框与原文依据）
   */
  review?: boolean;

  /**
   * 提取依据短引文（仅 review 模式展示）
   */
  evidence?: string;
}

const props = withDefaults(defineProps<Props>(), {
  portrait: '',
  busy: false,
  review: false,
  evidence: '',
});

const selected = defineModel<boolean>('selected', { default: true });

/**
 * 角色卡片事件
 */
interface Emits {
  /**
   * 打开角色编辑弹框
   */
  edit: [];

  /**
   * 打开音色选择器或设计音色弹框
   */
  voice: [mode: 'choose' | 'design'];
}

const emits = defineEmits<Emits>();

const voiceStore = useVoiceLibraryStore();
const player = useAudioPlayer();

const isPreviewLoading = ref(false);
let previewSeq = 0;

const hasBoundVoice = computed<boolean>(() => Boolean(props.role.voiceId && props.role.voiceName));
const boundVoiceLabel = computed<string>(() => {
  if (!props.role.voiceId) return '';
  return voiceStore.getVoiceById(props.role.voiceId)?.label ?? props.role.voiceName ?? '';
});
const isPlayingBoundVoice = computed<boolean>(() =>
  Boolean(props.role.voiceId && player.isTrackPlaying(props.role.voiceId))
);

const roleBadge = computed<string>(() => {
  if (props.role.roleType === 'narrator') return props.role.name === '旁白' ? '' : '旁白';
  if (props.role.roleType === 'lead') return '主角';
  if (props.role.roleType === 'supporting') return '配角';
  return '';
});

const handlePreview = async (): Promise<void> => {
  const voiceId = props.role.voiceId;
  if (!voiceId) return;

  if (player.isTrackActive(voiceId)) {
    player.togglePlay();
    return;
  }

  const seq = ++previewSeq;
  isPreviewLoading.value = true;
  try {
    if (!voiceStore.ready || !voiceStore.getVoiceById(voiceId)) {
      await voiceStore.loadCatalog();
    }
    const voice: VoiceActorOption | undefined =
      voiceStore.getVoiceById(voiceId) ??
      (props.engine !== 'ark' && props.role.voiceSource === 'preset'
        ? {
            id: voiceId,
            source: 'preset',
            label: boundVoiceLabel.value,
            provider: '百炼千问',
            style: '历史绑定 · 仅试听',
            previewOnly: true,
            gender: props.role.gender ?? 'neutral',
          }
        : undefined);
    if (!voice) {
      toast.info('音色已不可用，请重新选择');
      return;
    }

    player.closePlayer();
    const meta = voice.designMeta ?? voice.cloneMeta;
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
      badge: '角色试听',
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
      isPreviewLoading.value = false;
    }
  }
};

onBeforeUnmount(() => {
  previewSeq += 1;
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
