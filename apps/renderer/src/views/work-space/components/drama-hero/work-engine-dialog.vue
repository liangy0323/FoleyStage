<template>
  <base-dialog
    :model-value="!app.isSettingsOpen"
    :title="locked ? '复制作品并重新选声' : '更改配音引擎'"
    :width="780"
    align-center
    :show-close="!saving"
    :close-on-click-modal="!saving"
    :close-on-press-escape="!saving"
    @update:model-value="handleClose"
  >
    <div class="work-engine">
      <p v-if="locked">
        本剧已生成配音，引擎已锁定。副本保留原稿、档案、角色和导演意图，不继承音色绑定、录音、成片、账单和付费授权。原作品保持不变。
      </p>
      <speech-engine-picker v-model="selected" :disabled="saving" />
      <template v-if="!locked && selected !== work.speechEngine">
        <p v-if="bound.length">将解除 {{ bound.length }} 位角色的音色绑定，请重新选声。音色库中的原音色保留。</p>
        <strong v-if="bound.length">{{ bound.map((role) => role.name).join('、') }}</strong>
        <p>原稿和档案保留。旧制作方案失效，需按新引擎重新检查分段和费用。</p>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <base-button :disabled="saving" @click="handleClose">取消</base-button>
      <base-button
        variant="primary"
        :loading="saving"
        :disabled="!selected || (!locked && selected === work.speechEngine)"
        @click="handleSave"
      >
        {{ locked ? '复制作品并重新选声' : bound.length ? '确认解绑并更换' : '确认更换' }}
      </base-button>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import type { SpeechEngine, WorkDetail } from '@foleystage/shared';
import SpeechEnginePicker from '@/components/business/speech-engine-picker/index.vue';
import { getWorksService, extractWorkErrorMessage } from '@/services';
import { useAppStore, useWorkbenchStore } from '@/stores';
import { toast } from '@/composables';

interface Props {
  /** 显示当前作品的录制状态与角色绑定。 */
  work: WorkDetail;
}

interface Emits {
  close: [];
  updated: [detail: WorkDetail];
}

const props = defineProps<Props>();
const emits = defineEmits<Emits>();
const app = useAppStore();
const store = useWorkbenchStore();
const router = useRouter();
const locked = props.work.speechEngineLocked;
const selected = ref<SpeechEngine | null>(locked ? null : props.work.speechEngine);
const bound = computed(() =>
  props.work.characters.flatMap(({ id, name, voiceId }) => (voiceId ? [{ characterId: id, name, voiceId }] : []))
);
const saving = ref(false);
const error = ref('');
const handleClose = (): void => {
  if (!saving.value) emits('close');
};
const handleSave = async (): Promise<void> => {
  const engine = selected.value;
  const { id: workId, speechEngine: from } = props.work;
  if (!engine || saving.value || (!locked && engine === from)) return;
  saving.value = true;
  error.value = '';
  let detail: WorkDetail;
  try {
    detail = await getWorksService().configureEngine(
      locked
        ? { action: 'copy', workId, engine }
        : {
            action: 'change',
            workId,
            from,
            engine,
            bindings: bound.value.map(({ characterId, voiceId }) => ({ characterId, voiceId })),
          }
    );
  } catch (reason) {
    error.value = extractWorkErrorMessage(reason, '保存失败，请重试。');
    return;
  } finally {
    saving.value = false;
  }
  if (!locked) emits('updated', detail);
  emits('close');
  toast.success(locked ? '已创建副本，请重新选声' : '配音引擎已更换');
  if (locked) await router.push({ name: 'drama-detail', params: { dramaId: detail.id } });
  await store.syncAfterEpisodeChange(true, false);
};
</script>

<style lang="scss" scoped>
.work-engine {
  display: grid;
  gap: 12px;
  line-height: 1.6;
  color: var(--text-secondary);

  strong {
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }

  [role='alert'] {
    color: var(--color-danger);
  }
}
</style>
