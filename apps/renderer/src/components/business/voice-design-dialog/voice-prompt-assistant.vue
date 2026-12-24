<template>
  <section class="prompt-assistant">
    <header class="prompt-assistant__context">
      <div>
        <strong>{{ props.name || '新建音色' }}</strong>
        <span v-if="props.work">《{{ props.work }}》</span>
      </div>
      <small>{{ formatVoiceAgeGroup(props.ageGroup) }} · {{ formatVoiceGender(props.gender) }}</small>
    </header>
    <p v-if="props.preview.trim()" class="prompt-assistant__sample" :title="props.preview">
      <base-icon icon="AudioLines" :size="15" aria-hidden="true" />
      <span>{{ props.preview }}</span>
    </p>

    <div class="prompt-assistant__draft">
      <header>
        <label for="voice-prompt-suggestion">
          <base-icon icon="Sparkles" :size="15" aria-hidden="true" />声音描述建议
        </label>
        <div v-if="versions.length > 1" class="prompt-assistant__versions">
          <base-button variant="icon" size="xs" aria-label="上一版" :disabled="index === 0" @click="select(index - 1)">
            <base-icon icon="ChevronLeft" :size="14" aria-hidden="true" />
          </base-button>
          <small aria-live="polite">第 {{ index + 1 }} 版</small>
          <base-button
            variant="icon"
            size="xs"
            aria-label="下一版"
            :disabled="index === versions.length - 1"
            @click="select(index + 1)"
          >
            <base-icon icon="ChevronRight" :size="14" aria-hidden="true" />
          </base-button>
        </div>
      </header>
      <p v-if="revision.request" class="prompt-assistant__request" :title="revision.request">
        {{ revision.request }}
      </p>
      <textarea
        id="voice-prompt-suggestion"
        ref="editor"
        v-model="draft"
        :aria-invalid="tooLong"
        placeholder="在这里调整声音描述"
      />
      <small class="prompt-assistant__count u-tabular" :class="{ 'is-over': tooLong }">
        {{ tooLong ? '请精简后再采纳 · ' : '' }}{{ length }} / {{ maxChars }}
      </small>
    </div>

    <div class="prompt-assistant__compose">
      <textarea
        ref="input"
        v-model="request"
        rows="2"
        aria-label="继续调整声音描述"
        placeholder="说说想怎么调，比如「声音再低一点，尾音带点笑意」"
        @keydown.enter.exact="onEnter"
      />
      <footer>
        <chat-model />
        <base-button size="sm" variant="primary" :disabled="!request.trim()" @click="revise">
          <base-icon icon="Send" :size="14" aria-hidden="true" />发送
        </base-button>
      </footer>
    </div>
  </section>
</template>

<script setup lang="ts">
import ChatModel from '@/components/business/chat-model/index.vue';
import type { CharacterAgeGroup, CharacterGender } from '@/types';
import { formatVoiceAgeGroup, formatVoiceGender, VOICE_DESIGN_PROMPT_MAX_CHARS as maxChars } from '@/utils';

import { reviseVoicePrompt } from './prompt-demo';

/**
 * 声音描述 AI 整理助手上下文参数
 */
interface Props {
  /**
   * 音色或角色展示名
   */
  name: string;

  /**
   * 关联作品名称
   */
  work: string;

  /**
   * 当前声线性别
   */
  gender: CharacterGender;

  /**
   * 当前声线年龄段
   */
  ageGroup: CharacterAgeGroup;

  /**
   * 当前试镜台词原文
   */
  preview: string;
}

const props = defineProps<Props>();
const draft = defineModel<string>({ required: true });

const request = ref('');
const versions = ref([{ request: '', text: draft.value }]);
const index = ref(0);
const revision = computed(() => versions.value[index.value]!);
const length = computed<number>(() => [...draft.value.trim()].length);
const tooLong = computed<boolean>(() => length.value > maxChars);
const editor = useTemplateRef<HTMLTextAreaElement>('editor');
const input = useTemplateRef<HTMLTextAreaElement>('input');

const select = (target: number): void => {
  revision.value.text = draft.value;
  index.value = target;
  draft.value = revision.value.text;
  void nextTick(() => editor.value?.scrollTo(0, 0));
};

const revise = (): void => {
  const detail = request.value.trim();
  if (!detail) return;
  versions.value.push({ request: detail, text: reviseVoicePrompt(draft.value, detail) });
  select(versions.value.length - 1);
  request.value = '';
  input.value?.focus();
};

const onEnter = (event: KeyboardEvent): void => {
  if (event.isComposing) return;
  event.preventDefault();
  revise();
};

onMounted(() => input.value?.focus({ preventScroll: true }));
</script>

<style lang="scss" src="./voice-prompt-assistant.scss" scoped></style>
