<template>
  <base-dialog
    :model-value="true"
    :title="`单段试制 · 第 ${props.state.segment.number} 段`"
    :width="560"
    align-center
    :show-close="!props.state.submitting"
    :close-on-click-modal="!props.state.submitting"
    :close-on-press-escape="!props.state.submitting"
    @update:model-value="!props.state.submitting && emits('cancel')"
  >
    <div class="trial-dialog">
      <div v-if="props.state.loading" class="trial-dialog__loading" role="status">
        <base-loading :size="18" />
        <span>正在核对本段参考音频、授权与编译范围…</span>
      </div>

      <template v-else-if="props.state.plan && !props.state.plan.ok">
        <div class="trial-dialog__blocked" role="alert">
          <strong>当前无法发起本段试制</strong>
          <ul>
            <li v-for="(item, idx) in props.state.plan.issues" :key="idx">{{ item }}</li>
          </ul>
          <small>以上问题均在本地提前拦截，未上传任何参考音频，也未产生费用。</small>
        </div>
      </template>

      <template v-else-if="props.state.plan && props.state.plan.ok">
        <div class="trial-dialog__summary">
          <strong>
            第 {{ props.state.plan.segmentNumber }} 段 · 第 {{ props.state.plan.firstPosition }}–{{
              props.state.plan.lastPosition
            }}
            句（{{ props.state.plan.lineCount === 1 ? '独录 1 句' : `${props.state.plan.lineCount} 句连录` }}）
          </strong>
          <p v-if="props.state.plan.sceneSound">随段场景声音：{{ props.state.plan.sceneSound }}</p>
          <p v-else>随段声场：纯净干声（不含环境音、拟音与配乐）</p>
          <p class="u-tabular">
            合成引擎：{{ props.state.plan.model }} · 百炼业务空间 {{ props.state.plan.workspaceId }}
          </p>
        </div>

        <div class="trial-dialog__refs">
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
          <p v-if="props.state.plan.reused">
            本段已有与当前台词、演法和音色完全一致的试制录音，可直接复用回听，无需再次付费。
          </p>
          <template v-else>
            <p>
              计费披露：本次仅向阿里云百炼发起 <strong>1 次</strong>单段试制请求（不录制其他段）。千问 Next
              实际金额以百炼平台实时账单为准，本地不虚构估价。
            </p>
            <small class="u-tabular">
              报价有效至 {{ formatExpiry(props.state.plan.expiresAtMs) }}；取消不会发起任何云端请求。
            </small>
          </template>
        </div>

        <div v-if="!props.state.plan.reused" class="trial-dialog__consents">
          <label>
            <input v-model="consentToUpload" type="checkbox" :disabled="props.state.submitting" />
            <span>我已确认上述参考干声具备合法使用与上传至百炼千问合成的授权</span>
          </label>
          <label>
            <input v-model="approveCost" type="checkbox" :disabled="props.state.submitting" />
            <span>我确认仅对本段发起 1 次百炼千问付费试制</span>
          </label>
        </div>

        <p v-if="props.state.error" class="trial-dialog__error" role="alert">{{ props.state.error }}</p>
      </template>

      <p v-else-if="props.state.error" class="trial-dialog__error" role="alert">{{ props.state.error }}</p>
    </div>

    <template #footer>
      <template v-if="props.state.plan && !props.state.plan.ok">
        <base-button v-if="props.state.plan.code === 'CONFIG'" variant="primary" @click="emits('open-settings')">
          前往配置语音服务
        </base-button>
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
        <base-button @click="emits('cancel')">关闭</base-button>
      </template>

      <template v-else-if="props.state.plan && props.state.plan.ok">
        <base-button :disabled="props.state.submitting" @click="emits('cancel')">取消</base-button>
        <base-button
          v-if="props.state.plan.reused"
          variant="secondary"
          :disabled="props.state.submitting"
          @click="emits('refresh')"
        >
          仍要重新录制新候选
        </base-button>
        <base-button
          v-if="props.state.plan.reused"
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
            确认试制本段
          </base-button>
        </template>
      </template>

      <base-button v-else @click="emits('cancel')">关闭</base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import type { StudioTrialState } from '@/types';

interface Props {
  state: StudioTrialState;
}

interface Emits {
  cancel: [];
  confirm: [approveCost: boolean, consentToUpload: boolean];
  refresh: [];
  'play-reused': [];
  'open-settings': [];
  'open-cast': [];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();

const approveCost = ref(false);
const consentToUpload = ref(false);

const isExpired = computed<boolean>(() => {
  const plan = props.state.plan;
  return Boolean(plan && plan.ok && !plan.reused && Date.now() >= plan.expiresAtMs);
});

const canSubmit = computed<boolean>(
  () =>
    Boolean(props.state.plan?.ok && !props.state.plan.reused) &&
    approveCost.value &&
    consentToUpload.value &&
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
.trial-dialog {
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
