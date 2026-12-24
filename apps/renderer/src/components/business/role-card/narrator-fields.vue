<template>
  <label>
    本剧称呼
    <base-input
      v-model="name"
      maxlength="64"
      :disabled="props.disabled"
      aria-label="本剧称呼"
      placeholder="旁白"
      @keydown.enter.prevent="emits('submit')"
    />
  </label>
  <label>
    旁白风格
    <textarea
      v-model="persona"
      class="narrator-style"
      rows="4"
      :disabled="props.disabled"
      :maxlength="VOICE_DESIGN_PROMPT_MAX_CHARS"
      aria-label="旁白风格"
      placeholder="例如，像老朋友讲一段趣事，语速轻快，抖包袱前稍微停一下。"
    />
  </label>
</template>

<script setup lang="ts">
import { VOICE_DESIGN_PROMPT_MAX_CHARS } from '@/utils';

const name = defineModel<string>('name', { required: true });
const persona = defineModel<string>('persona', { required: true });

/**
 * 旁白字段入参
 */
interface Props {
  /**
   * 提交期间禁用输入
   */
  disabled?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
});

/**
 * 旁白字段提交事件
 */
interface Emits {
  /**
   * 回车触发表单保存
   */
  submit: [];
}

const emits = defineEmits<Emits>();
</script>

<style scoped>
label {
  display: grid;
  gap: 8px;
}

.narrator-style {
  width: 100%;
  min-width: 0;
  resize: vertical;
  padding: 10px 12px;
  background: var(--bg-field);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  color: var(--text-primary);
  font-size: var(--font-size-base);
  line-height: 1.7;
}

.narrator-style:focus {
  outline: none;
  border-color: var(--color-primary);
}
</style>
