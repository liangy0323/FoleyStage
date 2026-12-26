<template>
  <base-page>
    <template #header>
      <base-page-header title="角色与音色" :meta="props.title" back-label="返回上一步" @back="emits('back')" />
    </template>

    <main class="role-review">
      <header>
        <div>
          <h2>
            配音阵容 <small class="u-tabular">{{ candidates.length + 1 }}</small>
          </h2>
          <p>根据{{ props.scope }}提取角色，每集最多参考开头 4,000 字。</p>
        </div>
        <div class="role-review__header-actions">
          <base-button v-if="extractStatus === 'error'" size="sm" variant="secondary" @click="runExtract">
            <base-icon icon="RefreshCw" :size="14" aria-hidden="true" />重新提取
          </base-button>
          <base-button size="sm" :disabled="props.submitting" @click="handleOpenAdd">
            <base-icon icon="UserPlus" :size="15" aria-hidden="true" />添加角色
          </base-button>
        </div>
      </header>

      <div v-if="extractStatus === 'loading'" class="role-review__banner" role="status">
        <base-loading :size="16" />
        <task-time :key="castOp" :task-id="castOp" fallback="正在检查原稿片段" />
      </div>

      <div v-else-if="extractStatus === 'config'" class="role-review__banner role-review__banner--warn" role="status">
        <base-icon icon="CircleAlert" :size="16" aria-hidden="true" />
        <span>{{ extractMessage }}</span>
        <base-button size="xs" variant="secondary" @click="appStore.openSettings('models')">去配置模型</base-button>
        <base-button size="xs" variant="ghost" @click="runExtract">重新检测</base-button>
      </div>

      <div v-else-if="extractStatus === 'error'" class="role-review__banner role-review__banner--warn" role="alert">
        <base-icon icon="CircleAlert" :size="16" aria-hidden="true" />
        <span>{{ extractMessage }}</span>
        <base-button size="xs" variant="secondary" @click="runExtract">重试提取</base-button>
      </div>

      <section class="role-review__grid">
        <role-card
          :engine="props.engine"
          :role="narrator"
          :portrait="portraits.get(narrator.id)"
          :selected="true"
          :busy="props.submitting"
          review
          @edit="handleOpenEdit(narrator)"
          @voice="voicesDialog?.open(narrator, $event)"
        />
        <role-card
          v-for="item in candidates"
          :key="item.role.id"
          :engine="props.engine"
          v-model:selected="item.selected"
          :role="item.role"
          :portrait="portraits.get(item.role.id)"
          :evidence="item.evidence"
          :busy="props.submitting"
          review
          @edit="handleOpenEdit(item.role)"
          @voice="voicesDialog?.open(item.role, $event)"
        />
      </section>

      <p class="role-review__note">
        <base-icon icon="Info" :size="15" aria-hidden="true" />
        {{
          candidates.length
            ? '旁白独立保留，只添加勾选的角色。'
            : extractStatus === 'loading'
              ? '旁白独立保留，也可先手动添加角色或选择音色。'
              : '暂未识别到新角色，可以手动添加。'
        }}没有选好音色也可以继续，稍后在角色管理中补充。
      </p>

      <voice-dialogs
        ref="voicesDialog"
        :engine="props.engine"
        :work-id="props.workId || ''"
        :review="{ outline: props.outlineMd || opening, excerpt: props.excerpts[0] || props.excerpt || '' }"
        :title="props.title"
        @bind="handleBindVoice"
      />
    </main>

    <template #footer>
      <footer class="role-review__footer">
        <base-button variant="ghost" :disabled="props.submitting" @click="emits('back')">
          <base-icon icon="ArrowLeft" :size="14" aria-hidden="true" />上一步
        </base-button>
        <span class="u-tabular">
          已选 {{ selectedRoles.length }} 位角色 ·
          {{ selectedRoles.filter((role) => Boolean(role.voiceId)).length }} 位已选声
        </span>
        <base-button v-if="!props.retry" :disabled="props.submitting" @click="emits('confirm', [], opening)"
          >跳过本步</base-button
        >
        <base-button variant="primary" :loading="props.submitting" @click="handleConfirm">
          {{ props.action }}
        </base-button>
      </footer>
    </template>

    <base-dialog
      :model-value="Boolean(edit)"
      :title="edit?.roleType === 'narrator' ? '编辑本剧旁白' : isNewRole ? '添加角色' : '编辑角色'"
      :width="460"
      align-center
      @update:model-value="!$event && (edit = null)"
    >
      <div v-if="edit" class="role-review__form">
        <narrator-fields
          v-if="edit.roleType === 'narrator'"
          v-model:name="edit.name"
          v-model:persona="edit.storyProfile"
          @submit="handleSaveRole"
        />
        <template v-else>
          <label>
            角色名称
            <base-input
              v-model="edit.name"
              maxlength="64"
              aria-label="角色名称"
              placeholder="输入角色名称"
              autofocus
              @keydown.enter.prevent="handleSaveRole"
            />
          </label>
          <base-segmented
            :model-value="edit.roleType"
            :options="roleTypeOptions"
            aria-label="角色定位"
            @update:model-value="handleRoleTypeChange"
          />
          <label>
            性格描述
            <textarea
              v-model="edit.storyProfile"
              rows="4"
              maxlength="500"
              aria-label="性格描述"
              placeholder="描述角色的性格和说话习惯（选填）"
            />
          </label>
        </template>
      </div>
      <template #footer>
        <base-button @click="edit = null">取消</base-button>
        <base-button variant="primary" :disabled="!edit?.name.trim()" @click="handleSaveRole">保存角色</base-button>
      </template>
    </base-dialog>
  </base-page>
