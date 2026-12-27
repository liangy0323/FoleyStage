<template>
  <base-dialog
    :model-value="true"
    :body-padding="false"
    :title="dialogTitle"
    :width="590"
    align-center
    :show-close="!busy"
    :close-on-click-modal="!busy"
    :close-on-press-escape="!busy"
    @update:model-value="!busy && emits('cancel')"
  >
    <div class="produce-dialog">
      <div v-if="props.state.loading" class="produce-dialog__loading" role="status">
        <base-loading :size="18" />
        <span>正在核对全集连录段、可复用录音与选声授权…</span>
      </div>

      <template v-else-if="props.state.plan && !props.state.plan.ok">
        <div class="produce-dialog__blocked" role="alert">
          <strong>当前无法开始整集配音</strong>
          <ul>
            <li v-for="(item, idx) in props.state.plan.issues" :key="idx">{{ item }}</li>
          </ul>
          <small>本次检查未提交新的合成请求。已有请求以对应平台账单为准。</small>
        </div>
        <slot />
      </template>

      <template v-else-if="props.state.plan && props.state.plan.ok">
        <slot />
        <div class="produce-dialog__summary">
          <strong class="u-tabular">
            <template v-if="props.state.plan.mode === 'remix_only'">
              全部 {{ props.state.plan.reuseSegments.length }} 段（{{ props.state.plan.reusedLineCount }}
              句）均可复用已有录音
            </template>
            <template v-else>
              新录 {{ props.state.plan.recordSegments.length }} 段（{{ props.state.plan.newLineCount }} 句）· 复用
              {{ props.state.plan.reuseSegments.length }} 段（{{ props.state.plan.reusedLineCount }} 句）
            </template>
          </strong>
          <p v-if="props.state.plan.mode === 'remix_only'">
            新增人声请求为 0，不上传参考音频。{{ effects.requests ? '仅新增音效按量计费。' : '本地混音不产生费用。' }}
          </p>
          <p v-else class="u-tabular">
            {{ props.state.plan.engine === 'ark' ? '火山方舟' : '千问 Next' }} · {{ props.state.plan.model }}
            <template v-if="props.state.plan.workspaceId"> · 百炼业务空间 {{ props.state.plan.workspaceId }}</template>
          </p>
        </div>

        <recording-cast
          v-if="props.state.plan.cast"
          :cast="props.state.plan.cast"
          :busy="busy"
          @edit="emits('edit', $event)"
        />
        <div v-if="props.state.plan.recordSegments.length" class="produce-dialog__section">
          <header>本次实际录制范围（共 {{ props.state.plan.recordSegments.length }} 次配音请求）</header>
          <ul>
            <li v-for="seg in props.state.plan.recordSegments" :key="seg.segmentId">
              <span class="produce-dialog__tag produce-dialog__tag--record u-tabular"
                >第 {{ seg.segmentNumber }} 段</span
              >
              <strong>{{ formatRange(seg.firstPosition, seg.lastPosition) }}</strong>
              <span>{{ seg.characterNames.join(' · ') }}</span>
              <small v-if="seg.sceneSound" class="produce-dialog__scene" :title="seg.sceneSound">
                随段合成：{{ seg.sceneSound }}
              </small>
            </li>
          </ul>
        </div>

        <div v-if="props.state.plan.reuseSegments.length" class="produce-dialog__section">
          <header>复用已有录音（以下段落不重录、不重复计费）</header>
          <p v-if="props.state.plan.reuseSegments.some((s) => s.legacyMultiVoice)" class="produce-dialog__pending">
            第
            {{
              props.state.plan.reuseSegments
                .filter((s) => s.legacyMultiVoice)
                .map((s) => s.segmentNumber)
                .join('、')
            }}
            段为旧版多人录音。请先核听换人处，若有串声，可取消并在段头重新试制。
          </p>
          <ul>
            <li v-for="seg in props.state.plan.reuseSegments" :key="seg.segmentId">
              <span class="produce-dialog__tag u-tabular">第 {{ seg.segmentNumber }} 段</span>
              <strong>{{ formatRange(seg.firstPosition, seg.lastPosition) }}</strong>
              <span>{{ seg.characterNames.join(' · ') }}</span>
              <small v-if="seg.reusedDurationMs" class="u-tabular">
                {{ (seg.reusedDurationMs / 1000).toFixed(1) }} 秒
              </small>
            </li>
          </ul>
        </div>

        <div v-if="props.state.plan.references.length" class="produce-dialog__section">
          <header>将上传的参考干声（共 {{ props.state.plan.references.length }} 条）</header>
          <ul>
            <li v-for="refItem in props.state.plan.references" :key="refItem.voiceId">
              <span class="produce-dialog__tag u-tabular">@voice{{ refItem.slot }}</span>
              <strong>{{ refItem.characterName }}</strong>
              <span>{{ refItem.voiceName }}</span>
              <small class="u-tabular">
                {{ (refItem.durationMs / 1000).toFixed(1) }} 秒 · {{ Math.max(1, Math.round(refItem.bytes / 1024)) }} KB
              </small>
            </li>
          </ul>
        </div>

        <div v-if="props.state.plan.pendingCueLabels.length" class="produce-dialog__pending" role="status">
          <div style="min-width: 0">
            <strong>本集有 {{ props.state.plan.pendingCueLabels.length }} 处旧版独立轨未处理</strong>
            <p>
              {{
                props.state.plan.pendingCueLabels.join('、')
              }}。略过后不会单独生成。如需保留这些声音，请先写入对应段落的声音指导。
            </p>
          </div>
          <base-button
            size="xs"
            variant="secondary"
            :loading="props.state.skippingCues"
            :disabled="props.state.submitting"
            @click="emits('skip-pending')"
          >
            略过旧版独立轨并更新范围
          </base-button>
        </div>

        <template v-if="props.state.plan.mode === 'record_and_mix'">
          <div class="produce-dialog__cost">
            <p>
              本次新录 <strong>{{ props.state.plan.recordSegments.length }} 段</strong>，每段一次请求。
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
          </div>
        </template>

        <p v-if="props.state.error" class="produce-dialog__error" role="alert">{{ props.state.error }}</p>
      </template>

      <p v-else-if="props.state.error" class="produce-dialog__error" role="alert">{{ props.state.error }}</p>
    </div>

    <template #footer>
      <div class="confirm-box">
        <div v-if="props.state.plan?.ok" class="produce-dialog__consents">
          <span v-if="effects.count"
            >音效 {{ effects.count }} 处 · 新增 {{ effects.requests }} 次千问请求，其余复用或续传</span
          >
          <strong v-if="effects.retries"
            >其中 {{ effects.retries }} 次为重新生成，原请求可能已计费。请先核账，勾选后将重新付费生成。</strong
          >
          <label v-if="props.state.plan.mode === 'record_and_mix'">
            <input v-model="consentToUpload" type="checkbox" :disabled="busy" />
            <span>{{
              props.state.plan.engine === 'ark'
                ? '我同意向火山发送本次剧本和内置音色编号'
                : '我已获得参考干声的使用与上传授权'
            }}</span>
          </label>
          <label v-if="props.state.plan.mode === 'record_and_mix' || effects.requests">
            <input v-model="approveCost" type="checkbox" :disabled="busy" />
            <span
              >{{ props.state.plan.recordSegments.length ? '已核对配音人员与范围，' : '' }}确认按量付费 · 人声
              {{ props.state.plan.recordSegments.length }} 次<template v-if="effects.requests">
                · 音效 {{ effects.requests }} 次</template
              ></span
            >
          </label>
          <small v-if="effects.message" role="status"
            >{{ effects.message }}
            <task-time :key="effects.task" v-if="effects.task" :task-id="effects.task" fallback="正在处理音效"
          /></small>
          <small v-else-if="isExpired">报价已过期，请重新获取报价</small>
          <small v-else-if="props.state.plan.pendingCueLabels.length"
            >请先处理 {{ props.state.plan.pendingCueLabels.length }} 处待匹配声音
            <button type="button" @click="emits('resolve')">去处理</button></small
          >
          <small v-else-if="!canSubmit && !busy && (props.state.plan.mode === 'record_and_mix' || effects.requests)">{{
            props.state.plan.mode === 'record_and_mix' && !consentToUpload
              ? '请确认剧本与选声授权'
              : '请确认本次付费范围'
          }}</small>
        </div>
        <div class="confirm-actions">
          <base-button v-if="effects.running" @click="emits('stop-effects')">停止后续生成</base-button>
          <template v-if="props.state.plan && !props.state.plan.ok">
            <base-button v-if="props.state.plan.code === 'CONFIG'" variant="primary" @click="emits('open-settings')">
              前往配置语音服务
            </base-button>
            <base-button
              v-else-if="props.state.plan.firstIssueLineId && props.state.plan.code === 'PRECHECK'"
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
            <base-button :disabled="busy" @click="emits('cancel')">关闭</base-button>
          </template>

          <template v-else-if="props.state.plan && props.state.plan.ok">
            <base-button :disabled="busy" @click="emits('cancel')">取消</base-button>
            <base-button
              v-if="isExpired || props.state.error.includes('过期')"
              variant="secondary"
              :disabled="busy"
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
              {{ submitLabel }}
            </base-button>
          </template>

          <base-button v-else @click="emits('cancel')">关闭</base-button>
        </div>
        <small v-if="props.state.plan?.ok" class="progress-note">右下角可查看进度，完成后会提醒你</small>
      </div>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { VOICE_RATES } from '@foleystage/shared';
