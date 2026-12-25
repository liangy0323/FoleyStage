<template>
  <section class="prompt-assistant">
    <template v-if="hasSuggestion || isRevising">
      <header class="prompt-assistant__context">
        <div>
          <strong>{{ props.name || '新建音色' }}</strong>
          <span v-if="props.work">《{{ props.work }}》</span>
        </div>
        <small>{{ (props.ageGroup ? formatVoiceAgeGroup(props.ageGroup) : '未指定') }} · {{ (props.gender ? formatVoiceGender(props.gender) : '未指定') }}</small>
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
            <base-button
              variant="icon"
              size="xs"
              aria-label="上一版"
              :disabled="isRevising || index === 0"
              @click="select(index - 1)"
            >
              <base-icon icon="ChevronLeft" :size="14" aria-hidden="true" />
            </base-button>
            <small aria-live="polite">第 {{ index + 1 }} 版</small>
            <base-button
              variant="icon"
              size="xs"
              aria-label="下一版"
              :disabled="isRevising || index === versions.length - 1"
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
          :readonly="isRevising"
          :aria-invalid="tooLong"
          placeholder="在这里调整声音描述"
        />
        <small class="prompt-assistant__count u-tabular" :class="{ 'is-over': tooLong }">
          {{ tooLong ? '请精简后再采纳 · ' : '' }}{{ length }} / {{ maxChars }}
        </small>
      </div>
    </template>
    <div v-if="status" role="status" class="prompt-assistant__status">
      <small>{{ status }}</small><task-time v-if="isRevising" :pulse="draft || status" />
      <base-button v-if="!isRevising && request.trim()" size="xs" variant="ghost" @click="retry">重新整理</base-button>
    </div>

    <ai-prompt-bar
      ref="input"
      v-model="request"
      class="prompt-assistant__compose"
      :label="hasSuggestion ? '继续调整声音描述' : '描述你想要的声音'"
      :placeholder="
        hasSuggestion
          ? '说说想怎么调，比如「声音再低一点，尾音带点笑意」'
          : '你想要什么样的声音？比如「声音低沉、略带沙哑，像深夜讲故事」'
      "
      :busy="isRevising"
      @send="handleRevise"
      @stop="handleStopRevise"
    />
  </section>
</template>

<script setup lang="ts">
import TaskTime from '@/components/business/task-time.vue';
import AiPromptBar from '@/components/business/ai-prompt-bar/index.vue';
import type { AiPromptSendOptions, CharacterAgeGroup, CharacterGender } from '@/types';
import { formatVoiceAgeGroup, formatVoiceGender, VOICE_DESIGN_PROMPT_MAX_CHARS as maxChars } from '@/utils';

import { runVoicePrompt } from '@/services';
import { useSettingsStore } from '@/stores';

/**
 * 声音描述 AI 整理助手上下文参数
 */
interface Props {
  roleDraft?: {workId?:string;title:string;profile:string;evidence:string;outline:string};
  /**
   * 音色或角色展示名
   */
  name: string;

  /**
   * 关联作品名称
   */
  work: string;
  /**
   * 从作品角色进入时，主进程按两个标识校验归属。
   */
  workId?: string;
  characterId?: string;

  /**
   * 当前声线性别
   */
  gender: CharacterGender|null;

  /**
   * 当前声线年龄段
   */
  ageGroup: CharacterAgeGroup|null;

  /**
   * 当前试镜台词原文
   */
  preview: string;
}

const props = defineProps<Props>();
const draft = defineModel<string>({ required: true });

const request = ref('');
const settings = useSettingsStore();
const isRevising = defineModel<boolean>('busy', { default: false });
const status = ref('');
const versions = ref([{ request: '', text: draft.value }]);
const index = ref(0);
const revision = computed(() => versions.value[index.value]!);
const length = computed<number>(() => [...draft.value.trim()].length);
const tooLong = computed<boolean>(() => length.value > maxChars);
const editor = useTemplateRef<HTMLTextAreaElement>('editor');
const input = useTemplateRef<InstanceType<typeof AiPromptBar>>('input');

let pending: AbortController | null = null;
let pendingDetail = '';
let original = '';
const hasSuggestion = defineModel<boolean>('hasSuggestion', { default: false });

const select = (target: number): void => {
  revision.value.text = draft.value;
  index.value = target;
  draft.value = revision.value.text;
  void nextTick(() => editor.value?.scrollTo(0, 0));
};

const restore = () => {
  draft.value = original;
  if (!request.value.trim()) request.value = pendingDetail;
};

const handleRevise = async (detail: string, options: AiPromptSendOptions) => {
  if (pending || !detail.trim()) return;
  if (!options.providerId || settings.isMutating) {
    status.value = settings.isMutating ? '正在保存模型设置，请稍后重试。' : '请先在下方配置聊天模型。';
    return;
  }
  const controller = new AbortController();
  pending = controller;
  pendingDetail = detail.trim();
  original = draft.value;
  revision.value.text = original;
  if (!hasSuggestion.value) draft.value = '';
  isRevising.value = true;
  status.value = '等待模型响应…';
  request.value = '';
  let streamed = '';
  try {
    const text = await runVoicePrompt(
      {
        kind: 'voice_prompt',
        operationId: crypto.randomUUID(),
        ...options,
        name: props.name,
        age: (props.ageGroup ? formatVoiceAgeGroup(props.ageGroup) : '未指定'),
        gender: (props.gender ? formatVoiceGender(props.gender) : '未指定'),
        preview: props.preview,
        draft: original,
        request: pendingDetail,
        ...(props.roleDraft ? {roleDraft:{...props.roleDraft}} : props.workId && props.characterId ? { character: { workId: props.workId, id: props.characterId } } : {}),
      },
      controller.signal,
      (event) => {
        if(pending!==controller) return;
        if (event.status === 'thinking') status.value = '模型正在思考…';
        if (event.delta) {
          status.value = '正在生成…';
          streamed += event.delta;
          draft.value = streamed;
        }
      }
    );
    if (pending !== controller) return;
    const next = { request: pendingDetail, text };
    if (hasSuggestion.value) versions.value.push(next);
    else versions.value[0] = next;
    hasSuggestion.value = true;
    index.value = versions.value.length - 1;
    draft.value = text;
    status.value = '';
    void nextTick(() => editor.value?.scrollTo(0, 0));
  } catch (error) {
    if (pending !== controller) return;
    restore();
    status.value = error instanceof Error ? error.message : '整理失败，请重试。';
  } finally {
    if (pending === controller) {
      pending = null;
      isRevising.value = false;
      input.value?.focus({ preventScroll: true });
    }
  }
};

const retry = () => {
  const current = settings.activeModel;
  void handleRevise(request.value, {
    providerId: current?.id ?? '',
    model: current?.model ?? '',
    effort: current?.effort ?? null,
  });
};

const handleStopRevise = () => {
  if (!pending) return;
  pending.abort();
  pending = null;
  restore();
  isRevising.value = false;
  status.value = '已停止整理';
  input.value?.focus({ preventScroll: true });
};

onMounted(() => {
  input.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
  pending?.abort();
  pending = null;
});
</script>

<style lang="scss" src="./voice-prompt-assistant.scss" scoped></style>
