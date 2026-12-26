<template>
  <voice-picker-dialog
    v-model="choosing"
    :engine="props.engine"
    :character-name="target?.name"
    :selected-voice-id="target?.voiceId"
    @select="handleBind"
  />
  <voice-design-dialog
    v-if="props.engine !== 'ark'"
    v-model="designing"
    :novel-id="props.workId"
    :novel-title="props.title"
    :character-id="target?.id"
    :character-name="target?.name"
    :role-type="target?.roleType"
    :initial-gender="designed?.gender ?? target?.gender ?? null"
    :initial-age-group="designed?.ageGroup ?? target?.ageBand ?? null"
    :initial-prompt="
      designed?.designMeta?.prompt ||
      target?.voiceAdvice?.prompt ||
      (target?.roleType === 'narrator' ? target.storyProfile : '')
    "
    :role-draft="draft"
    :advice-source="
      designed
        ? '沿用已绑定音色的设计'
        : target?.voiceAdvice
          ? target.voiceAdvice.usedOutline
            ? 'AI 根据原稿片段和故事档案建议'
            : 'AI 根据原稿片段建议'
          : ''
    "
    :initial-label="target?.roleType === 'narrator' ? `${props.title} · ${target.name}` : ''"
    :initial-preview-text="designed?.designMeta?.previewText || target?.voiceAdvice?.preview || ''"
    @created="handleBind"
  />
</template>

<script setup lang="ts">
import { useVoiceLibraryStore } from '@/stores';
import VoiceDesignDialog from '@/components/business/voice-design-dialog/index.vue';
import VoicePickerDialog from '@/components/business/voice-picker-dialog/index.vue';
import type { WorkCharacterSummary } from '@foleystage/shared';
import type { VoiceActorOption } from '@/types';

/**
 * 角色选声与设计音色弹窗容器入参
 */
interface Props {
  engine?: import('@foleystage/shared').SpeechEngine;
  review?: { outline: string; excerpt: string };
  /**
   * 所属作品 ID
   */
  workId: string;

  /**
   * 所属作品名称
   */
  title: string;
}

const props = defineProps<Props>();

/**
 * 用户确认选择或设计保存音色后的绑定事件
 */
interface Emits {
  /**
   * 请求将指定全局音色持久化绑定到目标角色
   */
  bind: [characterId: string, voice: VoiceActorOption];
}

const emits = defineEmits<Emits>();

const target = ref<WorkCharacterSummary | undefined>(undefined);
const choosing = ref(false);
const designing = ref(false);

const library = useVoiceLibraryStore();
const designed = computed(() => {
  const voice = target.value?.voiceId && library.getVoiceById(target.value.voiceId);
  return voice && voice.designMeta ? voice : undefined;
});

const draft = computed(() => {
  const role = target.value;
  if (!role || !props.review) return undefined;
  return {
    workId: props.workId || undefined,
    title: props.title,
    profile: role.storyProfile,
    evidence: role.evidence || props.review.excerpt.slice(0, 400),
    outline: props.review.outline.slice(0, 2500),
  };
});

const open = (role: WorkCharacterSummary, mode: 'choose' | 'design'): void => {
  target.value = role;
  if (mode === 'choose' || props.engine === 'ark') {
    choosing.value = true;
  } else {
    designing.value = true;
  }
};

const handleBind = (voice: VoiceActorOption): void => {
  if (!target.value || (voice.source === 'preset') !== (props.engine === 'ark')) return;
  emits('bind', target.value.id, voice);
};

watch(
  () => [props.engine, props.workId],
  () => {
    choosing.value = false;
    designing.value = false;
    target.value = undefined;
  }
);
defineExpose({ open });
</script>