import TaskTime from '@/components/business/task-time.vue';
import RecordingCast from './recording-cast.vue';
import type { StudioProduceState } from '@/types';

interface Props {
  recovering?: boolean;
  effects: { count: number; requests: number; message: string; running: boolean; retries: number; task: string };
  state: StudioProduceState;
}

interface Emits {
  edit: [lineId: string];
  'stop-effects': [];
  resolve: [];
  cancel: [];
  confirm: [approveCost: boolean, consentToUpload: boolean];
  refresh: [];
  'skip-pending': [];
  'open-settings': [];
  'open-cast': [];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();

const approveCost = ref(false);
const consentToUpload = ref(false);

const busy = computed<boolean>(() => !!props.recovering || props.state.submitting || props.state.skippingCues);

const dialogTitle = computed<string>(() => {
  const plan = props.state.plan;
  if (!plan || !plan.ok) return '确认制作范围';
  if (plan.mode === 'remix_only') return '更新混音';
  return plan.reuseSegments.length > 0 ? '确认局部返录与混音' : '确认整集配音范围';
});

const submitLabel = computed<string>(() => {
  const plan = props.state.plan;
  if (!plan || !plan.ok) return '确认生成';
  if (plan.mode === 'remix_only') return '确认更新混音';
  return plan.reuseSegments.length > 0 ? '确认返录并混音' : '确认生成配音';
});

const now = ref(Date.now());
const tick = window.setInterval(() => {
  now.value = Date.now();
}, 1000);
onBeforeUnmount(() => window.clearInterval(tick));
const isExpired = computed<boolean>(() => {
  const plan = props.state.plan;
  return Boolean(plan && plan.ok && now.value >= plan.expiresAtMs);
});

const canSubmit = computed<boolean>(() => {
  const plan = props.state.plan;
  if (!plan || !plan.ok || busy.value || isExpired.value) return false;
  if (plan.pendingCueLabels.length > 0) return false;
  if (plan.mode === 'remix_only') return !props.effects.requests || approveCost.value;
  return !!plan.cast?.members.length && approveCost.value && consentToUpload.value;
});

const formatRange = (first: number, last: number): string =>
  first === last ? `第 ${first} 句` : `第 ${first}–${last} 句`;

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
  small.progress-note {
    color: var(--text-secondary);
    font-size: var(--font-size-xs);
    text-align: right;
  }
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
.produce-dialog {
  min-height: 0;
  padding: 18px 20px;
  overflow-y: auto;
  overflow-wrap: anywhere;
  grid-auto-rows: max-content;
  grid-template-columns: minmax(0, 1fr);
  display: grid;
  gap: 14px;
  font-size: var(--font-size-md);
  line-height: 1.65;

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

  &__section {
    display: grid;
    gap: 6px;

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
      flex-wrap: wrap;
      gap: 8px;
      padding: 7px 10px;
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

  &__tag {
    font-size: var(--font-size-xs);
    color: var(--text-secondary);
    background: var(--bg-field);
    padding: 2px 6px;
    border-radius: var(--radius-tag);

    &--record {
      color: var(--color-primary);
    }
  }

  &__scene {
    max-width: 200px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__pending {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border-radius: var(--radius-md);
    background: var(--color-warning-soft);
    border: 1px solid var(--color-warning-border);

    strong {
      display: block;
      font-size: var(--font-size-sm);
      color: var(--color-warning);
    }

    p {
      font-size: var(--font-size-xs);
      color: var(--text-secondary);
    }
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
