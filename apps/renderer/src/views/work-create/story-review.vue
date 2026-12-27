<template>
  <section class="app-card story-review">
    <header class="story-review__header">
      <h2>故事档案</h2>
      <template v-if="confirmed">
        <span class="story-review__status">已确认{{ peopleCount ? ' · ' + peopleCount + ' 位人物' : '' }}</span>
        <base-button variant="ghost" size="sm" :disabled="busy" @click="confirmed = false">修改</base-button>
      </template>
      <template v-else>
        <input ref="input" type="file" accept=".txt,.md,.markdown" hidden @change="handleImport" />
        <base-button size="sm" :disabled="locked" @click="input?.click()">
          <base-icon icon="Upload" :size="14" />导入已有大纲
        </base-button>
      </template>
    </header>

    <template v-if="!confirmed">
      <div v-if="searching || running" class="story-review__progress" role="status" aria-live="polite">
        <base-loading :size="20" />
        <div>
          <strong>{{
            stopped
              ? '正在停止'
              : searching
                ? '正在联网查找《' + title + '》'
                : resultSource
                  ? '已找到公开简介，AI 正在填写大纲'
                  : 'AI 正在整理故事档案 · ' + running + ' / ' + total
          }}</strong>
          <p v-if="stopped">正在等待当前请求结束，不再提交下一步。</p>
          <p v-else>
            <task-time
              :task-id="taskId"
              :pulse="taskId"
              :fallback="searching ? '正在核对书名和作者' : '等待 ' + model?.label + ' 返回梗概和人物关系'"
            />
          </p>
        </div>
        <base-button size="sm" :disabled="stopped" @click="handleStop">{{ stopped ? '停止中' : '停止' }}</base-button>
      </div>
      <div v-else class="story-review__assistant">
        <div class="story-review__method">
          <strong><base-icon icon="Globe" :size="16" />联网查书</strong>
          <p>按书名和作者查找，AI 根据公开简介补全空白，不上传原稿。</p>
          <div class="story-review__actions">
            <base-input
              :model-value="author"
              maxlength="120"
              aria-label="作者"
              placeholder="原作者姓名（联网必填）"
              :disabled="locked"
              clearable
              @update:model-value="emits('update:author', $event)"
              @keydown.enter.prevent="handleAuthorEnter"
            />
            <base-button
              :variant="author.trim() ? 'primary' : 'secondary'"
              :disabled="locked || !model?.configured || !title.trim() || !author.trim() || tooLong"
              @click="handleSearch"
            >
              联网搜索并填写
            </base-button>
          </div>
        </div>
        <div class="story-review__method">
          <strong><base-icon icon="Sparkles" :size="16" />从原稿整理</strong>
          <p v-if="!total">粘贴原稿、填写简介或导入已有大纲后，AI 可整理故事和人物。</p>
          <p v-else>
            将{{ sampled ? '原稿选段和已有资料' : raw.trim() ? '原稿和已有资料' : '已有资料' }}发给模型，预计调用
            {{ total }} 次。
          </p>
          <div class="story-review__actions">
            <label v-if="longBook" class="story-review__scope">
              <input v-model="fullText" type="checkbox" :disabled="locked" />
              逐段读全文（费用更高）
            </label>
            <base-button
              :variant="author.trim() ? 'secondary' : 'primary'"
              :disabled="locked || !model?.configured || !total || !title.trim() || tooLong"
              @click="handleOrganize"
            >
              {{ previous ? '重新整理' : 'AI 帮我填写' }}
            </base-button>
          </div>
        </div>
        <div class="story-review__hint">
          <p v-if="!model?.configured">配置聊天模型后可使用 AI，也可以直接手填。</p>
          <p v-else-if="!title.trim()">请先填写上方的作品名称。</p>
          <p v-else>{{ model.label }} · 联网匹配后自动调用 1 次，AI 填写可能计费。</p>
          <base-button v-if="!model?.configured" size="sm" :disabled="locked" @click="app.openSettings('models')"
            >配置模型</base-button
          >
        </div>
      </div>
      <p v-if="feedback" role="status" class="story-review__feedback">{{ feedback }}</p>
      <details v-if="resultSource && !running" class="story-review__evidence">
        <summary>查看公开简介与来源</summary>
        <p>{{ resultSource.summary }}</p>
        <a :href="resultSource.url" target="_blank" rel="noopener noreferrer">{{ resultSource.url }}</a>
      </details>
      <p v-if="error || tooLong" class="story-review__error" role="alert">
        {{ tooLong ? '故事档案合计不能超过 20 万字，请精简后再确认。' : error }}
      </p>
      <div v-if="draft.review || previous" class="story-review__row">
        <p v-if="draft.review"><strong>待确认</strong> {{ draft.review }}</p>
        <p v-else-if="!feedback">未提及的信息可以暂时留空。</p>
        <base-button v-if="previous" variant="ghost" size="xs" :disabled="locked" @click="handleRestore"
          >还原填写前的内容</base-button
        >
      </div>

      <label class="story-review__field">
        故事梗概
        <textarea
          v-model="draft.profile.summary"
          :disabled="locked"
          rows="3"
          aria-label="故事梗概"
          placeholder="故事里有谁，遇到了什么事？用几句话介绍就好。"
        />
      </label>
      <label class="story-review__field">
        题材与基调
        <base-input
          v-model="draft.profile.tone"
          :disabled="locked"
          placeholder="例如，现代悬疑，前半段轻松，后半段逐渐紧张"
          aria-label="题材与基调"
        />
      </label>

      <div class="story-review__people">
        <div class="story-review__row">
          <strong>主要人物{{ peopleCount ? ' · ' + peopleCount : '' }}</strong>
          <base-button variant="ghost" size="xs" :disabled="locked" @click="handleAddPerson">
            <base-icon icon="Plus" :size="14" />添加人物
          </base-button>
        </div>
        <p v-if="!draft.profile.people.length">知道多少填多少。例如，小周是宋怀昭的男同事，平时喊他「宋哥」。</p>
        <div v-for="(person, index) in draft.profile.people" :key="index" class="story-review__person">
          <base-input v-model="person.name" :disabled="locked" placeholder="姓名或称呼" aria-label="人物姓名" />
          <base-input v-model="person.gender" :disabled="locked" placeholder="性别" aria-label="性别" />
          <base-input v-model="person.age" :disabled="locked" placeholder="年龄" aria-label="年龄" />
          <base-button
            variant="ghost"
            size="xs"
            :disabled="locked"
            :aria-label="'移除' + (person.name || '人物')"
            @click="draft.profile.people.splice(index, 1)"
          >
            <base-icon icon="X" :size="14" />
          </base-button>
          <textarea
            v-model="person.relation"
            class="story-review__relation"
            rows="2"
            :disabled="locked"
            aria-label="身份与关系"
            placeholder="身份、和谁是什么关系、平时怎么说话"
          />
          <details v-if="person.evidence || previous" class="story-review__evidence">
            <summary>{{ person.evidence ? '查看依据' : '补充依据' }}</summary>
            <textarea
              v-model="person.evidence"
              :disabled="locked"
              rows="2"
              aria-label="原文依据"
              placeholder="原文没有明确交代，可留空"
            />
          </details>
        </div>
      </div>

      <details class="story-review__more">
        <summary>
          补充设定与大纲{{
            draft.reference
              ? ' · 已加入 ' + draft.reference.length.toLocaleString() + ' 字资料'
              : draft.profile.notes
                ? ' · 已填写'
                : '（选填）'
          }}
        </summary>
        <label class="story-review__field">
          其他设定
          <textarea
            v-model="draft.profile.notes"
            rows="3"
            :disabled="locked"
            placeholder="可以补充故事立意、世界观、伏笔、后续走向和声音偏好。"
          />
        </label>
        <label class="story-review__field">
          已有大纲
          <textarea
            v-model="draft.reference"
            :disabled="locked"
            rows="4"
            placeholder="在这里粘贴大纲，或导入 TXT、MD 文件。可以直接确认，也可以交给 AI 整理。"
          />
        </label>
        <base-button variant="ghost" size="xs" @click="handleDownload">下载填写示例</base-button>
      </details>

      <div class="story-review__tools">
        <p>还没写到的内容可以留空，之后随时补充。</p>
        <base-button
          :variant="content ? 'primary' : 'secondary'"
          :disabled="locked || !title.trim() || tooLong"
          @click="confirmed = true"
        >
          {{ content ? '确认故事档案' : '暂未设定，确认稍后补充' }}
        </base-button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import TaskTime from '@/components/business/task-time.vue';
