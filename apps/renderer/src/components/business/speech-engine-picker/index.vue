<template>
  <section class="app-card engine-picker" role="radiogroup" aria-label="配音引擎" aria-required="true">
    <header class="engine-picker__title">
      配音引擎（必选）
      <base-button
        variant="icon"
        size="xs"
        aria-label="查看引擎对比与费用"
        title="查看引擎对比与费用"
        @click="compare = true"
      >
        <base-icon icon="CircleHelp" :size="16" />
      </base-button>
      <span>全剧共用，首次试制或配音成功后锁定</span>
    </header>

    <div class="engine-picker__cards">
      <div
        v-for="key in engines"
        :key="key"
        class="engine-picker__card"
        :class="{ 'engine-picker__card--selected': selected === key }"
      >
        <label class="engine-picker__option">
          <input v-model="selected" type="radio" :name="name" :value="key" :disabled="disabled" />
          <strong>{{ offers[key].name }}</strong>
          <span>{{ (key === 'qwen' ? settings.isQwenReady : settings.isArkReady) ? '已配置' : '待配置' }}</span>
          <span class="engine-picker__summary">{{ offers[key].summary }}</span>
          <span class="engine-picker__rate">{{ offers[key].rate }}</span>
          <span class="engine-picker__example">同稿实测 {{ offers[key].example }}</span>
        </label>
        <div class="engine-picker__actions">
          <base-button size="xs" variant="ghost" @click="handlePreview(key)">
            <base-icon :icon="playing === key ? 'Square' : 'Play'" :size="13" />
            {{ playing === key ? '停止试听' : '试听同稿样例' }}
          </base-button>
          <span v-if="!available">暂未提供</span>
          <base-button size="xs" variant="ghost" :disabled="disabled" @click="handleSettings">去配置</base-button>
        </div>
      </div>
    </div>
    <p>历史样例，非本作品报价。保存选择不会合成或扣费，未配置也可建剧。</p>

    <base-dialog v-model="compare" title="配音引擎对比与费用" :width="800" align-center>
      <div class="engine-picker__comparison">
        <table>
          <thead>
            <tr>
              <th scope="col">对比项</th>
              <th v-for="key in engines" :key="key" scope="col">{{ offers[key].name }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[label, qwen, ark] in rows" :key="label">
              <th scope="row">{{ label }}</th>
              <td>{{ qwen }}</td>
              <td>{{ ark }}</td>
            </tr>
          </tbody>
        </table>
        <p>
          同一份 3,308
          字原稿与导演规划，均未引用参考音，按历史回执折算。时长、漏读、参考音和返录都会影响费用，未计导演规划、专属音色和单独试镜。历史样例，非本作品报价。
        </p>
        <strong>为什么火山音色设计还在规划中？</strong>
        <p>
          火山支持文字或角色图片设计声音。专属槽位对应一个音色 ID，可设计次数有限。按首档公开价，新购 1 个约 ¥{{
            VOICE_RATES.arkSlotYuan
          }}，5 个约 ¥{{ VOICE_RATES.arkSlotYuan * 5 }}。已有槽位按剩余次数使用，无需每次重新购买。正式配音另计。
        </p>
        <p>
          幕声还需处理槽位归属和余量、重新设计对已有绑定的影响，并验证整段配音兼容性。优先推荐无需专属槽位的内置音色。
        </p>
        <p>中国内地 · 北京，2026-12-26 核对。实际费用以平台账单为准。</p>
        <a v-for="(url, key) in SPEECH_PRICE_LINKS" :key="key" :href="url" target="_blank" rel="noopener noreferrer">{{
          priceLabels[key]
        }}</a>
      </div>
    </base-dialog>
  </section>
</template>

<script setup lang="ts">
import { VOICE_RATES, SPEECH_PRICE_LINKS, SPEECH_REFERENCE_LIMITS } from '@foleystage/shared';
import type { SpeechEngine } from '@foleystage/shared';
import { useSettingsStore, useAppStore } from '@/stores';
import { toast } from '@/composables';

declare const __HAS_ENGINE_SAMPLES__: boolean;
const available = typeof __HAS_ENGINE_SAMPLES__ !== 'undefined' && __HAS_ENGINE_SAMPLES__;
const selected = defineModel<SpeechEngine | null>({ required: true });
interface Props {
  /** 保存期间禁止改选。 */
  disabled?: boolean;
}
defineProps<Props>();
const name = useId();
const settings = useSettingsStore();
const app = useAppStore();
const compare = ref(false);
const engines = ['qwen', 'ark'] as const;
const offers = {
  qwen: {
    name: '千问 Next',
    summary: '长篇与批量制作 · 音色设计、克隆',
    rate: '每百万 Token 输入 ¥6，输出 ¥12',
    example: '约 ¥0.48 · 12 分 16 秒',
  },
  ark: {
    name: '火山 Seed-Audio 1.5',
    summary: '多人对戏与现场感 · 推荐内置音色',
    rate: '无视频参考的单条混合音轨，按原始时长 ¥' + VOICE_RATES.arkYuanPerMinute + '／分钟',
    example: '约 ¥15.95 · 15 分 46 秒',
  },
};
const priceLabels = { qwen: '千问计费', ark: '火山配音计费', voice: '火山音色槽位' };
const rows = [
  ['适合谁', '预算敏感、集数多、反复试制', '重视接话、表演层次和现场感'],
  ['整段表演', '对白、环境声与音效同段组织', '同段组织，本次听审中接话和音效配合更自然'],
  [
    '单段可引用的声音',
    '最多 ' + SPEECH_REFERENCE_LIMITS.qwen + ' 条参考音，超出需拆段',
    '最多 ' + SPEECH_REFERENCE_LIMITS.ark + ' 个音色或参考音，利于连续对戏',
  ],
  ['内置音色', '幕声未提供千问内置库', '推荐 · 无需专属槽位，配音按量计费'],
  [
    '音色设计',
    '用文字创建声音，另行合成试音按量计费',
    '规划中 · 火山支持，需预购专属槽位，首档约 ¥' + VOICE_RATES.arkSlotYuan + '／个',
  ],
  [
    '音色克隆',
    '使用已授权的人声，试镜可能产生合成费用',
    '规划中 · 需授权并核对槽位和训练次数，后付费槽位可能在首次正式合成时收费',
  ],
  ['整集配音计价', offers.qwen.rate, offers.ark.rate],
  ['同稿费用参考', offers.qwen.example, offers.ark.example + '。固定内置音色另测约 ¥15.42 · 15 分 10 秒'],
];
const playing = ref<SpeechEngine | null>(null);
let audio: HTMLAudioElement | null = null;
const stop = (): void => {
  audio?.pause();
  audio = null;
  playing.value = null;
};
const handlePreview = async (key: SpeechEngine): Promise<void> => {
  if (!available) return void toast.info('同稿样例暂未提供');
  const active = playing.value;
  stop();
  if (active === key) return;
  const player = new Audio('./samples/' + key + '.mp3');
  audio = player;
  playing.value = key;
  player.onended = () => {
    if (audio === player) stop();
  };
  const handleError = (): void => {
    if (audio !== player) return;
    stop();
    toast.info('同稿样例暂未提供');
  };
  player.onerror = handleError;
  try {
    await player.play();
  } catch {
    handleError();
  }
};
const handleSettings = (): void => {
  stop();
  app.openSettings('speech');
};
watch(() => app.isSettingsOpen, stop);
onBeforeUnmount(stop);
</script>

<style lang="scss" scoped>
.engine-picker {
  display: grid;
  gap: 12px;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  line-height: 1.6;

  &__title {
    display: flex;
    align-items: center;
    font-size: var(--font-size-md);
    font-weight: 600;
    color: var(--text-primary);

    span {
      margin-left: auto;
      font-size: var(--font-size-sm);
      font-weight: 400;
      color: var(--text-secondary);
    }
  }

  &__cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr));
    gap: 12px;
  }

  &__card {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-lg);
    background: var(--bg-field);

    &:hover {
      border-color: var(--color-primary-border);
    }

    &--selected,
    &--selected:hover {
      border-color: var(--color-primary);
      background: var(--color-primary-soft);
    }
  }

  &__option {
    flex: 1;
    display: grid;
    grid-template-columns: auto 1fr auto;
    grid-template-rows: auto auto auto 1fr;
    gap: 4px 8px;
    align-items: center;
    padding: 14px 16px 8px;
    cursor: pointer;

    input {
      accent-color: var(--color-primary);
    }

    strong {
      font-size: var(--font-size-md);
      color: var(--text-primary);
    }
  }

  &__summary,
  &__rate,
  &__example {
    grid-column: 1/-1;
  }

  &__rate {
    color: var(--text-primary);
    margin-top: 4px;
  }

  &__actions {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 8px;
    border-top: 1px solid var(--border-subtle);

    button:last-child {
      margin-left: auto;
      color: var(--color-primary);
    }
  }

  &__comparison {
    font-size: var(--font-size-md);
    line-height: 1.65;

    table {
      border-spacing: 0;
      width: 100%;
      margin-bottom: 16px;
    }

    th,
    td {
      text-align: left;
      padding: 10px;
      border-bottom: 1px solid var(--border-subtle);
      vertical-align: top;
    }

    th:first-child {
      width: 20%;
    }

    thead th {
      position: sticky;
      top: 0;
      background: var(--bg-surface-elevated);
      color: var(--color-primary);
    }

    p {
      margin: 8px 0 14px;
      color: var(--text-secondary);
    }

    a {
      color: var(--color-primary);
      margin-right: 16px;
    }
  }
}
</style>
