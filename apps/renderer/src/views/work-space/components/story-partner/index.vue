<template>
  <section class="story-partner" aria-label="故事档案">
    <article class="app-card story-partner__panel">
      <header>
        <base-icon icon="BookOpenText" :size="17" aria-hidden="true" />
        <strong>故事与大纲</strong>
        <small>当前版本</small>
      </header>
      <base-scrollbar class="story-partner__scroll">
        <div class="story-partner__content">
          <pre v-if="props.work.outlineMd" class="story-partner__text">{{ props.work.outlineMd }}</pre>
          <p v-else>暂时没有故事资料。添加第一集原稿后，这里会自动显示故事档案。</p>
        </div>
      </base-scrollbar>
    </article>

    <aside class="app-card story-partner__panel">
      <header>
        <base-icon icon="Sparkles" :size="17" aria-hidden="true" />
        <strong>AI 编剧</strong>
      </header>
      <base-scrollbar class="story-partner__scroll">
        <div class="story-partner__messages" aria-live="polite">
          <p>
            {{
              props.work.outlineMd
                ? `想调整《${props.work.title}》的哪一部分？可以聊聊人物动机、故事节奏，或伏笔什么时候揭晓。`
                : '有了原稿或作品资料后，就能一起推敲大纲。'
            }}
          </p>
        </div>
      </base-scrollbar>
      <div class="story-partner__compose">
        <ai-prompt-bar v-model="message" disabled label="与 AI 编剧讨论大纲" placeholder="说说想怎么调整大纲…" />
      </div>
    </aside>
  </section>
</template>

<script setup lang="ts">
import AiPromptBar from '@/components/business/ai-prompt-bar/index.vue';
import type { WorkDetail } from '@/types';

/**
 * 作品空间故事档案面板入参
 */
interface Props {
  /**
   * 当前打开的作品详情
   */
  work: WorkDetail;
}

const props = defineProps<Props>();

const message = ref('');
</script>

<style lang="scss" src="./index.scss" scoped></style>
