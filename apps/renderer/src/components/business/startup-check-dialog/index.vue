<template>
  <base-dialog v-model="isStartupCheckOpen" title="运行环境与模型检测" :width="620" align-center @close="handleDismiss">
    <div class="startup-check">
      <div
        class="startup-check__banner"
        :class="isAllEnvironmentReady ? 'startup-check__banner--ready' : 'startup-check__banner--pending'"
      >
        <base-icon :icon="isAllEnvironmentReady ? 'CheckCircle2' : 'Sparkles'" :size="18" aria-hidden="true" />
        <div class="startup-check__banner-body">
          <strong class="u-tabular">
            {{
              isAllEnvironmentReady
                ? `全部 ${startupChecks.length} 项运行环境与服务配置已就绪`
                : `已就绪 ${readyCheckCount} / ${startupChecks.length} 项 · 还有 ${missingCheckCount} 项云端服务待配置`
            }}
          </strong>
          <p>
            {{
              isAllEnvironmentReady
                ? '当前会话配置已齐备，本阶段不发起云端请求或产生费用。'
                : '可先跳过本次检测；未配置云端服务时仍可查看本地作品、编辑已有剧本和浏览素材。'
            }}
          </p>
        </div>
      </div>

      <ul class="startup-check__list" aria-label="运行环境检测项目">
        <li
          v-for="item in startupChecks"
          :key="item.id"
          class="startup-check__item"
          :class="{ 'startup-check__item--missing': item.status === 'missing' }"
        >
          <span class="startup-check__icon" :class="`startup-check__icon--${item.status}`" aria-hidden="true">
            <base-icon :icon="getCheckIcon(item.id, item.status)" :size="16" />
          </span>

          <div class="startup-check__main">
            <div class="startup-check__head">
              <strong class="startup-check__title">{{ item.title }}</strong>
              <span class="startup-check__badge" :class="`startup-check__badge--${item.status}`">
                {{ item.statusLabel }}
              </span>
            </div>
            <p class="startup-check__detail">{{ item.detail }}</p>
            <p class="startup-check__hint">{{ item.hint }}</p>
          </div>

          <base-button
            v-if="item.status === 'missing' && item.actionLabel"
            size="xs"
            variant="secondary"
            @click="handleJumpToSettings(item.targetTab)"
          >
            {{ item.actionLabel }}
          </base-button>
        </li>
      </ul>
    </div>

    <template #footer>
      <div class="startup-check__footer">
        <span class="startup-check__foot-note">随时可在「设置 → 关于幕声」重新运行检测</span>

        <div class="startup-check__actions">
          <base-button v-if="!isAllEnvironmentReady" size="sm" variant="secondary" @click="handleDismiss">
            暂缓跳过
          </base-button>
          <base-button
            v-if="!isAllEnvironmentReady"
            size="sm"
            variant="primary"
            @click="handleJumpToSettings('models')"
          >
            前往设置配置
          </base-button>
          <base-button v-else size="sm" variant="primary" @click="handleDismiss">进入工作台</base-button>
        </div>
      </div>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { useSettingsStore } from '@/stores';
import type { LucideIconName, SettingsTabId, StartupCheckId, StartupCheckStatus } from '@/types';

const settingsStore = useSettingsStore();
const { isStartupCheckOpen, startupChecks, readyCheckCount, missingCheckCount, isAllEnvironmentReady } =
  storeToRefs(settingsStore);
const { dismissStartupCheck, jumpToSettingsFromCheck } = settingsStore;

const getCheckIcon = (id: StartupCheckId, status: StartupCheckStatus): LucideIconName => {
  if (status === 'missing') return 'AlertTriangle';
  if (id === 'workspace') return 'FolderOpen';
  if (id === 'audio') return 'Headphones';
  if (id === 'llm') return 'Cpu';
  return 'CheckCircle2';
};

const handleDismiss = (): void => {
  dismissStartupCheck(true);
};

const handleJumpToSettings = (tab: SettingsTabId): void => {
  jumpToSettingsFromCheck(tab);
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
