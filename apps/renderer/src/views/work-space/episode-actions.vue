<template>
  <div class="episode-actions" @click.stop>
    <base-button variant="icon" size="sm" :aria-label="`第 ${props.episode.index} 集更多操作`" :popovertarget="menuId">
      <base-icon icon="Ellipsis" :size="18" aria-hidden="true" />
    </base-button>
    <div :id="menuId" ref="menu" class="episode-actions__menu" popover="auto">
      <button v-if="props.state === 'planned'" type="button" @click="handleAction('open')">
        <base-icon icon="FileText" :size="14" aria-hidden="true" />制作剧本
      </button>
      <button
        v-else-if="props.state === 'draft' || props.state === 'changed'"
        type="button"
        @click="handleAction('record')"
      >
        <base-icon icon="AudioLines" :size="14" aria-hidden="true" />{{
          props.state === 'changed' ? '更新配音' : '立即配音'
        }}
      </button>
      <button v-else-if="props.state === 'review'" type="button" @click="handleAction('open')">
        <base-icon icon="ListChecks" :size="14" aria-hidden="true" />校对台词
      </button>
      <button v-else-if="props.state === 'ready'" type="button" @click="handleAction('export')">
        <base-icon icon="Download" :size="14" aria-hidden="true" />导出成片
      </button>
      <button v-else-if="props.state === 'failed'" type="button" @click="handleAction('open')">
        <base-icon icon="CircleAlert" :size="14" aria-hidden="true" />检查本集
      </button>
      <button v-else type="button" @click="handleAction('open')">
        <base-icon icon="ListChecks" :size="14" aria-hidden="true" />查看进度
      </button>
      <button v-if="canRemove" type="button" class="episode-actions__delete" @click="handleAction('remove')">
        <base-icon icon="Trash2" :size="14" aria-hidden="true" />删除剧集
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { WorkEpisodeSummary as DramaEpisode, EpisodeStageStatus } from '@foleystage/shared';

/**
 * 菜单与剧集行共用同一个状态来源。
 */
interface Props {
  /**
   * 本行所属剧集。
   */
  episode: DramaEpisode;
  /**
   * 包含后台任务在内的当前制作状态。
   */
  state: EpisodeStageStatus;
  /** 有未处理的收费请求时禁止删除。 */
  locked?: boolean;
}
const props = defineProps<Props>();

/**
 * 由作品空间统一打开制作页或执行确认，不在菜单中发起制作。
 */
interface Emits {
  open: [];
  record: [];
  export: [];
  remove: [];
}
const emits = defineEmits<Emits>();
const menuId = useId();
const menu = useTemplateRef<HTMLElement>('menu');
const canRemove = computed(
  () =>
    !props.locked &&
    !props.episode.pendingReceipt &&
    ['planned', 'draft', 'review', 'changed', 'ready', 'failed'].includes(props.state)
);

const handleAction = (action: keyof Emits): void => {
  menu.value?.hidePopover();
  if (action === 'open') emits('open');
  else if (action === 'record') emits('record');
  else if (action === 'export') emits('export');
  else if (canRemove.value) emits('remove');
};
</script>

<style lang="scss" src="./episode-actions.scss" scoped></style>
