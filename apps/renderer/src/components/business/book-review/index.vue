<template>
  <role-review
    v-if="showRoles"
    :engine="props.engine"
    :work-id="props.workId"
    :title="props.title"
    :mode="props.mode"
    :excerpts="sampledExcerpts"
    :outline-md="castContext"
    :existing="props.existing"
    :scope="sampledExcerpts.length <= 1 ? '选中的首集原稿' : `所选前 ${sampledExcerpts.length} 集原稿`"
    :action="`确认创建 ${selectedCount} 集`"
    :submitting="props.submitting"
    @back="showRoles = false"
    @confirm="(cast, opening) => emits('confirm', cast, opening)"
  />

  <base-page v-show="!showRoles">
    <template #header>
      <base-page-header
        title="确认分集"
        :meta="props.title"
        :back-label="props.resume ? '返回作品' : '返回上一步'"
        @back="emits('back')"
      />
    </template>

    <main class="book-review">
      <header class="book-review__intro">
        <div>
          <h2>{{ props.fileName || props.title }}</h2>
          <p class="u-tabular">
            识别到 <b>{{ parts.length }}</b> 集 · 共 {{ props.body.length.toLocaleString() }} 字
          </p>
        </div>
        <span>默认一章一集，取消勾选可跳过非正文内容</span>
      </header>

      <section class="app-card book-review__panel">
        <div class="book-review__directory">
          <div class="book-review__toolbar">
            <label>
              <input
                type="checkbox"
                :checked="selectedCount === parts.length && parts.length > 0"
                :indeterminate="selectedCount > 0 && selectedCount < parts.length"
                :disabled="props.submitting"
                @change="handleToggleAll"
              />
              全选
            </label>
            <small class="u-tabular">已选 {{ selectedCount }} / {{ parts.length }} 集</small>
          </div>

          <base-scrollbar class="book-review__scroll" @reach-bottom="handleLoadMore">
            <div
              v-for="(item, i) in parts.slice(0, limit)"
              :key="`${item.startOffset}-${item.endOffset}`"
              class="book-review__row"
              :class="{ 'is-current': i === currentIndex, 'is-muted': item.excluded }"
            >
              <input
                type="checkbox"
                :aria-label="`选择第 ${i + 1} 项 ${item.title}`"
                :checked="!item.excluded"
                :disabled="Boolean(item.episodeId) || props.submitting"
                @change="handleToggleItem(i)"
              />
              <button type="button" :aria-pressed="i === currentIndex" @click="currentIndex = i">
                <small class="u-tabular">{{ String(i + 1).padStart(2, '0') }}</small>
                <span>{{ item.title || '未命名' }}</span>
                <small class="u-tabular">
                  {{ item.episodeId ? '已建集' : `${(item.endOffset - item.startOffset).toLocaleString()} 字` }}
                </small>
              </button>
            </div>
            <p v-if="limit < parts.length" class="book-review__more u-tabular">
              已加载 {{ Math.min(limit, parts.length) }} / {{ parts.length }} 项（向下滚动加载更多，全选覆盖全部项）
            </p>
          </base-scrollbar>
        </div>

        <div v-if="currentPart" class="book-review__preview">
          <label>
            本集标题
            <base-input
              :model-value="currentPart.title"
              maxlength="120"
              :readonly="Boolean(currentPart.episodeId) || props.submitting"
              aria-label="本集标题"
              placeholder="请输入本集标题"
              @update:model-value="handleRenameCurrent($event)"
            />
          </label>
          <div class="book-review__actions">
            <strong>{{ showOriginal || !cleaned.removed ? '原稿预览' : '清洗预览' }}</strong>
            <base-button v-if="cleaned.removed" size="xs" variant="ghost" @click="showOriginal = !showOriginal">
              {{ showOriginal ? '查看清洗稿' : '查看原稿' }} · 已过滤 {{ cleaned.removed }} 行
            </base-button>
            <base-button
              variant="ghost"
              size="xs"
              :disabled="Boolean(currentPart.episodeId) || props.submitting"
              @click="handleSplitCurrent"
            >
              <base-icon icon="Scissors" :size="13" aria-hidden="true" />从光标处拆分
            </base-button>
            <base-button
              variant="ghost"
              size="xs"
              :disabled="
                Boolean(currentPart.episodeId) ||
                !nextPart ||
                Boolean(nextPart.episodeId) ||
                Boolean(nextPart.excluded) !== Boolean(currentPart.excluded) ||
                props.submitting
              "
              @click="handleMergeCurrent"
            >
              合并下一集
            </base-button>
          </div>
          <textarea
            ref="sourceRef"
            :key="`${currentPart.startOffset}-${currentPart.endOffset}`"
            readonly
            :value="showOriginal ? sourceText : cleaned.text"
            aria-label="本集原稿"
          />
        </div>
      </section>
    </main>

    <template #footer>
      <footer class="book-review__footer">
        <base-button variant="ghost" :disabled="props.submitting" @click="emits('back')">
          <base-icon icon="ArrowLeft" :size="14" aria-hidden="true" />{{ props.resume ? '返回作品' : '上一步' }}
        </base-button>
        <span class="u-tabular">已选 {{ selectedCount }} 集，下一步可核对角色或跳过</span>
        <base-button v-if="!props.resume" variant="ghost" :disabled="props.submitting" @click="emits('skip')">
          暂时跳过
        </base-button>
        <base-button
          v-if="!props.resume"
          :loading="props.submitting"
          :disabled="selectedCount === 0"
          @click="emits('first')"
        >
          仅制作首个选段
        </base-button>
        <base-button variant="primary" :disabled="selectedCount === 0 || props.submitting" @click="showRoles = true">
          下一步 · 角色与音色
        </base-button>
      </footer>
    </template>
  </base-page>
