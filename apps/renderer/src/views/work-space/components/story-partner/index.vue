<template>
  <section class="story-partner" aria-label="故事档案">
    <article class="app-card story-partner__panel">
      <header>
        <base-icon icon="BookOpenText" :size="17" aria-hidden="true" />
        <strong>故事与大纲</strong>
        <base-segmented
          v-if="draftMd"
          :model-value="viewMode"
          :options="versionOptions"
          aria-label="大纲版本"
          @update:model-value="handleViewModeChange"
        />
        <small v-else class="u-tabular">
          {{ props.work.bookRev > 0 ? `第 ${props.work.bookRev} 版` : '尚未生成' }}
        </small>
      </header>
      <base-scrollbar ref="previewScroll" class="story-partner__scroll">
        <div class="story-partner__content">
          <pre v-if="shownOutline" class="story-partner__text">{{ shownOutline }}</pre>
          <p v-else>暂时没有故事资料。添加第一集原稿或通过联网搜索采用资料后，这里会自动显示故事档案。</p>
        </div>
      </base-scrollbar>
      <footer v-if="draftMd" class="story-partner__footer">
        <small>仅更新大纲（原稿、剧本与已有录音保持不变）</small>
        <base-button size="sm" variant="ghost" :disabled="accepting" @click="handleDiscardDraft">放弃调整</base-button>
        <base-button size="sm" variant="primary" :loading="accepting" @click="handleAcceptDraft">采纳调整</base-button>
      </footer>
    </article>

    <aside class="app-card story-partner__panel">
      <header>
        <base-icon icon="Sparkles" :size="17" aria-hidden="true" />
        <strong>AI 编剧</strong>
      </header>
      <base-scrollbar ref="chatScroll" class="story-partner__scroll">
        <div class="story-partner__messages" aria-live="polite">
          <p v-if="!messages.length && !busy">
            {{
              props.work.outlineMd
                ? `想调整《${props.work.title}》的哪一部分？可以聊聊人物动机、故事节奏，或伏笔什么时候揭晓。`
                : '有了原稿或作品资料后，就能一起推敲大纲。'
            }}
          </p>
          <div
            v-for="msg in messages"
            :key="msg.id"
            class="story-partner__msg"
            :class="`story-partner__msg--${msg.speaker}`"
          >
            {{ msg.body }}
          </div>
          <div v-if="busy" class="story-partner__thinking" role="status">
            <base-loading :size="14" />
            <task-time :task-id="activeOpId" fallback="等待 AI 编剧响应" />
          </div>
        </div>
      </base-scrollbar>
      <div class="story-partner__compose">
        <div v-if="props.work.outlineMd && !busy" class="story-partner__ideas">
          <base-button size="xs" @click="handleQuickIdea('把悬念提前，增强开篇抓力')">把悬念提前</base-button>
          <base-button size="xs" @click="handleQuickIdea('少用旁白，多用对白推进剧情')">少用旁白，多用对白</base-button>
        </div>
        <ai-prompt-bar
          v-model="message"
          :disabled="!props.work.outlineMd || accepting"
          :busy="busy"
          label="与 AI 编剧讨论大纲"
          placeholder="说说想怎么调整大纲…"
          @send="handleDiscuss"
          @stop="handleStop"
        />
      </div>
    </aside>
  </section>
</template>

<script setup lang="ts">
import TaskTime from '@/components/business/task-time.vue';
import type BaseScrollbar from '@/components/base/base-scrollbar/index.vue';
import AiPromptBar from '@/components/business/ai-prompt-bar/index.vue';
import { toast } from '@/composables';
import { extractWorkErrorMessage, getWorksService } from '@/services';
import { useAppStore, useSettingsStore, useWorkbenchStore } from '@/stores';
import type { WorkDetail, WorkStoryMessage } from '@foleystage/shared';
import type { AiPromptSendOptions, SegmentedOption } from '@/types';

interface Props {
  work: WorkDetail;
}

