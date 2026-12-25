<template>
  <button
    ref="trigger"
    type="button"
    class="effort-chip"
    :disabled="props.disabled"
    :class="{ 'is-max': effort === 'max' }"
    :aria-expanded="open"
    aria-haspopup="dialog"
    :aria-label="'思考强度，' + accessibleLabel"
    :title="'思考强度 · ' + accessibleLabel"
    @click="toggleOpen"
  >
    <base-icon icon="Sparkles" :size="14" aria-hidden="true" />
    <span>{{ effort ? label : '默认思考' }}</span>
  </button>

  <teleport to="body">
    <transition name="effort">
      <div
        v-if="open"
        ref="panel"
        class="effort-panel"
        :class="{ 'effort-panel--downward': !isOpenUpward }"
        role="dialog"
        aria-label="思考强度"
        :style="panelStyle"
        @focusout="onFocusOut"
      >
        <div class="effort-panel__heading">
          <span>思考强度</span>
          <strong>{{ label }}</strong>
          <button type="button" class="effort-panel__reset" :disabled="effort === null" @click="applyEffort(null)">
            恢复默认
          </button>
        </div>

        <div v-if="levels.length === 2" class="effort-panel__choices" role="group" aria-label="思考开关">
          <button
            v-for="item in levels"
            :key="item"
            type="button"
            :aria-pressed="effort === item"
            @click="applyEffort(item)"
          >
            {{ THINKING_EFFORT_LABELS[item] }}
          </button>
        </div>

        <template v-else>
          <div class="effort-panel__ends">
            <span>更快</span>
            <span>更深入</span>
          </div>
          <div class="effort-panel__track" :class="{ 'is-max': effort === 'max' }" :style="{ '--ratio': ratio }">
            <i v-for="item in levels" :key="item" />
            <span v-if="effort !== null && effort !== 'off'" class="effort-panel__fill" aria-hidden="true">
              <span v-for="n in 28" :key="n" class="effort-panel__particle" />
            </span>
            <span v-if="effort !== null" class="effort-panel__thumb" aria-hidden="true" />
            <input
              type="range"
              min="0"
              :max="Math.max(levels.length - 1, 1)"
              step="1"
              :value="position"
              aria-label="思考强度"
              :aria-valuetext="accessibleLabel"
              @input="handleRangeChoose"
              @click="handleRangeChoose"
              @keydown.home.prevent="selectBoundary(0)"
              @keydown.end.prevent="selectBoundary(levels.length - 1)"
            />
          </div>
        </template>
      </div>
    </transition>
  </teleport>
</template>

<script setup lang="ts">
import type { CSSProperties } from 'vue';

import { toast, useClickOutside, useEscapeStack, useZIndex } from '@/composables';
import { THINKING_EFFORT_LABELS } from '@/constants';
import { useSettingsStore } from '@/stores';
import type { ChatModelSettings, ThinkingEffort } from '@foleystage/shared';

/**
 * 思考强度选择器入参
 */
interface Props {
  /**
   * 当前激活的聊天模型配置（包含主进程返回的 thinking 能力档位与已存档位）
   */
  model: ChatModelSettings;

  /**
   * 是否禁用交互（如生成中或输入栏禁用）
   */
  disabled?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
});

const settings = useSettingsStore();
const { nextZIndex } = useZIndex();

const open = ref(false);
const isOpenUpward = ref(true);
const panelZIndex = ref(0);
const panelStyle = ref<CSSProperties>({});
const pendingEffort = ref<ThinkingEffort | null | undefined>(undefined);
let effortSeq = 0;

const trigger = useTemplateRef<HTMLButtonElement>('trigger');
const panel = useTemplateRef<HTMLDivElement>('panel');

const levels = computed<readonly ThinkingEffort[]>(() => props.model.capability.levels);

const effort = computed<ThinkingEffort | null>(() =>
  pendingEffort.value !== undefined ? pendingEffort.value : props.model.effort
);

const label = computed<string>(() => (effort.value ? THINKING_EFFORT_LABELS[effort.value] : '模型默认'));

const defaultReferenceLabel = computed<string>(() =>
  props.model.capability.defaultLevel ? THINKING_EFFORT_LABELS[props.model.capability.defaultLevel] : ''
);

const accessibleLabel = computed<string>(() => {
  if (effort.value) {
    return label.value;
  }
  return defaultReferenceLabel.value ? `模型默认（默认参考：${defaultReferenceLabel.value}）` : '模型默认';
});

const position = computed<number>(() => {
  if (effort.value === null) {
    return 0;
  }
  const index = levels.value.indexOf(effort.value);
  return index >= 0 ? index : 0;
});

