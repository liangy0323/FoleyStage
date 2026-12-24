<template>
  <header class="app-titlebar">
    <div class="app-titlebar__navigation" role="group" aria-label="应用导航">
      <slot name="navigation">
        <base-button
          variant="icon"
          size="sm"
          :title="props.isCollapsed ? '展开侧栏' : '收起侧栏'"
          :aria-label="props.isCollapsed ? '展开侧栏' : '收起侧栏'"
          :aria-expanded="!props.isCollapsed"
          aria-controls="app-sidebar"
          @click="emits('toggle-collapse')"
        >
          <base-icon :icon="props.isCollapsed ? 'PanelLeftOpen' : 'PanelLeftClose'" :size="17" :stroke-width="1.75" />
        </base-button>
        <base-button
          variant="icon"
          size="sm"
          title="后退"
          aria-label="后退"
          :disabled="!canBack"
          @click="router.back()"
        >
          <base-icon icon="ChevronLeft" :size="18" />
        </base-button>
        <base-button
          variant="icon"
          size="sm"
          title="前进"
          aria-label="前进"
          :disabled="!canForward"
          @click="router.forward()"
        >
          <base-icon icon="ChevronRight" :size="18" />
        </base-button>
      </slot>
    </div>

    <div class="app-titlebar__drag" aria-hidden="true" @dblclick="handleWindowAction($event, 'maximize')" />

    <div class="app-titlebar__controls" role="group" aria-label="窗口控制">
      <button
        type="button"
        class="app-titlebar__btn"
        :class="{ 'app-titlebar__btn--pinned': isAlwaysOnTop }"
        tabindex="-1"
        :title="isAlwaysOnTop ? '取消置顶' : '固定窗口（置顶）'"
        :aria-label="isAlwaysOnTop ? '取消置顶' : '固定窗口（置顶）'"
        :aria-pressed="isAlwaysOnTop"
        @mousedown.prevent
        @click="handleWindowAction($event, 'toggleAlwaysOnTop')"
      >
        <base-icon :icon="isAlwaysOnTop ? 'PinOff' : 'Pin'" :size="15" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="app-titlebar__btn"
        tabindex="-1"
        title="最小化"
        aria-label="最小化"
        @mousedown.prevent
        @click="handleWindowAction($event, 'minimize')"
      >
        <base-icon icon="Minus" :size="15" :stroke-width="1.75" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="app-titlebar__btn"
        tabindex="-1"
        :title="isWindowMaximized ? '还原' : '最大化'"
        :aria-label="isWindowMaximized ? '还原' : '最大化'"
        @mousedown.prevent
        @click="handleWindowAction($event, 'maximize')"
      >
        <base-icon :icon="isWindowMaximized ? 'Copy' : 'Square'" :size="13" :stroke-width="1.8" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="app-titlebar__btn app-titlebar__btn--close"
        tabindex="-1"
        title="关闭"
        aria-label="关闭"
        @mousedown.prevent
        @click="handleWindowAction($event, 'close')"
      >
        <base-icon icon="X" :size="15" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>
  </header>
</template>

<script setup lang="ts">
import type { WindowState } from '@foleystage/shared';

import { toast } from '@/composables';
import { canNavigateBack, canNavigateForward } from '@/router';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 侧栏是否已收起
   */
  isCollapsed: boolean;
}

const props = defineProps<Props>();

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 切换侧栏折叠状态
   */
  'toggle-collapse': [];
}

const emits = defineEmits<Emits>();

const router = useRouter();
const canBack = canNavigateBack;
const canForward = canNavigateForward;

const isAlwaysOnTop = ref(false);
const isWindowMaximized = ref(false);

let unsubscribeWindowState: (() => void) | null = null;
let isMounted = true;

const applyWindowState = (state: WindowState): void => {
  if (!isMounted) return;
  isWindowMaximized.value = state.isMaximized;
  isAlwaysOnTop.value = state.isAlwaysOnTop;
};

const handleWindowAction = async (
  event: MouseEvent,
  operation: 'toggleAlwaysOnTop' | 'minimize' | 'maximize' | 'close'
): Promise<void> => {
  if (event.currentTarget instanceof HTMLElement) {
    event.currentTarget.blur();
  }

  const windowApi = typeof window !== 'undefined' ? window.electronAPI?.window : undefined;
  if (!windowApi) {
    if (operation === 'toggleAlwaysOnTop') {
      isAlwaysOnTop.value = !isAlwaysOnTop.value;
      return;
    }
    if (operation === 'maximize') {
      isWindowMaximized.value = !isWindowMaximized.value;
      return;
    }
    toast.info(operation === 'minimize' ? '浏览器预览模式：桌面端将最小化窗口' : '浏览器预览模式：桌面端将关闭窗口');
    return;
  }

  try {
    await windowApi[operation]();
  } catch {
    toast.error('窗口操作失败，请重试');
  }
};

onMounted(async () => {
  const windowApi = typeof window !== 'undefined' ? window.electronAPI?.window : undefined;
  if (!windowApi) return;

  unsubscribeWindowState = windowApi.onStateChanged(applyWindowState);
  try {
    const initialState = await windowApi.getState();
    applyWindowState(initialState);
  } catch {
    // 读取初始窗口状态失败时保留默认按钮图标，不阻塞界面渲染
  }
});

onBeforeUnmount(() => {
  isMounted = false;
  unsubscribeWindowState?.();
  unsubscribeWindowState = null;
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
