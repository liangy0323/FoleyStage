<template>
  <base-page>
    <template #header>
      <base-page-header
        :title="pageHeaderTitle"
        :meta="pageHeaderMeta"
        :back-label="backTarget?.label"
        @back="handleBack"
      />
    </template>

    <div class="placeholder-view">
      <section class="app-card placeholder-view__card" aria-label="模块开发中占位">
        <base-empty size="md" :title="emptyCopy.title" :description="emptyCopy.description">
          <dl v-if="intentItems.length > 0" class="placeholder-view__meta">
            <div v-for="item in intentItems" :key="item.label" class="placeholder-view__meta-row">
              <dt>{{ item.label }}</dt>
              <dd>{{ item.value }}</dd>
            </div>
          </dl>

          <div class="placeholder-view__actions">
            <base-button variant="primary" size="sm" @click="router.push({ name: 'home' })">
              <base-icon icon="ArrowLeft" :size="15" aria-hidden="true" />
              返回工作台
            </base-button>
            <base-button v-if="backTarget" variant="secondary" size="sm" @click="handleBack">
              {{ backTarget.label }}
            </base-button>
          </div>
        </base-empty>
      </section>
    </div>
  </base-page>
</template>

<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router';

import { useWorkbenchStore } from '@/stores';

const route = useRoute();
const router = useRouter();
const workbenchStore = useWorkbenchStore();

const routeName = computed(() => String(route.name ?? ''));
const dramaId = computed(() => (typeof route.params.dramaId === 'string' ? route.params.dramaId : ''));
const episodeId = computed(() => (typeof route.params.episodeId === 'string' ? route.params.episodeId : ''));
const scopeParam = computed(() => (typeof route.query.scope === 'string' ? route.query.scope : ''));
const actionParam = computed(() => (typeof route.query.action === 'string' ? route.query.action : ''));

const targetDrama = computed(() => (dramaId.value ? workbenchStore.findDramaById(dramaId.value) : undefined));
const targetEpisode = computed(() =>
  dramaId.value && episodeId.value ? workbenchStore.findEpisodeById(dramaId.value, episodeId.value) : undefined
);

const pageHeaderTitle = computed<string>(() => {
  if (routeName.value === 'drama-create') {
    return scopeParam.value === 'book'
      ? '新建有声剧 · 整本导入'
      : scopeParam.value === 'single'
        ? '新建有声剧 · 单集制作'
        : '新建有声剧';
  }
  if (routeName.value === 'drama-detail') {
    return targetDrama.value ? targetDrama.value.title : '作品空间';
  }
  if (routeName.value === 'episode') {
    return targetEpisode.value ? targetEpisode.value.title : '单集导演台';
  }
  return typeof route.meta.title === 'string' ? route.meta.title : '功能开发中';
});

const pageHeaderMeta = computed<string>(() => {
  if (routeName.value === 'episode' && targetDrama.value) {
    return targetDrama.value.title;
  }
  return '模块开发中';
});

const backTarget = computed<{ label: string; to: RouteLocationRaw } | null>(() => {
  if (routeName.value === 'drama-create') {
    return { label: '返回有声剧列表', to: { name: 'dramas' } };
  }
  if (routeName.value === 'drama-detail') {
    return { label: '返回有声剧列表', to: { name: 'dramas' } };
  }
  if (routeName.value === 'episode' && dramaId.value) {
    return { label: '返回作品空间', to: { name: 'drama-detail', params: { dramaId: dramaId.value } } };
  }
  return null;
});

const emptyCopy = computed<{ title: string; description: string }>(() => {
  if (routeName.value === 'drama-create') {
    const scopeLabel =
      scopeParam.value === 'book'
        ? '整本导入（默认制作范围：确认分集）'
        : scopeParam.value === 'single'
          ? '单集制作（默认制作范围：作为一集）'
          : '新建有声剧';
    return {
      title: `${scopeLabel}模块开发中`,
      description: '当前阶段尚未创建任何作品、最近记录或创作足迹，可直接返回工作台。',
    };
  }
  if (routeName.value === 'voice-design') {
    return actionParam.value === 'design'
      ? {
          title: '音色设计 · 打开新建音色（开发中）',
          description: '已携带“打开新建音色”入口意图，尚未生成或保存任何音色，后续模块接入后将直达新建弹窗。',
        }
      : {
          title: '音色设计模块开发中',
          description: '将默认展示「我的音色」列表，后续阶段接入音色库、文字设计与干声克隆能力。',
        };
  }
  if (routeName.value === 'dramas') {
    return {
      title: '有声剧列表开发中',
      description: '后续阶段将在此展示本地有声剧列表、搜索、继续制作与作品管理。',
    };
  }
  if (routeName.value === 'drama-detail') {
    return {
      title: '作品空间开发中',
      description: '已定位到目标作品入口，后续阶段接入剧集列表、故事档案与角色管理。',
    };
  }
  if (routeName.value === 'episode') {
    return {
      title: '单集导演台开发中',
      description: '已定位到目标单集入口，后续阶段接入画本编辑、AI 导演对话、配音与混音链路。',
    };
  }
  return {
    title: '素材库开发中',
    description: '后续阶段将在此管理本地音效与背景音乐素材。',
  };
});

const intentItems = computed<{ label: string; value: string }[]>(() => {
  const rows: { label: string; value: string }[] = [];
  if (routeName.value === 'drama-create') {
    rows.push({
      label: '制作范围意图',
      value:
        scopeParam.value === 'book'
          ? '确认分集（scope=book）'
          : scopeParam.value === 'single'
            ? '作为一集（scope=single）'
            : '未指定',
    });
  }
  if (routeName.value === 'voice-design') {
    rows.push({
      label: '进入意图',
      value: actionParam.value === 'design' ? '打开新建音色（action=design）' : '浏览我的音色（默认，不弹窗）',
    });
  }
  if (dramaId.value) {
    rows.push({
      label: '目标作品',
      value: targetDrama.value ? `${targetDrama.value.title}（${dramaId.value}）` : dramaId.value,
    });
  }
  if (episodeId.value) {
    rows.push({
      label: '目标单集',
      value: targetEpisode.value ? `${targetEpisode.value.title}（${episodeId.value}）` : episodeId.value,
    });
  }
  return rows;
});

const handleBack = (): void => {
  if (backTarget.value) {
    void router.push(backTarget.value.to);
    return;
  }
  void router.push({ name: 'home' });
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
