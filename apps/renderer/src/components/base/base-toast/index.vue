<template>
  <teleport to="body">
    <transition-group tag="div" name="base-toast-motion" class="base-toast" aria-label="操作通知">
      <div v-for="item in items" :key="item.id" class="base-toast__item" :data-tone="item.tone">
        <base-icon :icon="icons[item.tone]" class="base-toast__icon" :size="15" aria-hidden="true" />
        <span class="base-toast__message" :role="item.tone === 'error' ? 'alert' : 'status'">{{ item.message }}</span>
        <base-button variant="icon" size="xs" aria-label="关闭提示" @click="handleDismissToast(item.id)">
          <base-icon icon="X" :size="13" aria-hidden="true" />
        </base-button>
      </div>
    </transition-group>
  </teleport>
</template>

<script setup lang="ts">
import { useToast } from '@/composables';
import type { LucideIconName, ToastTone } from '@/types';

const { items, dismissToast: handleDismissToast } = useToast();

const icons: Record<ToastTone, LucideIconName> = {
  success: 'Check',
  info: 'Info',
  warning: 'CircleAlert',
  error: 'CircleAlert',
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
