<template>
  <voice-picker-dialog
    v-model="choosing"
    :character-name="target?.name"
    :selected-voice-id="target?.voiceId"
    @select="handleBind"
  />
  <voice-design-dialog
    v-model="designing"
    :novel-id="props.workId"
    :novel-title="props.title"
    :character-id="target?.id"
    :character-name="target?.name"
    :role-type="target?.roleType"
    :initial-gender="target?.gender ?? 'female'"
    :initial-age-group="target?.ageBand ?? 'young'"
    :initial-prompt="target?.storyProfile ?? ''"
    :initial-label="target?.roleType === 'narrator' ? `${props.title} · ${target.name}` : ''"
    :initial-preview-text="narratorAuditionText"
    @created="handleBind"
  />
</template>

<script setup lang="ts">
import VoiceDesignDialog from '@/components/business/voice-design-dialog/index.vue';
import VoicePickerDialog from '@/components/business/voice-picker-dialog/index.vue';
import type { VoiceActorOption, WorkCharacterSummary } from '@/types';

/**
 * 角色选声与设计音色弹窗容器入参
 */
interface Props {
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

const narratorAuditionText = computed<string>(() => {
  if (!designing.value || target.value?.roleType !== 'narrator') return '';
  return `欢迎收听《${props.title}》。故事，就从这里开始。`;
});

const open = (role: WorkCharacterSummary, mode: 'choose' | 'design'): void => {
  target.value = role;
  if (mode === 'choose') {
    choosing.value = true;
  } else {
    designing.value = true;
  }
};

const handleBind = (voice: VoiceActorOption): void => {
  if (!target.value) return;
  emits('bind', target.value.id, voice);
};

defineExpose({ open });
</script>
