<template>
  <base-dialog
    :model-value="true"
    :body-padding="false"
    :title="`单段试制 · 第 ${props.state.segment.number} 段`"
    :width="560"
    align-center
    :show-close="!props.state.submitting && !props.recovering"
    :close-on-click-modal="!props.state.submitting && !props.recovering"
    :close-on-press-escape="!props.state.submitting && !props.recovering"
    @update:model-value="!props.state.submitting && !props.recovering && emits('cancel')"
  >
    <div class="trial-dialog">
      <div v-if="props.state.loading" class="trial-dialog__loading" role="status">
        <base-loading :size="18" />
        <span>正在核对本段选声、授权与编译范围… <task-time /></span>
      </div>

      <template v-else-if="props.state.plan && !props.state.plan.ok">
        <div class="trial-dialog__blocked" role="alert">
          <strong>当前无法发起本段试制</strong>
          <ul>
            <li v-for="(item, idx) in props.state.plan.issues" :key="idx">{{ item }}</li>
          </ul>
          <small>本次检查未提交新的合成请求。已有请求以对应平台账单为准。</small>
        </div>
        <slot />
      </template>

      <template v-else-if="props.state.plan && props.state.plan.ok">
        <p v-if="props.state.submitting && !effects.running">
          <task-time :task-id="props.state.plan.quoteId" fallback="正在检查本段授权与参考音频" />
        </p>
        <div class="trial-dialog__summary">
          <strong>
            第 {{ props.state.plan.segmentNumber }} 段 · 第 {{ props.state.plan.firstPosition }}–{{
              props.state.plan.lastPosition
            }}
            句（{{ props.state.plan.lineCount === 1 ? '独录 1 句' : `${props.state.plan.lineCount} 句连录` }}）
          </strong>
          <p v-if="props.state.plan.sceneSound">随段场景声音：{{ props.state.plan.sceneSound }}</p>
          <p v-else>随段声音以本段导演指导为准</p>
          <p class="u-tabular">
            {{ props.state.plan.engine === 'ark' ? '火山方舟' : '千问 Next' }} · {{ props.state.plan.model }}
            <template v-if="props.state.plan.workspaceId"> · 百炼业务空间 {{ props.state.plan.workspaceId }}</template>
          </p>
        </div>

        <recording-cast
          v-if="props.state.plan.cast"
          :cast="props.state.plan.cast"
          :busy="props.state.submitting"
          @edit="emits('edit', $event)"
        />
        <div v-if="props.state.plan.references.length" class="trial-dialog__refs">
          <header>将上传的参考干声（共 {{ props.state.plan.references.length }} 条）</header>
          <ul>
            <li v-for="refItem in props.state.plan.references" :key="refItem.slot">
              <span class="trial-dialog__slot u-tabular">@voice{{ refItem.slot }}</span>
              <strong>{{ refItem.characterName }}</strong>
              <span>{{ refItem.voiceName }}</span>
              <small class="u-tabular">
                {{ (refItem.durationMs / 1000).toFixed(1) }} 秒 · {{ Math.max(1, Math.round(refItem.bytes / 1024)) }} KB
              </small>
            </li>
          </ul>
        </div>

        <div class="trial-dialog__cost">
          <p v-if="props.state.plan.reused">本段已有可复用录音，无需再次录制。</p>
          <template v-else>
            <p v-if="props.state.segment.recording">
              重新试制会生成一版新表演。场景试制需回听后点击「采用」才会替换原录音，取消或失败保留原录音。
            </p>
            <p>
              本次新录 <strong>1 段</strong>，每段一次请求。
              <template v-if="props.state.plan.engine === 'ark'"
                >火山按返回时长计费，¥{{ VOICE_RATES.arkYuanPerMinute }} / 分钟。{{
                  props.state.plan.estimatedMicros === null
                    ? '暂无法估价'
                    : '预计 ¥' + (props.state.plan.estimatedMicros / 1000000).toFixed(2)
                }}。仅发送剧本与音色编号。</template
              >
              <template v-else
                >千问每百万 Token 输入 ¥{{ VOICE_RATES.nextInputYuanPerMillion }}、输出 ¥{{
                  VOICE_RATES.nextOutputYuanPerMillion
                }}。本次暂无法估算，实际用量待回执确认。</template
              >
              复用免费，最终费用以平台账单为准。
            </p>
            <small class="u-tabular">
              报价有效至 {{ formatExpiry(props.state.plan.expiresAtMs) }}；取消不会发起任何云端请求。
            </small>
          </template>
        </div>

        <p v-if="props.state.error" class="trial-dialog__error" role="alert">{{ props.state.error }}</p>
      </template>

      <p v-else-if="props.state.error" class="trial-dialog__error" role="alert">{{ props.state.error }}</p>
    </div>

    <template #footer>
      <div class="confirm-box">
        <div v-if="props.state.plan?.ok" class="trial-dialog__consents">
          <span v-if="effects.count"
            >音效 {{ effects.count }} 处 · 新增 {{ effects.requests }} 次千问请求，其余复用或续传</span
          >
          <strong v-if="effects.retries"
            >其中 {{ effects.retries }} 次为重新生成，原请求可能已计费。请先核账，勾选后将重新付费生成。</strong
          >
          <label v-if="!props.state.plan.reused">
            <input v-model="consentToUpload" type="checkbox" :disabled="props.state.submitting" />
            <span>{{
              props.state.plan.engine === 'ark'
                ? '我同意向火山发送本次剧本和内置音色编号'
                : '我已获得参考干声的使用与上传授权'
            }}</span>
          </label>
          <label v-if="!props.state.plan.reused || effects.requests">
            <input v-model="approveCost" type="checkbox" :disabled="props.state.submitting" />
            <span
              >{{ props.state.plan.reused ? '' : '已核对本段配音人员与范围，' }}确认按量付费 · 人声
              {{ props.state.plan.reused ? 0 : 1 }} 次<template v-if="effects.requests">
                · 音效 {{ effects.requests }} 次</template
              ></span
            >
          </label>
          <small v-if="effects.message" role="status"
            >{{ effects.message }}
            <task-time :key="effects.task" v-if="effects.task" :task-id="effects.task" fallback="正在处理音效"
          /></small>
          <small v-else-if="isExpired">报价已过期，请重新获取报价</small>

          <small v-else-if="!canSubmit && !props.state.submitting && (!props.state.plan.reused || effects.requests)">{{
            !props.state.plan.reused && !consentToUpload ? '请确认剧本与选声授权' : '请确认本次付费范围'
          }}</small>
        </div>
        <div class="confirm-actions">
          <base-button v-if="effects.running" @click="emits('stop-effects')">停止后续生成</base-button>
          <template v-if="props.state.plan && !props.state.plan.ok">
            <base-button v-if="props.state.plan.code === 'CONFIG'" variant="primary" @click="emits('open-settings')">
              前往配置语音服务
            </base-button>
            <base-button
              v-else-if="props.state.plan.code === 'PRECHECK' && props.state.plan.firstIssueLineId"
              variant="primary"
              @click="emits('edit', props.state.plan.firstIssueLineId)"
              >定位修改</base-button
            >
            <base-button
              v-else-if="
                props.state.plan.code === 'RIGHTS' ||
                props.state.plan.code === 'REFERENCE' ||
                props.state.plan.code === 'PRECHECK'
              "
              variant="primary"
              @click="emits('open-cast')"
            >
              打开角色管理更换音色
            </base-button>
            <base-button :disabled="props.recovering" @click="emits('cancel')">关闭</base-button>
          </template>

          <template v-else-if="props.state.plan && props.state.plan.ok">
            <base-button :disabled="props.state.submitting" @click="emits('cancel')">取消</base-button>
            <base-button
              v-if="props.state.plan.reused"
              variant="secondary"
              :disabled="props.state.submitting"
              @click="emits('refresh', true)"
            >
              仍要重新录制新候选
            </base-button>
            <base-button
              v-if="props.state.plan.reused && !effects.count"
              variant="primary"
              @click="emits('play-reused')"
            >
              直接回听已有录音
            </base-button>
            <template v-else>
              <base-button
                v-if="isExpired || props.state.error.includes('过期')"
                variant="secondary"
                :disabled="props.state.submitting"
                @click="emits('refresh')"
              >
                重新获取报价
              </base-button>
              <base-button
                variant="primary"
                :loading="props.state.submitting"
                :disabled="!canSubmit"
                @click="emits('confirm', approveCost, consentToUpload)"
              >
                {{ props.state.plan.reused ? '补齐音效并回听' : '确认试制本段' }}
              </base-button>
            </template>
          </template>

          <base-button v-else @click="emits('cancel')">关闭</base-button>
        </div>
      </div>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { VOICE_RATES } from '@foleystage/shared';
