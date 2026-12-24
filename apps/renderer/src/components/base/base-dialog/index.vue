<template>
  <teleport to="body">
    <transition
      name="base-dialog-fade"
      @after-enter="handleAfterEnter"
      @before-leave="handleBeforeLeave"
      @after-leave="handleAfterLeave"
    >
      <div
        v-if="isVisible"
        class="base-dialog__overlay"
        :class="{ 'base-dialog__overlay--center': props.alignCenter }"
        :style="{ zIndex: `calc(var(--z-dialog) + ${overlayZIndex})` }"
        @click="sameTargetEvents.onClick"
        @mousedown="sameTargetEvents.onMousedown"
        @mouseup="sameTargetEvents.onMouseup"
      >
        <div
          ref="dialogRef"
          v-bind="$attrs"
          class="base-dialog"
          role="dialog"
          aria-modal="true"
          tabindex="-1"
          :aria-labelledby="hasHeader ? titleId : undefined"
          :aria-label="!hasHeader && props.title ? props.title : undefined"
          :style="dialogStyle"
          @click.stop
        >
          <header v-if="hasHeader" class="base-dialog__header">
            <slot name="header" :title-id="titleId" :close="handleRequestClose">
              <h3 :id="titleId" class="base-dialog__title">{{ props.title }}</h3>
            </slot>
            <base-button
              v-if="props.showClose"
              variant="icon"
              size="sm"
              class="base-dialog__close"
              aria-label="关闭弹窗"
              @click="handleRequestClose"
            >
              <base-icon icon="X" :size="15" aria-hidden="true" />
            </base-button>
          </header>

          <base-button
            v-else-if="props.showClose"
            variant="icon"
            size="sm"
            class="base-dialog__close base-dialog__close--floating"
            aria-label="关闭弹窗"
            @click="handleRequestClose"
          >
            <base-icon icon="X" :size="15" aria-hidden="true" />
          </base-button>

          <div v-if="isRendered" class="base-dialog__body" :class="{ 'base-dialog__body--flush': !props.bodyPadding }">
            <base-scrollbar v-if="props.bodyPadding">
              <div class="base-dialog__content">
                <slot :close="handleRequestClose" />
              </div>
            </base-scrollbar>
            <slot v-else :close="handleRequestClose" />
          </div>

          <footer v-if="$slots.footer" class="base-dialog__footer">
            <slot name="footer" :close="handleRequestClose" />
          </footer>
        </div>
      </div>
    </transition>
  </teleport>
</template>

<script setup lang="ts">
import type { CSSProperties } from 'vue';

import { useEscapeStack, useSameTarget, useScrollLock, useZIndex } from '@/composables';

const isVisible = defineModel<boolean>({ default: false });

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 面向用户的标题
   */
  title?: string;

  /**
   * 容器宽度，数字按像素解析
   */
  width?: string | number;

  /**
   * 容器高度，数字按像素解析
   */
  height?: string | number;

  /**
   * 是否在可用空间中垂直居中
   */
  alignCenter?: boolean;

  /**
   * 是否显示顶部标题栏
   */
  showHeader?: boolean;

  /**
   * 是否显示关闭按钮
   */
  showClose?: boolean;

  /**
   * 是否为内容区保留默认内边距
   */
  bodyPadding?: boolean;

  /**
   * 是否允许点击遮罩关闭
   */
  closeOnClickModal?: boolean;

  /**
   * 是否由退出键关闭当前浮层
   */
  closeOnPressEscape?: boolean;

  /**
   * 关闭动画完成后是否移除内容节点
   */
  destroyOnClose?: boolean;

  /**
   * 打开时是否锁定背景滚动
   */
  lockScroll?: boolean;

  /**
   * 关闭前的拦截回调，确认后才执行关闭
   */
  beforeClose?: (done: (shouldCancel?: boolean) => void) => void;
}

const props = withDefaults(defineProps<Props>(), {
  title: '',
  width: 560,
  height: undefined,
  alignCenter: true,
  showHeader: true,
  showClose: true,
  bodyPadding: true,
  closeOnClickModal: true,
  closeOnPressEscape: true,
  destroyOnClose: false,
  lockScroll: true,
  beforeClose: undefined,
});

/**
 * 对外通知的事件及参数顺序
 */
interface Emits {
  /**
   * 开始打开
   */
  open: [];

  /**
   * 打开动画完成
   */
  opened: [];

  /**
   * 请求关闭
   */
  close: [];

  /**
   * 关闭动画完成
   */
  closed: [];
}

const emits = defineEmits<Emits>();

defineOptions({ inheritAttrs: false });

const slots = useSlots();
const { nextZIndex } = useZIndex();

const dialogRef = useTemplateRef<HTMLDivElement>('dialogRef');
const titleId = `base-dialog-title-${useId()}`;
const overlayZIndex = ref(0);
const isRendered = ref(false);
let previousFocusedElement: HTMLElement | null = null;

const restoreFocus = (): void => {
  const target = previousFocusedElement;
  previousFocusedElement = null;
  if (target && target.isConnected) {
    target.focus({ preventScroll: true });
  }
};

const sameTargetEvents = useSameTarget(() => {
  if (props.closeOnClickModal) {
    handleRequestClose();
  }
});

const hasHeader = computed<boolean>(() => {
  return props.showHeader && Boolean(props.title || slots.header || props.showClose);
});

const dialogStyle = computed<CSSProperties>(() => {
  const style: CSSProperties = {
    width: typeof props.width === 'number' ? `${props.width}px` : props.width,
  };
  if (props.height !== undefined && props.height !== '') {
    style.height = typeof props.height === 'number' ? `${props.height}px` : props.height;
  }
  return style;
});

const doClose = (shouldCancel?: boolean): void => {
  if (shouldCancel) {
    return;
  }
  isVisible.value = false;
};

const handleRequestClose = (): void => {
  if (props.beforeClose) {
    props.beforeClose(doClose);
    return;
  }
  doClose();
};

const handleAfterEnter = (): void => {
  emits('opened');
};

const handleBeforeLeave = (): void => {
  emits('close');
};

const handleAfterLeave = (): void => {
  // 切到设置后快速返回时，上一次退场不能清空重新打开的表单。
  if (isVisible.value) return;
  if (props.destroyOnClose) {
    isRendered.value = false;
  }
  restoreFocus();
  emits('closed');
};

useScrollLock(() => isVisible.value && props.lockScroll);
useEscapeStack(() => isVisible.value && props.closeOnPressEscape, handleRequestClose);

watch(
  isVisible,
  (isNowVisible) => {
    if (isNowVisible) {
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        previousFocusedElement = document.activeElement;
      }
      isRendered.value = true;
      overlayZIndex.value = nextZIndex();
      emits('open');
      void nextTick(() => {
        dialogRef.value?.focus({ preventScroll: true });
      });
    }
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  if (isVisible.value) {
    restoreFocus();
  }
});

defineExpose({
  close: handleRequestClose,
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
