<template>
  <section class="studio-progress" aria-label="单集制作进度">
    <div class="studio-progress__body">
      <div class="studio-progress__ball" aria-hidden="true">
        <base-crystal-loading :canvas-size="260" />
      </div>
      <h2 aria-live="polite">{{ heading }}</h2>
      <p :title="props.title">{{ props.title }}</p>
      <ol>
        <li
          v-for="(label, i) in PREPARE_STEP_LABELS"
          :key="label"
          :class="{
            'is-active': props.status === 'running' && props.stepIndex === i,
            'is-done': props.stepIndex > i || props.status === 'succeeded',
          }"
          :aria-current="props.status === 'running' && props.stepIndex === i ? 'step' : undefined"
        >
          <base-icon v-if="i < props.stepIndex || props.status === 'succeeded'" icon="Check" :size="16" />
          <base-loading v-else-if="props.status === 'running' && i === props.stepIndex" :size="16" color="currentColor" />
          <span v-else class="studio-progress__pending" />
          {{ label }}
          <small
            v-if="i === 0 && props.totalChunks && props.totalChunks > 1"
            class="u-tabular"
          >
            {{ props.completedChunks }} / {{ props.totalChunks }} 段
          </small>
        </li>
      </ol>

      <div v-if="props.status !== 'running' && props.status !== 'succeeded'" class="studio-progress__notice" role="alert">
        <p>{{ props.message || '本集准备尚未完成，已保留原稿，可随时重试。' }}</p>
        <div class="studio-progress__actions">
          <base-button
            v-if="props.reason === 'CONFIG'"
            variant="primary"
            size="sm"
            @click="emits('open-settings')"
          >
            前往配置模型
          </base-button>
          <base-button
            :variant="props.reason === 'CONFIG' ? 'secondary' : 'primary'"
            size="sm"
            @click="emits('retry')"
          >
            <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />
            {{ props.completedChunks > 0 ? '继续准备' : '重新准备' }}
          </base-button>
          <base-button variant="ghost" size="sm" @click="emits('back')">返回作品空间</base-button>
        </div>
      </div>

      <div v-else-if="props.status === 'running'" class="studio-progress__actions">
        <base-button variant="ghost" size="sm" @click="emits('stop')">停止准备</base-button>
      </div>

      <footer>
        <span class="u-tabular">{{ props.note }}</span>
        <span v-if="props.totalChunks && props.totalChunks > 1" class="u-tabular">
          已验收 {{ props.completedChunks }} / {{ props.totalChunks }} 段
        </span>
      </footer>
    </div>
  </section>
</template>

<script setup lang="ts">
const PREPARE_STEP_LABELS = [
  '规划本集表演剧本',
  '核对旁白与台词归属',
  '检查出场角色的音色',
  '整理情绪、停顿与接话',
  '整理音效与配乐',
] as const;

interface Props {
  title: string;
  note: string;
  stepIndex: number;
  status: 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
  completedChunks: number;
  totalChunks: number | null;
  reason?: string | null;
  message?: string;
}

const props = withDefaults(defineProps<Props>(), {
  reason: null,
  message: '',
});

const emits = defineEmits<{
  stop: [];
  retry: [];
  back: [];
  'open-settings': [];
}>();

const heading = computed<string>(() => {
  if (props.status === 'running') return '正在准备本集剧本';
  if (props.reason === 'CONFIG') return '尚未配置聊天模型';
  if (props.reason === 'INCOMPLETE_COVERAGE') return '本集准备未完整覆盖原稿';
  if (props.status === 'cancelled' || props.reason === 'STOP') return '已停止本集准备';
  return '本集准备已暂停';
});
</script>

<style lang="scss" src="./studio-progress.scss" scoped></style>