import TaskTime from '@/components/business/task-time.vue';
import RecordingCast from './recording-cast.vue';
import type { StudioTrialState } from '@/types';

interface Props {
  recovering?: boolean;
  effects: { count: number; requests: number; message: string; running: boolean; retries: number; task: string };
  state: StudioTrialState;
}

interface Emits {
  edit: [lineId: string];
  'stop-effects': [];

  cancel: [];
  confirm: [approveCost: boolean, consentToUpload: boolean];
  refresh: [forceRerecord?: boolean];
  'play-reused': [];
  'open-settings': [];
  'open-cast': [];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();

const approveCost = ref(false);
const consentToUpload = ref(false);

const now = ref(Date.now());
const tick = window.setInterval(() => {
  now.value = Date.now();
}, 1000);
onBeforeUnmount(() => window.clearInterval(tick));
const isExpired = computed<boolean>(() => {
  const plan = props.state.plan;
  return Boolean(plan && plan.ok && (!plan.reused || props.effects.count) && now.value >= plan.expiresAtMs);
});

const canSubmit = computed<boolean>(
  () =>
    Boolean(
      props.state.plan?.ok &&
      (props.state.plan.reused
        ? props.effects.count && (!props.effects.requests || approveCost.value)
        : props.state.plan.cast?.members.length && approveCost.value && consentToUpload.value)
    ) &&
    !props.state.submitting &&
    !isExpired.value
);

const formatExpiry = (ms: number): string => {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

watch(
  () => (props.state.plan && props.state.plan.ok ? props.state.plan.quoteId : ''),
  () => {
    approveCost.value = false;
    consentToUpload.value = false;
  }
);
</script>

<style scoped lang="scss">
.confirm-box {
  width: 100%;
  min-width: 0;
  display: grid;
  gap: 10px;
  small,
  strong {
    color: var(--color-warning);
    font-size: var(--font-size-sm);
  }
  small button {
    color: var(--color-primary);
  }
}
.confirm-actions {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
  align-items: center;
  flex-wrap: wrap;
}
.trial-dialog {
  min-height: 0;
  padding: 18px 20px;
  overflow-y: auto;
  overflow-wrap: anywhere;
  grid-auto-rows: max-content;
  grid-template-columns: minmax(0, 1fr);
  display: grid;
  gap: 14px;
  font-size: var(--font-size-md);
  line-height: 1.7;

  &__loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 28px 0;
    color: var(--text-secondary);
  }

  &__blocked {
    display: grid;
    gap: 10px;
    padding: 14px;
    border-radius: var(--radius-md);
    background: var(--bg-field);
    border: 1px solid var(--border-default);

    strong {
      color: var(--color-warning);
    }

    ul {
      margin: 0;
      padding-left: 18px;
      display: grid;
      gap: 6px;
      color: var(--text-primary);
    }

    small {
      color: var(--text-secondary);
      font-size: var(--font-size-xs);
    }
  }

  &__summary {
    display: grid;
    gap: 4px;
    padding: 12px 14px;
    border-radius: var(--radius-md);
    background: var(--bg-field);

    strong {
      color: var(--color-primary);
    }

    p {
      color: var(--text-secondary);
      font-size: var(--font-size-sm);
    }
  }

  &__refs {
    display: grid;
    gap: 8px;

    header {
      font-size: var(--font-size-sm);
      color: var(--text-secondary);
    }

    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: 6px;
    }

    li {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 12px;
      border-radius: var(--radius-sm);
      background: var(--bg-subtle);
      font-size: var(--font-size-sm);

      small {
        margin-left: auto;
        color: var(--text-secondary);
        font-size: var(--font-size-xs);
      }
    }
  }

  &__slot {
    font-size: var(--font-size-xs);
    color: var(--color-primary);
    background: var(--bg-field);
    padding: 2px 6px;
    border-radius: var(--radius-tag);
  }

  &__cost {
    display: grid;
    gap: 4px;
    color: var(--text-secondary);
    font-size: var(--font-size-sm);

    strong {
      color: var(--text-primary);
    }

    small {
      font-size: var(--font-size-xs);
      color: var(--text-muted);
    }
  }

  &__consents {
    display: grid;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--border-subtle);

    label {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      cursor: pointer;
      font-size: var(--font-size-sm);
      color: var(--text-primary);
    }

    input {
      margin-top: 4px;
      accent-color: var(--color-primary);
    }
  }

  &__error {
    color: var(--color-danger);
    font-size: var(--font-size-sm);
  }
}
</style>