import { useAppStore } from '@/stores';
import type { StoryDraft } from '@/types';
import { useStoryPrefill } from './composables/use-story-prefill';

interface Props {
  /** 作品名称。 */
  title: string;
  /** 作者署名。 */
  author: string;
  /** 原稿正文。 */
  raw: string;
  /** 已有简介。 */
  synopsis: string;
  /** 创建过程中锁定编辑。 */
  busy: boolean;
}

interface Emits {
  'update:author': [value: string];
  'update:synopsis': [value: string];
}
const props = defineProps<Props>();
const emits = defineEmits<Emits>();
const app = useAppStore();
const draft = defineModel<StoryDraft>({ required: true });
const confirmed = defineModel<boolean>('confirmed', { required: true });
const input = ref<HTMLInputElement>();
const {
  model,
  running,
  taskId,
  searching,
  resultSource,
  feedback,
  handleSearch,
  handleStop,
  stopped,
  error,
  locked,
  previous,
  content,
  total,
  fullText,
  longBook,
  sampled,
  handleImport,
  handleOrganize,
  handleRestore,
} = useStoryPrefill(props, draft, (value) => emits('update:synopsis', value));
const tooLong = computed(() => content.value.length > 200000);
const peopleCount = computed(() => draft.value.profile.people.filter((person) => person.name.trim()).length);

const handleAuthorEnter = (event: KeyboardEvent) => {
  if (!event.isComposing && event.keyCode !== 229 && !tooLong.value) void handleSearch();
};

const handleAddPerson = () => {
  draft.value.profile.people.push({ name: '', gender: '', age: '', relation: '', evidence: '' });
};

const handleDownload = () => {
  const a = document.createElement('a');
  const template = [
    props.title,
    '故事梗概',
    '谁遇到了什么难题？',
    '',
    '题材与基调',
    '例如，现代悬疑。',
    '',
    '主要人物与关系',
    '姓名或称呼、性别、年龄、身份和说话习惯。',
    '例如，小周是宋怀昭的男同事，平时喊他「宋哥」。',
    '',
    '补充设定',
    '立意、主线、暗线、伏笔和声音偏好，尚未设定的部分留空。',
  ];
  a.href = URL.createObjectURL(new Blob([template.join('\n')], { type: 'text/plain;charset=utf-8' }));
  a.download = '故事档案填写示例.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
</script>

<style scoped lang="scss" src="./story-review.scss"></style>
