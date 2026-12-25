<template>
  <section class="reading-plan" aria-label="整本原稿分集目录">
    <div class="reading-plan__list" @scroll="handleScroll">
      <strong class="u-tabular">分集目录 · {{ props.manuscript.parts.length }}</strong>
      <button
        v-for="(item, i) in props.manuscript.parts.slice(0, limit)"
        :key="`${item.startOffset}-${item.endOffset}`"
        type="button"
        :aria-pressed="currentIndex === i"
        @click="currentIndex = i"
      >
        <span>{{ item.title }}</span>
        <small class="u-tabular">
          {{ item.episodeId ? '已建集' : `${(item.endOffset - item.startOffset).toLocaleString()} 字` }}
        </small>
      </button>
    </div>

    <div v-if="currentPart" class="reading-plan__text">
      <base-input
        :model-value="titleDraft"
        maxlength="120"
        :readonly="Boolean(currentPart.episodeId) || props.busy"
        aria-label="本集标题"
        @update:model-value="titleDraft = $event"
        @blur="handleCommitTitle"
        @keydown.enter.prevent="handleCommitTitle"
      />
      <base-button v-if="cleaned.removed" size="sm" variant="ghost" @click="showRaw = !showRaw">
        {{ showRaw ? '查看清洗预览' : '查看原稿 · 已过滤 ' + cleaned.removed + ' 行' }}
      </base-button>
      <textarea
        ref="sourceRef"
        readonly
        :value="showRaw ? rawText : cleaned.text"
        aria-label="本集原稿"
      />
      <div v-if="!currentPart.episodeId" class="reading-plan__actions">
        <base-button size="sm" :disabled="props.busy" @click="handleSplit">
          <base-icon icon="Scissors" :size="13" aria-hidden="true" />从光标处分集
        </base-button>
        <base-button size="sm" :disabled="!nextPart || Boolean(nextPart.episodeId) || props.busy" @click="handleMerge">
          合并下一段
        </base-button>
      </div>
      <span v-else class="reading-plan__locked">这部分已留作单集原稿，边界已固定。</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { cleanManuscript } from '@foleystage/shared';
import { toast } from '@/composables';
import type { BookPlanPart, WorkBookManuscript } from '@foleystage/shared';
import { mapTextareaCursorToRawOffset, mergeBookPlanParts, splitBookPlanPart } from '@/utils';

interface Props {
  manuscript: WorkBookManuscript;
  busy?: boolean;
}

interface Emits {
  'update-parts': [parts: BookPlanPart[]];
}

const props = withDefaults(defineProps<Props>(), {
  busy: false,
});

const currentIndex = defineModel<number>('index', { required: true });
const emits = defineEmits<Emits>();

const limit = ref(50);
const sourceRef = useTemplateRef<HTMLTextAreaElement>('sourceRef');
const currentPart = computed<BookPlanPart | undefined>(() => props.manuscript.parts[currentIndex.value]);
const showRaw = ref(false);
const rawText = computed(() => currentPart.value ? props.manuscript.body.slice(currentPart.value.startOffset, currentPart.value.endOffset) : '');
const cleaned = computed(() => cleanManuscript(rawText.value));
const nextPart = computed<BookPlanPart | undefined>(() => props.manuscript.parts[currentIndex.value + 1]);
const titleDraft = ref('');

watch(
  () => [currentIndex.value, currentPart.value?.title],
  () => {
    titleDraft.value = currentPart.value?.title ?? '';
    if (sourceRef.value) sourceRef.value.scrollTop = 0;
  },
  { immediate: true }
);

const handleScroll = (event: Event): void => {
  const el = event.currentTarget as HTMLElement;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 10 && limit.value < props.manuscript.parts.length) {
    limit.value += 50;
  }
};

const handleCommitTitle = (): void => {
  const cur = currentPart.value;
  const trimmed = titleDraft.value.trim();
  if (!cur || cur.episodeId || !trimmed || trimmed === cur.title) return;
  const next = props.manuscript.parts.map((p, idx) =>
    idx === currentIndex.value ? { ...p, title: trimmed } : p
  );
  emits('update-parts', next);
};

const handleSplit = (): void => {
  const cur = currentPart.value;
  if (!sourceRef.value || !cur || cur.episodeId) return;
  const text = props.manuscript.body.slice(cur.startOffset, cur.endOffset);
  const rawOffset = mapTextareaCursorToRawOffset(text, sourceRef.value.selectionStart);
  const next = splitBookPlanPart(props.manuscript.body, props.manuscript.parts, currentIndex.value, cur.startOffset + rawOffset);
  if (!next) {
    toast.info('请先在原稿中点一下要分开的地方');
    return;
  }
  emits('update-parts', next);
};

const handleMerge = (): void => {
  const next = mergeBookPlanParts(props.manuscript.parts, currentIndex.value);
  if (!next) return;
  emits('update-parts', next);
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