</template>

<script setup lang="ts">
import TaskTime from '@/components/business/task-time.vue';
import RoleCard from '@/components/business/role-card/index.vue';
import NarratorFields from '@/components/business/role-card/narrator-fields.vue';
import VoiceDialogs from '@/components/business/role-card/voice-dialogs.vue';
import { toast } from '@/composables';
import { getEpisodesService } from '@/services';
import { useAppStore, useSettingsStore, useVoiceLibraryStore } from '@/stores';
import type { DraftCastCharacter, WorkCharacterSummary, WorkDefaultMode } from '@foleystage/shared';
import type { RoleReviewCandidate, SegmentedOption, VoiceActorOption } from '@/types';
import { rolePortraits } from '@/utils';

interface Props {
  engine?: import('@foleystage/shared').SpeechEngine;
  workId?: string;
  title: string;
  mode: WorkDefaultMode;
  excerpt?: string;
  excerpts?: string[];
  outlineMd?: string;
  existing?: WorkCharacterSummary[];
  scope: string;
  action: string;
  retry?: boolean;
  submitting?: boolean;
}

interface Emits {
  back: [];
  confirm: [cast: DraftCastCharacter[], opening?: string];
}

const props = withDefaults(defineProps<Props>(), {
  workId: '',
  excerpt: '',
  excerpts: () => [],
  outlineMd: '',
  existing: () => [],
  retry: false,
  submitting: false,
});

const emits = defineEmits<Emits>();

const appStore = useAppStore();
const settingsStore = useSettingsStore();
const voiceStore = useVoiceLibraryStore();
const voicesDialog = useTemplateRef<InstanceType<typeof VoiceDialogs>>('voicesDialog');

const existingNarrator = computed(() => props.existing.find((role) => role.roleType === 'narrator'));
const narrator = ref<WorkCharacterSummary>({
  id: 'narrator',
  name: existingNarrator.value?.name || '旁白',
  roleType: 'narrator',
  storyProfile: existingNarrator.value?.storyProfile || '',
  aliases: [...(existingNarrator.value?.aliases ?? [])],
  voiceAdvice: existingNarrator.value?.voiceAdvice,
  gender: existingNarrator.value?.gender ?? null,
  ageBand: existingNarrator.value?.ageBand ?? null,
  avatarUrl: undefined,
  hasCustomAvatar: false,
  voiceId:
    props.engine !== 'ark' && existingNarrator.value?.voiceSource === 'preset'
      ? null
      : (existingNarrator.value?.voiceId ?? null),
  voiceName: existingNarrator.value?.voiceName ?? null,
  voiceSource: existingNarrator.value?.voiceSource ?? null,
});

