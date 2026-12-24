<template>
  <base-page>
    <template #header>
      <base-page-header title="有声剧" :meta="worksSection.status === 'error' ? '' : `本地共 ${works.length} 部`">
        <template #actions>
          <base-button v-if="works.length > 0" variant="primary" size="sm" @click="handleCreateDrama">
            <base-icon icon="Plus" :size="15" aria-hidden="true" />新建有声剧
          </base-button>
        </template>
      </base-page-header>
    </template>

    <div v-if="worksSection.status === 'loading' && works.length === 0" class="drama-hub__state" role="status">
      <base-loading :size="20" />
      <span>正在读取本地有声剧…</span>
    </div>

    <base-empty
      v-else-if="worksSection.status === 'error' && works.length === 0"
      class="drama-hub__empty"
      title="暂时无法读取本地有声剧"
      :description="worksSection.errorMessage || '本地数据库读取失败，请重试。'"
    >
      <base-button variant="secondary" @click="handleRetry">
        <base-icon icon="RefreshCw" :size="15" aria-hidden="true" />重试
      </base-button>
    </base-empty>

    <base-empty
      v-else-if="isEmpty"
      class="drama-hub__empty"
      title="还没有本地有声剧"
      description="导入小说或剧本，开始制作第一集。"
    >
      <base-button variant="primary" @click="handleCreateDrama">
        <base-icon icon="Plus" :size="15" aria-hidden="true" />新建有声剧
      </base-button>
    </base-empty>

    <section v-else class="drama-hub" aria-label="本地有声剧">
      <div class="drama-hub__tools">
        <base-input
          v-model="keyword"
          type="search"
          clearable
          aria-label="搜索有声剧"
          placeholder="搜索剧名、剧集或简介"
        >
          <template #prefix><base-icon icon="Search" :size="15" aria-hidden="true" /></template>
        </base-input>
      </div>

      <base-empty v-if="rows.length === 0" class="drama-hub__empty" size="sm" title="没有找到匹配的有声剧">
        <base-button variant="secondary" size="sm" @click="handleResetFilters">查看全部有声剧</base-button>
      </base-empty>

      <ul v-else class="drama-hub__list">
        <li
          v-for="{ drama, episode, updatedAtLabel, updatedAtFull, episodeMetaText, detailRoute, actionRoute } in rows"
          :key="drama.id"
          class="drama-row"
        >
          <base-poster class="drama-row__cover" :src="drama.coverUrl" :fallback="projectAvatar(drama.id)" />
          <div class="drama-row__body">
            <router-link class="drama-row__title" :to="detailRoute" :title="drama.title">
              {{ drama.title }}
            </router-link>
            <div class="drama-row__meta u-tabular">
              <span class="drama-row__episode" :title="episodeMetaText">{{ episodeMetaText }}</span>
              <span v-if="episode && episode.durationText && episode.durationText !== '00:00'">
                {{ episode.durationText }}
              </span>
              <span>{{ drama.characterCount ?? 1 }} 个角色</span>
              <span :title="updatedAtFull">{{ updatedAtLabel }}</span>
            </div>
          </div>
          <router-link class="drama-row__action" :to="actionRoute">
            {{ episode ? '继续制作' : '进入作品' }}
            <base-icon icon="ArrowRight" :size="14" aria-hidden="true" />
          </router-link>
          <drama-actions :drama="drama" />
        </li>
      </ul>
    </section>
  </base-page>
</template>

<script setup lang="ts">
import DramaActions from '@/components/business/drama-actions/index.vue';
import { projectAvatar } from '@/utils';

import { useDramaHub } from './composables/use-drama-hub';

const { works, worksSection, keyword, rows, isEmpty, handleResetFilters, handleRetry, handleCreateDrama } =
  useDramaHub();
</script>

<style lang="scss" src="./index.scss" scoped></style>
