<template>
  <aside class="app-sidebar" :class="{ 'app-sidebar--collapsed': props.isCollapsed }" aria-label="工作台导航">
    <div class="app-sidebar__head">
      <button
        type="button"
        class="app-sidebar__brand"
        aria-label="回到工作台"
        title="回到工作台"
        @click="router.push({ name: 'home' })"
      >
        <img :src="foleyLogo" alt="" class="app-sidebar__logo" />
        <span v-if="!props.isCollapsed" class="app-sidebar__brand-name">FoleyStage</span>
      </button>
    </div>

    <base-scrollbar class="app-sidebar__scroll" view-class="app-sidebar__nav" tag="nav">
      <div class="app-sidebar__menu" :style="{ '--current': currentIndex }">
        <template v-for="(item, index) in menu" :key="item.kind">
          <h2 v-if="index === 1" class="app-sidebar__group-title app-sidebar__workshop">
            <span v-if="!props.isCollapsed">创作工坊</span>
          </h2>
          <button
            type="button"
            class="app-sidebar__item"
            :aria-current="currentIndex === index ? 'page' : undefined"
            :aria-label="item.label"
            :title="props.isCollapsed ? item.label : undefined"
            @click="router.push({ name: item.kind })"
          >
            <base-icon class="app-sidebar__icon" :icon="item.icon" :size="19" aria-hidden="true" />
            <span v-if="!props.isCollapsed">{{ item.label }}</span>
          </button>
        </template>
      </div>

      <section
        v-if="!props.isCollapsed && props.recentEpisodes.length > 0"
        class="app-sidebar__recent"
        aria-label="最近编辑"
      >
        <h2>
          <button
            type="button"
            class="app-sidebar__group-title app-sidebar__toggle"
            :aria-expanded="isRecentVisible"
            aria-controls="recent-episodes"
            @click="isRecentVisible = !isRecentVisible"
          >
            最近编辑
            <base-icon icon="ChevronDown" :size="14" aria-hidden="true" />
          </button>
        </h2>
        <div v-show="isRecentVisible" id="recent-episodes">
          <button
            v-for="item in props.recentEpisodes"
            :key="`${item.dramaId}-${item.episodeId}`"
            type="button"
            class="app-sidebar__recent-item"
            :title="`${item.dramaTitle} · ${item.episodeTitle}`"
            :aria-current="
              route.params.dramaId === item.dramaId && route.params.episodeId === item.episodeId ? 'page' : undefined
            "
            @click="router.push({ name: 'episode', params: { dramaId: item.dramaId, episodeId: item.episodeId } })"
          >
            <base-poster class="app-sidebar__poster" :src="item.coverUrl" :fallback="projectAvatar(item.dramaId)" />
            <span class="app-sidebar__recent-text">
              <span class="app-sidebar__recent-title">{{ item.dramaTitle }}</span>
              <span class="app-sidebar__recent-meta u-tabular">
                第 {{ item.episodeIndex }} 集 · {{ item.durationText }}
              </span>
            </span>
          </button>
        </div>
      </section>

      <sidebar-flow v-show="!props.isCollapsed" />
    </base-scrollbar>

    <div class="app-sidebar__footer">
      <button type="button" class="app-sidebar__item" title="设置" aria-label="设置" @click="emits('open-settings')">
        <base-icon class="app-sidebar__icon" icon="Settings" :size="19" aria-hidden="true" />
        <span v-if="!props.isCollapsed">设置</span>
      </button>
    </div>
  </aside>
</template>

<script setup lang="ts">
import foleyLogo from '@/assets/images/foleystage.svg';
import type { LucideIconName, RecentEpisodeNav, SidebarNavKey } from '@/types';
import { projectAvatar } from '@/utils';
import SidebarFlow from './sidebar-flow.vue';

/**
 * 父组件传入的展示与交互参数
 */
interface Props {
  /**
   * 侧栏按单集展示的最近编辑列表（与工作台共用数据源）
   */
  recentEpisodes: readonly RecentEpisodeNav[];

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
   * 打开设置中心
   */
  'open-settings': [];
}

const emits = defineEmits<Emits>();

const route = useRoute();
const router = useRouter();
const isRecentVisible = ref(true);

const menu: readonly { kind: SidebarNavKey; label: string; icon: LucideIconName }[] = [
  { kind: 'home', label: '工作台', icon: 'LayoutGrid' },
  { kind: 'dramas', label: '有声剧', icon: 'Headphones' },
  { kind: 'voice-design', label: '音色设计', icon: 'AudioLines' },
  { kind: 'assets', label: '素材', icon: 'Music' },
];

const currentIndex = computed(() => menu.findIndex((item) => item.kind === (route.meta.sidebar ?? route.name)));
</script>

<style lang="scss" src="./index.scss" scoped></style>