const candidates = ref<RoleReviewCandidate[]>([]);
const extractStatus = ref<'idle' | 'loading' | 'ready' | 'config' | 'error'>('idle');
const extractMessage = ref('');
const edit = ref<WorkCharacterSummary | null>(null);
let extractSeq = 0;

const roleTypeOptions: readonly SegmentedOption<'unspecified' | 'lead' | 'supporting'>[] = [
  { label: '未指定', value: 'unspecified' },
  { label: '主角', value: 'lead' },
  { label: '配角', value: 'supporting' },
];

const portraits = computed<Map<string, string>>(() =>
  rolePortraits([narrator.value, ...candidates.value.map((item) => item.role)])
);

const selectedRoles = computed<WorkCharacterSummary[]>(() => [
  narrator.value,
  ...candidates.value.filter((item) => item.selected).map((item) => item.role),
]);

const isNewRole = computed<boolean>(
  () => edit.value?.roleType !== 'narrator' && !candidates.value.some((item) => item.role.id === edit.value?.id)
);

const createTempRoleId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `draft-${crypto.randomUUID()}`
    : `draft-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

const castOp = ref('');
const opening = ref('');
const runExtract = async (): Promise<void> => {
  opening.value = '';
  const seq = ++extractSeq;
  castOp.value = crypto.randomUUID();
  extractStatus.value = 'loading';
  extractMessage.value = '';
  try {
    const activeModel = settingsStore.activeModel;
    const sampledExcerpts =
      props.excerpts.length > 0
        ? props.excerpts.slice(0, 3).map((item) => item.slice(0, 4000))
        : props.excerpt
          ? [props.excerpt.slice(0, 4000)]
          : [];
    const result = await getEpisodesService().extractCast({
      operationId: castOp.value,
      workId: props.workId || undefined,
      workTitle: props.title || '未命名作品',
      mode: props.mode,
      excerpt: sampledExcerpts[0],
      excerpts: sampledExcerpts,
      ...(props.outlineMd ? { outlineMd: props.outlineMd } : {}),
      providerId: activeModel?.id,
      model: activeModel?.model,
      effort: activeModel?.effort ?? null,
    });
    if (seq !== extractSeq) return;

    if (!result.ok) {
      extractStatus.value = result.code === 'CONFIG' ? 'config' : 'error';
      extractMessage.value = result.message;
      return;
    }

    opening.value = result.openingOutline || '';
    if (!narrator.value.voiceId && result.narrator) {
      narrator.value.voiceAdvice ??= result.narrator.voiceAdvice;
      narrator.value.gender ??= result.narrator.gender ?? null;
      narrator.value.ageBand ??= result.narrator.ageBand ?? null;
    }
    if (!narrator.value.storyProfile.trim() && result.narratorStyle) {
      narrator.value = { ...narrator.value, storyProfile: result.narratorStyle };
    }

    const existingNames = new Set([...props.existing.map((c) => c.name), ...candidates.value.map((c) => c.role.name)]);
    const extracted: RoleReviewCandidate[] = [];
    for (const item of result.candidates) {
      if (existingNames.has(item.name)) continue;
      existingNames.add(item.name);
      extracted.push({
        selected: true,
        evidence: item.evidence,
        role: {
          id: createTempRoleId(),
          name: item.name,
          roleType: item.roleType,
          storyProfile: item.storyProfile,
          voiceAdvice: item.voiceAdvice,
          evidence: item.evidence,
          aliases: item.aliases,
          gender: item.gender,
          ageBand: item.ageBand,
          avatarUrl: undefined,
          hasCustomAvatar: false,
          voiceId: null,
          voiceName: null,
          voiceSource: null,
        },
      });
    }
    candidates.value = [...candidates.value, ...extracted];
    extractStatus.value = 'ready';
  } catch {
    if (seq !== extractSeq) return;
    extractStatus.value = 'error';
    extractMessage.value = '提取角色失败，可以重试或直接手动添加角色。';
  }
};

const handleOpenAdd = (): void => {
  edit.value = {
    id: createTempRoleId(),
    name: '',
    roleType: 'unspecified',
    storyProfile: '',
    aliases: [],
    gender: null,
    ageBand: null,
    avatarUrl: undefined,
    hasCustomAvatar: false,
    voiceId: null,
    voiceName: null,
    voiceSource: null,
  };
};

const handleOpenEdit = (role: WorkCharacterSummary): void => {
  edit.value = { ...role, aliases: [...role.aliases] };
};

const handleRoleTypeChange = (next: 'unspecified' | 'lead' | 'supporting' | null): void => {
  if (!edit.value || edit.value.roleType === 'narrator' || !next) return;
  edit.value.roleType = next;
};

const handleSaveRole = (): void => {
  const role = edit.value;
  if (!role || !role.name.trim()) return;
  const trimmedName = role.name.trim();
  const trimmedProfile = role.storyProfile.trim();

  if (role.roleType === 'narrator') {
    narrator.value = { ...role, name: trimmedName, storyProfile: trimmedProfile };
    edit.value = null;
    return;
  }

  if (trimmedName === '旁白') {
    toast.info('「旁白」是全剧自带的角色，请换一个名称');
    return;
  }

  const takenNames = new Set([
    narrator.value.name,
    ...props.existing.flatMap((c) => [c.name, ...c.aliases]),
    ...candidates.value.filter((item) => item.role.id !== role.id).map((item) => item.role.name),
  ]);
  if (takenNames.has(trimmedName)) {
    toast.info('已有同名角色或别称，请换一个名称');
    return;
  }

  const normalized: WorkCharacterSummary = { ...role, name: trimmedName, storyProfile: trimmedProfile };
  const existingItem = candidates.value.find((item) => item.role.id === role.id);
  if (existingItem) {
    existingItem.role = normalized;
    existingItem.selected = true;
  } else {
    candidates.value.unshift({ role: normalized, evidence: '', selected: true });
  }
  edit.value = null;
};

const handleBindVoice = (characterId: string, voice: VoiceActorOption): void => {
  if (characterId === 'narrator') {
    narrator.value = {
      ...narrator.value,
      voiceId: voice.id,
      voiceName: voice.label,
      voiceSource: voice.source,
    };
    return;
  }
  const item = candidates.value.find((row) => row.role.id === characterId);
  if (!item) return;
  item.role = {
    ...item.role,
    voiceId: voice.id,
    voiceName: voice.label,
    voiceSource: voice.source,
  };
  item.selected = true;
};

const handleConfirm = (): void => {
  const draftCast: DraftCastCharacter[] = selectedRoles.value.map((role) => {
    const evidence = candidates.value.find((item) => item.role.id === role.id)?.evidence?.trim();
    const aliases = Array.from(role.aliases ?? [], (alias) => String(alias).trim()).filter(Boolean);
    return {
      ...(role.id.startsWith('draft-') ? {} : { id: role.id }),
      name: role.name,
      roleType: role.roleType,
      storyProfile: role.storyProfile,
      ...(role.voiceAdvice ? { voiceAdvice: { ...role.voiceAdvice } } : {}),
      ...(aliases.length ? { aliases } : {}),
      gender: role.gender ?? null,
      ageBand: role.ageBand ?? null,
      voiceId: role.voiceId ?? null,
      ...(evidence ? { evidence } : {}),
    };
  });
  emits('confirm', draftCast, opening.value);
};

// 用户从设置页配好模型返回后，若之前因缺少配置停住，自动重新提取
watch(
  () => appStore.isSettingsOpen,
  (isOpen, wasOpen) => {
    if (wasOpen && !isOpen && extractStatus.value === 'config' && settingsStore.activeModel?.configured) {
      void runExtract();
    }
  }
);

onMounted(() => {
  void voiceStore.ensureLoaded();
  void runExtract();
});

onBeforeUnmount(() => {
  extractSeq += 1;
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