interface Emits {
  updated: [work: WorkDetail];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();

const appStore = useAppStore();
const settingsStore = useSettingsStore();
const workbenchStore = useWorkbenchStore();

const message = ref('');
const messages = ref<WorkStoryMessage[]>([]);
const draftMd = ref('');
const viewMode = ref<'current' | 'draft'>('current');
const busy = ref(false);
const accepting = ref(false);
let activeOpId = '';

const chatScroll = useTemplateRef<InstanceType<typeof BaseScrollbar>>('chatScroll');
const previewScroll = useTemplateRef<InstanceType<typeof BaseScrollbar>>('previewScroll');

const versionOptions: readonly SegmentedOption<'current' | 'draft'>[] = [
  { label: '当前版本', value: 'current' },
  { label: '调整预览', value: 'draft' },
];

const shownOutline = computed<string>(() =>
  viewMode.value === 'draft' && draftMd.value ? draftMd.value : (props.work.outlineMd ?? '')
);

const scrollChatToBottom = (): void => {
  void nextTick(() => {
    const wrap = chatScroll.value?.wrapRef;
    if (wrap) chatScroll.value?.setScrollTop(wrap.scrollHeight);
  });
};

const loadHistory = async (): Promise<void> => {
  try {
    messages.value = await getWorksService().storyHistory(props.work.id);
    scrollChatToBottom();
  } catch {
    messages.value = [];
  }
};

const handleViewModeChange = (val: 'current' | 'draft' | null): void => {
  if (val) viewMode.value = val;
};

const handleDiscuss = async (text: string, options: AiPromptSendOptions): Promise<void> => {
  const trimmed = text.trim();
  if (!trimmed || busy.value || accepting.value || !props.work.outlineMd) return;

  const opId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `story-${Date.now()}`;
  activeOpId = opId;
  busy.value = true;
  const backup = message.value;
  message.value = '';

  try {
    const result = await getWorksService().storyDiscuss({
      operationId: opId,
      workId: props.work.id,
      baseBookRev: props.work.bookRev,
      request: trimmed,
      currentDraftMd: draftMd.value || null,
      providerId: options.providerId || undefined,
      model: options.model || undefined,
      effort: options.effort ?? null,
    });
    if (activeOpId !== opId) return;

    if (result.state === 'succeeded') {
      messages.value = [...messages.value, result.authorMessage, result.assistantMessage];
      if (result.draftOutlineMd) {
        draftMd.value = result.draftOutlineMd;
        viewMode.value = 'draft';
        previewScroll.value?.setScrollTop(0);
      }
      scrollChatToBottom();
      return;
    }

    message.value = backup;
    if (result.state === 'cancelled') {
      toast.info(result.message || '已停止本次讨论，故事档案保持不变');
    } else if (result.code === 'CONFIG') {
      toast.info(result.message);
      appStore.openSettings('models');
    } else {
      toast.error(result.message || '与 AI 编剧沟通失败，请重试。');
    }
  } catch (error) {
    if (activeOpId !== opId) return;
    message.value = backup;
    toast.error(extractWorkErrorMessage(error, '与 AI 编剧沟通失败，请重试。'));
  } finally {
    if (activeOpId === opId) {
      busy.value = false;
      activeOpId = '';
    }
  }
};

const handleQuickIdea = (prompt: string): void => {
  const active = settingsStore.activeModel;
  void handleDiscuss(prompt, {
    providerId: active?.id ?? '',
    model: active?.model ?? '',
    effort: active?.effort ?? null,
  });
};

const handleStop = async (): Promise<void> => {
  if (!busy.value || !activeOpId) return;
  await getWorksService().storyStop({ workId: props.work.id, operationId: activeOpId });
};

const handleDiscardDraft = (): void => {
  draftMd.value = '';
  viewMode.value = 'current';
  previewScroll.value?.setScrollTop(0);
  toast.info('已放弃本轮大纲草稿，保留当前正式版本');
};

const handleAcceptDraft = async (): Promise<void> => {
  if (!draftMd.value.trim() || accepting.value) return;
  accepting.value = true;
  try {
    const updated = await getWorksService().storyAccept({
      workId: props.work.id,
      baseBookRev: props.work.bookRev,
      outlineMd: draftMd.value,
    });
    draftMd.value = '';
    viewMode.value = 'current';
    previewScroll.value?.setScrollTop(0);
    emits('updated', updated);
    await workbenchStore.syncAfterEpisodeChange(true, false);
    toast.success(`故事档案已更新至第 ${updated.bookRev} 版`);
  } catch (error) {
    toast.error(extractWorkErrorMessage(error, '采纳故事档案失败，原档案未变动。'));
  } finally {
    accepting.value = false;
  }
};

watch(
  () => props.work.id,
  () => {
    draftMd.value = '';
    viewMode.value = 'current';
    void loadHistory();
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  if (busy.value && activeOpId) {
    void getWorksService().storyStop({ workId: props.work.id, operationId: activeOpId });
  }
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
