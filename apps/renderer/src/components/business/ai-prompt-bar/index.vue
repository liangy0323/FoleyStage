<template>
  <div class="ai-prompt-bar" role="group" :aria-label="props.label">
    <div v-if="$slots.context" class="ai-prompt-bar__context">
      <slot name="context" />
    </div>

    <textarea
      ref="editor"
      v-model="text"
      class="ai-prompt-bar__editor"
      :aria-label="props.label"
      :placeholder="props.placeholder"
      :disabled="props.disabled"
      rows="1"
      @compositionstart="handleCompositionStart"
      @compositionend="handleCompositionEnd"
      @keydown.enter.exact="onEnter"
    />

    <div class="ai-prompt-bar__tools">
      <slot name="tools" />
      <chat-model :disabled="isToolbarDisabled" />
      <effort-picker
        v-if="activeModel && activeModel.capability.levels.length > 0"
        :key="activeModel.id"
        :model="activeModel"
        :disabled="isToolbarDisabled"
      />
      <button
        type="button"
        class="ai-prompt-bar__send"
        :class="{ 'is-busy': props.busy }"
        :disabled="!props.busy && !canSend"
        :aria-label="props.busy ? '停止生成' : '发送'"
        :title="props.busy ? '停止生成' : '发送 (Enter)，换行 (Shift + Enter)'"
        @click="handleAction"
      >
        <base-icon v-if="props.busy" icon="Square" :size="12" fill="currentColor" aria-hidden="true" />
        <base-icon v-else icon="ArrowUp" :size="18" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import ChatModel from '@/components/business/chat-model/index.vue';
import { useSettingsStore } from '@/stores';
import type { AiPromptSendOptions } from '@/types';

import EffortPicker from './effort-picker.vue';

/**
 * 全局统一 AI 对话输入栏入参
 */
interface Props {
  /**
   * 读屏标签与输入分组名称
   */
  label: string;

  /**
   * 输入框占位文案
   */
  placeholder: string;

  /**
   * 是否禁用输入与工具栏交互
   */
  disabled?: boolean;

  /**
   * 是否处于生成或整理中（发送按钮切换为停止按钮）
   */
  busy?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
  busy: false,
});

const text = defineModel<string>({ required: true });

/**
 * 全局统一 AI 对话输入栏事件
 */
interface Emits {
  /**
   * 提交非空文本，并附带当前激活的模型与思考强度偏好
   */
  send: [text: string, options: AiPromptSendOptions];

  /**
   * 请求停止当前正在进行的生成或整理
   */
  stop: [];
}

const emit = defineEmits<Emits>();

const settings = useSettingsStore();
const { activeModel } = storeToRefs(settings);

const editor = useTemplateRef<HTMLTextAreaElement>('editor');
const isComposing = ref(false);

const isToolbarDisabled = computed<boolean>(() => Boolean(props.disabled || props.busy));
const canSend = computed<boolean>(
  () => !props.disabled && !props.busy && !settings.isMutating && text.value.trim().length > 0
);

const focus = (options?: FocusOptions): void => {
  editor.value?.focus(options);
};

const send = (): void => {
  if (!canSend.value) {
    return;
  }

  const current = activeModel.value;
  emit('send', text.value.trim(), {
    providerId: current?.id ?? '',
    model: current?.model ?? '',
    effort: current?.effort ?? null,
  });
  focus({ preventScroll: true });
};

const handleAction = (): void => {
  if (props.busy) {
    emit('stop');
    return;
  }
  send();
};

const handleCompositionStart = (): void => {
  isComposing.value = true;
};

const handleCompositionEnd = (): void => {
  isComposing.value = false;
};

const onEnter = (event: KeyboardEvent): void => {
  if (event.isComposing || event.keyCode === 229 || isComposing.value) {
    return;
  }
  event.preventDefault();
  send();
};

defineExpose({ focus });
</script>

<style lang="scss" src="./index.scss" scoped></style>