</template>

<script setup lang="ts">
import { cleanManuscript } from '@foleystage/shared';
import RoleReview from '@/components/business/role-review/index.vue';
import { toast } from '@/composables';
import type { BookPlanPart, DraftCastCharacter, WorkCharacterSummary, WorkDefaultMode } from '@foleystage/shared';
import { collectBookRoleExcerpts, mapTextareaCursorToRawOffset, mergeBookPlanParts, splitBookPlanPart } from '@/utils';

interface Props {
  engine?: import('@foleystage/shared').SpeechEngine;
  workId?: string;
  title: string;
  fileName?: string;
  body: string;
  mode: WorkDefaultMode;
  outlineMd?: string;
  resume?: boolean;
  existing?: WorkCharacterSummary[];
  submitting?: boolean;
}

interface Emits {
  back: [];
  skip: [];
  first: [];
  confirm: [cast: DraftCastCharacter[], opening?: string];
}

const props = withDefaults(defineProps<Props>(), {
  workId: '',
  fileName: '',
  outlineMd: '',
  resume: false,
  existing: () => [],
  submitting: false,
});

const parts = defineModel<BookPlanPart[]>({ required: true });
const emits = defineEmits<Emits>();

const showRoles = ref(false);
const currentIndex = ref(0);
const limit = ref(50);
const sourceRef = useTemplateRef<HTMLTextAreaElement>('sourceRef');

const currentPart = computed<BookPlanPart | undefined>(() => parts.value[currentIndex.value]);
const nextPart = computed<BookPlanPart | undefined>(() => parts.value[currentIndex.value + 1]);
const selectedCount = computed<number>(() => parts.value.filter((p) => !p.excluded).length);
const showOriginal = ref(false);
const sourceText = computed(() =>
  currentPart.value ? props.body.slice(currentPart.value.startOffset, currentPart.value.endOffset) : ''
);
const cleaned = computed(() => cleanManuscript(sourceText.value));
const castContext = computed(() =>
  [
    props.outlineMd,
    parts.value
      .filter((p) => !p.excluded)
      .slice(0, 3)
      .map((p) => p.title)
      .join('、'),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 2500)
);
const sampledExcerpts = computed<string[]>(() => collectBookRoleExcerpts(props.body, parts.value));

const handleLoadMore = (): void => {
  if (limit.value < parts.value.length) {
    limit.value += 50;
  }
};

/**
 * 全选覆盖全目录全部项（例如 192 项仅加载 50 项时，全选仍准确操作全部 192 项，满足 S7.8/B04）。
 */
const handleToggleAll = (): void => {
  const shouldExclude = selectedCount.value === parts.value.length;
  parts.value = parts.value.map((p) => (p.episodeId ? p : { ...p, excluded: shouldExclude }));
};

const handleToggleItem = (index: number): void => {
  const target = parts.value[index];
  if (!target || target.episodeId) return;
  parts.value = parts.value.map((p, idx) => (idx === index ? { ...p, excluded: !p.excluded } : p));
};

const handleRenameCurrent = (nextTitle: string): void => {
  const idx = currentIndex.value;
  if (!parts.value[idx] || parts.value[idx].episodeId) return;
  parts.value = parts.value.map((p, i) => (i === idx ? { ...p, title: nextTitle } : p));
};

const handleSplitCurrent = (): void => {
  const cur = currentPart.value;
  if (!sourceRef.value || !cur || cur.episodeId) return;
  const text = props.body.slice(cur.startOffset, cur.endOffset);
  const rawOffset = mapTextareaCursorToRawOffset(text, sourceRef.value.selectionStart);
  const next = splitBookPlanPart(props.body, parts.value, currentIndex.value, cur.startOffset + rawOffset);
  if (!next) {
    toast.info('先在原稿正文中点击想要拆分的位置');
    sourceRef.value.focus();
    return;
  }
  parts.value = next;
  limit.value = Math.max(limit.value, currentIndex.value + 2);
};

const handleMergeCurrent = (): void => {
  const next = mergeBookPlanParts(parts.value, currentIndex.value);
  if (!next) return;
  parts.value = next;
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
