<template>
  <span v-if="label || fallback" role="status">{{ label || fallback }} </span>
  <small class="task-time u-tabular"
    >{{ elapsed }}<template v-if="idle >= 15"> · {{ idle }} 秒未更新</template></small
  >
</template>
<script setup lang="ts">
interface Props {
  pulse?: unknown;
  taskId?: string;
  fallback?: string;
}
const props = defineProps<Props>();
const label = ref('');
const start = Date.now();
const last = ref(start);
const now = ref(start);
watch(
  () => props.taskId,
  () => {
    label.value = '';
  }
);
const off = window.electronAPI?.onTaskStatus?.((id, message) => {
  if (props.taskId && id === props.taskId) {
    label.value = message;
    last.value = Date.now();
  }
});
onBeforeUnmount(() => off?.());
watch(
  () => props.pulse,
  () => {
    last.value = Date.now();
  }
);
const timer = globalThis.setInterval(() => {
  now.value = Date.now();
}, 1000);
onBeforeUnmount(() => globalThis.clearInterval(timer));
const idle = computed(() => Math.floor((now.value - last.value) / 1000));
const elapsed = computed(() =>
  [Math.floor((now.value - start) / 60000), Math.floor((now.value - start) / 1000) % 60]
    .map((v) => String(v).padStart(2, '0'))
    .join(':')
);
</script>
<style scoped>
.task-time {
  white-space: nowrap;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  font-weight: 400;
}
</style>
