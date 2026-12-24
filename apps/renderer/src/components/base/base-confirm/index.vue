<template>
  <base-dialog
    :model-value="Boolean(activeRequest)"
    :title="activeRequest?.title || '确认操作'"
    :width="420"
    align-center
    :show-header="false"
    :show-close="!isConfirmPending"
    :close-on-click-modal="Boolean(activeRequest?.closeOnClickModal) && !isConfirmPending"
    :close-on-press-escape="!isConfirmPending"
    :body-padding="false"
    @update:model-value="handleVisibleChange"
  >
    <div v-if="activeRequest" class="base-confirm">
      <div class="base-confirm__body">
        <span class="base-confirm__badge" :class="`base-confirm__badge--${activeRequest.type}`" aria-hidden="true">
          <base-icon :icon="badgeIcon" :size="18" />
        </span>

        <div class="base-confirm__copy">
          <h3 class="base-confirm__title">{{ activeRequest.title }}</h3>
          <p class="base-confirm__message">{{ activeRequest.message }}</p>
          <p v-if="confirmError" class="base-confirm__error" role="alert">{{ confirmError }}</p>
        </div>
      </div>

      <footer class="base-confirm__footer">
        <base-button variant="secondary" :disabled="isConfirmPending" @click="handleCancel">
          {{ activeRequest.cancelText }}
        </base-button>
        <base-button :variant="confirmButtonVariant" :loading="isConfirmPending" @click="handleConfirm">
          {{ activeRequest.confirmText }}
        </base-button>
      </footer>
    </div>
  </base-dialog>
</template>

<script setup lang="ts">
import { useConfirmHost } from '@/composables';
import type { LucideIconName } from '@/types';

const { activeRequest, isConfirmPending, confirmError, handleCancel, handleConfirm } = useConfirmHost();

const badgeIcon = computed<LucideIconName>(() => {
  if (activeRequest.value?.type === 'danger') {
    return 'Trash2';
  }
  if (activeRequest.value?.type === 'info') {
    return 'Info';
  }
  return 'CircleAlert';
});

const confirmButtonVariant = computed<'danger' | 'primary'>(() =>
  activeRequest.value?.type === 'danger' ? 'danger' : 'primary'
);

const handleVisibleChange = (nextVisible: boolean): void => {
  if (!nextVisible) {
    handleCancel();
  }
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
