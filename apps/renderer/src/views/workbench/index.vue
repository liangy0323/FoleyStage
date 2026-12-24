<template>
  <base-page>
    <div class="home-stage">
      <section class="home-section" aria-labelledby="home-shortcuts">
        <div class="home-section__heading">
          <h2 id="home-shortcuts" class="home-section__title">快捷入口</h2>
        </div>
        <div class="entry-grid">
          <article
            v-for="card in entryCards"
            :key="card.id"
            role="button"
            tabindex="0"
            class="app-card app-card--interactive entry-card"
            @click="handleCardAction(card.id)"
            @keydown.enter.prevent="handleCardAction(card.id)"
            @keydown.space.prevent="handleCardAction(card.id)"
          >
            <img class="entry-card__art" :src="card.art" alt="" draggable="false" />

            <div class="entry-card__content">
              <h3 class="entry-card__title">{{ card.title }}</h3>
              <p class="entry-card__desc">{{ card.desc }}</p>
              <span class="entry-card__cta">
                <span>{{ card.cta }}</span>
                <base-icon icon="ArrowUpRight" :size="14" aria-hidden="true" />
              </span>
            </div>
          </article>
        </div>
      </section>

      <section v-if="shouldShowRecentSection" class="home-section" aria-labelledby="home-recent">
        <h2 id="home-recent" class="home-section__title">最近创作</h2>

        <div v-if="worksSection.status === 'error'" class="app-card section-feedback" role="alert">
          <base-icon icon="CircleAlert" :size="18" class="section-feedback__icon" aria-hidden="true" />
          <div class="section-feedback__copy">
            <strong>暂时无法读取</strong>
            <span>{{ worksSection.errorMessage }}</span>
          </div>
          <base-button size="sm" variant="secondary" @click="handleRetryWorks">
            <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />
            重试
          </base-button>
        </div>

        <div
          v-else-if="worksSection.status === 'loading' && recentWorkCards.length === 0"
          class="app-card section-feedback section-feedback--loading"
          role="status"
        >
          <base-loading :size="18" />
          <span>正在读取最近创作…</span>
        </div>

        <div v-else class="recent-grid">
          <article v-for="item in recentWorkCards" :key="item.id" class="app-card app-card--interactive recent-card">
            <button type="button" class="recent-card__main" @click="handleOpenRecentWork(item)">
              <base-poster class="recent-card__cover" :src="item.coverUrl" :fallback="projectAvatar(item.id)" />
              <div class="recent-card__info">
                <div class="recent-card__title">
                  <strong :title="item.title">{{ item.title }}</strong>
                </div>
                <div class="recent-card__meta">
                  <span :title="item.latestUnit">{{ item.latestUnit }}</span>
                  <span :title="item.updatedAtFull">{{ item.updatedAt }}</span>
                </div>
              </div>
            </button>
            <button
              type="button"
              class="recent-card__continue"
              :aria-label="`${item.quickLabel}《${item.title}》`"
              @click="handleContinueRecentWork(item)"
            >
              {{ item.quickLabel }}
              <base-icon icon="ArrowRight" :size="15" aria-hidden="true" />
            </button>
          </article>
        </div>
      </section>

      <section class="home-section" aria-labelledby="home-overview">
        <h2 id="home-overview" class="home-section__title">工作室概况</h2>
        <div class="studio-overview">
          <div class="app-card studio-overview__stats">
            <div v-if="statsSection.status === 'error'" class="section-feedback section-feedback--stacked" role="alert">
              <div class="section-feedback__copy">
                <strong>暂时无法读取</strong>
                <span>{{ statsSection.errorMessage }}</span>
              </div>
              <base-button size="sm" variant="secondary" @click="handleRetryStats">
                <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />
                重试
              </base-button>
            </div>

            <div
              v-else-if="statsSection.status === 'loading'"
              class="section-feedback section-feedback--loading"
              role="status"
            >
              <base-loading :size="18" />
              <span>正在读取资产统计…</span>
            </div>

            <template v-else>
              <router-link
                v-for="item in statItems"
                :key="item.label"
                class="studio-overview__stat"
                :to="{ name: item.name }"
              >
                <img class="studio-overview__icon" :src="item.art" alt="" draggable="false" />
                <span class="studio-overview__label">{{ item.label }}</span>
                <span v-if="item.name === 'assets'" class="studio-overview__materials u-tabular">
                  <span>
                    BGM <strong>{{ item.bgm }}</strong> 首
                  </span>
                  <span>
                    音效 <strong>{{ item.sfx }}</strong> 条
                  </span>
                </span>
                <span v-else class="studio-overview__count u-tabular">
                  <strong>{{ item.value }}</strong
                  >{{ item.unit }}
                </span>
                <base-icon icon="ArrowUpRight" :size="15" class="studio-overview__arrow" aria-hidden="true" />
              </router-link>
            </template>
          </div>

          <div class="app-card studio-overview__activity">
            <creation-heatmap
              :status="activitySection.status"
              :error-message="activitySection.errorMessage"
              @retry="handleRetryActivity"
            />
          </div>
        </div>
      </section>
    </div>
  </base-page>
</template>

<script setup lang="ts">
import { projectAvatar } from '@/utils';
import CreationHeatmap from './components/creation-heatmap/index.vue';
import { useWorkbench } from './composables/use-workbench';

const {
  entryCards,
  recentWorkCards,
  statItems,
  worksSection,
  statsSection,
  activitySection,
  shouldShowRecentSection,
  handleCardAction,
  handleOpenRecentWork,
  handleContinueRecentWork,
  handleRetryWorks,
  handleRetryStats,
  handleRetryActivity,
} = useWorkbench();
</script>

<style lang="scss" src="./index.scss" scoped></style>