const ratio = computed<number>(() => {
  const maxStep = levels.value.length - 1;
  return maxStep > 0 ? position.value / maxStep : 0;
});

const updatePanelPosition = (): void => {
  const triggerEl = trigger.value;
  if (!triggerEl || typeof window === 'undefined') {
    return;
  }

  const triggerRect = triggerEl.getBoundingClientRect();
  const barEl = triggerEl.closest<HTMLElement>('.ai-prompt-bar');
  const barRect = barEl?.getBoundingClientRect();
  const useBarAnchor = Boolean(barRect && triggerRect.top - barRect.top <= 96);

  const topAnchor = useBarAnchor && barRect ? barRect.top : triggerRect.top;
  const bottomAnchor = useBarAnchor && barRect ? barRect.bottom : triggerRect.bottom;
  const panelWidth = Math.min(248, Math.max(200, window.innerWidth - 16));
  const estimatedHeight = levels.value.length === 2 ? 104 : 124;

  const spaceAbove = topAnchor;
  const spaceBelow = window.innerHeight - bottomAnchor;
  const upward = spaceAbove >= estimatedHeight + 16 || spaceAbove >= spaceBelow;
  isOpenUpward.value = upward;

  const idealLeft = barRect && barRect.width <= panelWidth + 24 ? barRect.left : triggerRect.left;
  const clampedLeft = Math.min(Math.max(8, idealLeft), Math.max(8, window.innerWidth - panelWidth - 8));

  panelStyle.value = {
    position: 'fixed',
    left: `${clampedLeft}px`,
    width: `${panelWidth}px`,
    zIndex: `calc(var(--z-overlay-stack) + ${panelZIndex.value})`,
    ...(upward
      ? { bottom: `${Math.max(8, window.innerHeight - topAnchor + 8)}px` }
      : { top: `${Math.min(window.innerHeight - 16, bottomAnchor + 8)}px` }),
  };
};

const closePanel = (restoreFocus = false): void => {
  if (!open.value) {
    return;
  }
  open.value = false;
  if (restoreFocus) {
    trigger.value?.focus({ preventScroll: true });
  }
};

const toggleOpen = (): void => {
  if (props.disabled) {
    return;
  }
  if (open.value) {
    closePanel(false);
    return;
  }
  panelZIndex.value = nextZIndex();
  open.value = true;
  updatePanelPosition();
};

const applyEffort = async (nextEffort: ThinkingEffort | null): Promise<void> => {
  if (props.disabled) {
    return;
  }
  if (nextEffort !== null && !levels.value.includes(nextEffort)) {
    return;
  }
  if (nextEffort === effort.value) {
    return;
  }

  const seq = ++effortSeq;
  pendingEffort.value = nextEffort;

  try {
    await settings.setThinkingEffort(nextEffort, props.model.id);
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '更新思考强度失败，请重试。';
    toast.error(message);
  } finally {
    if (seq === effortSeq) {
      pendingEffort.value = undefined;
    }
  }
};

const handleRangeChoose = (event: Event): void => {
  const index = (event.target as HTMLInputElement).valueAsNumber;
  const chosen = levels.value[index];
  if (chosen) {
    void applyEffort(chosen);
  }
};

const selectBoundary = (index: number): void => {
  const chosen = levels.value[index];
  if (chosen) {
    void applyEffort(chosen);
  }
};

const onFocusOut = (event: FocusEvent): void => {
  const target = event.relatedTarget;
  if (target instanceof Node && target !== trigger.value && !panel.value?.contains(target)) {
    closePanel(false);
  }
};

const handleViewportChange = (): void => {
  if (open.value) {
    updatePanelPosition();
  }
};

useClickOutside(
  () => [trigger.value, panel.value],
  open,
  () => {
    closePanel(false);
  }
);

useEscapeStack(open, () => {
  closePanel(true);
});

watch(open, async (visible) => {
  if (typeof window !== 'undefined') {
    if (visible) {
      window.addEventListener('resize', handleViewportChange);
      window.addEventListener('scroll', handleViewportChange, true);
    } else {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    }
  }

  if (!visible) {
    return;
  }

  await nextTick();
  updatePanelPosition();
  panel.value
    ?.querySelector<HTMLElement>('input, [aria-pressed="true"], [aria-pressed]')
    ?.focus({ preventScroll: true });
});

watch([() => props.disabled, () => props.model.id, () => props.model.model], () => {
  effortSeq += 1;
  pendingEffort.value = undefined;
  if (open.value) {
    closePanel(false);
  }
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', handleViewportChange);
    window.removeEventListener('scroll', handleViewportChange, true);
  }
});
</script>

<style lang="scss" src="./effort-picker.scss" scoped></style>
