<template>
  <section class="work-cast" aria-label="本剧角色与音色">
    <div class="work-cast__head">
      <p>本剧各集沿用这里的角色和音色。换声只用于后续录制。</p>
      <base-button size="sm" :disabled="isMutating" @click="handleOpenAdd">
        <base-icon icon="UserPlus" :size="15" aria-hidden="true" />添加角色
      </base-button>
    </div>

    <div class="work-cast__grid">
      <role-card
        v-for="role in props.work.characters"
        :key="role.id"
        :engine="props.work.speechEngine"
        class="work-cast__role"
        :role="role"
        :portrait="portraits.get(role.id)"
        :busy="isMutating"
        @edit="handleOpenEdit(role)"
        @voice="voicesDialog?.open(role, $event)"
      />
    </div>

    <voice-dialogs
      ref="voicesDialog"
      :engine="props.work.speechEngine"
      :work-id="props.work.id"
      :title="props.work.title"
      @bind="handleBindVoice"
    />

    <base-dialog
      :model-value="Boolean(draft)"
      :title="dialogTitle"
      :width="460"
      align-center
      :show-close="!isSaving && !isDeleting"
      :close-on-click-modal="!isSaving && !isDeleting"
      :close-on-press-escape="!isSaving && !isDeleting"
      @update:model-value="handleCloseEditor"
    >
      <div v-if="draft" class="work-cast__form">
        <narrator-fields
          v-if="draft.roleType === 'narrator'"
          v-model:name="draft.name"
          v-model:persona="draft.storyProfile"
          :disabled="isSaving"
          @submit="handleSaveCharacter"
        />
        <label v-else>
          姓名
          <base-input
            v-model="draft.name"
            maxlength="64"
            :disabled="isSaving"
            aria-label="姓名"
            placeholder="输入角色名"
            autofocus
            @keydown.enter.prevent="handleSaveCharacter"
          />
        </label>

        <base-segmented
          v-if="draft.roleType !== 'narrator'"
          :model-value="draft.roleType"
          :options="roleTypeOptions"
          :disabled="isSaving"
          aria-label="角色定位"
          @update:model-value="handleRoleTypeChange"
        />

        <label>
          别称
          <base-input
            v-model="draft.aliasesText"
            maxlength="300"
            :disabled="isSaving"
            aria-label="别称"
            placeholder="多个称呼用逗号隔开"
          />
        </label>

        <label v-if="draft.roleType !== 'narrator'">
          性格描述
          <base-input
            v-model="draft.storyProfile"
            maxlength="500"
            :disabled="isSaving"
            aria-label="性格描述"
            placeholder="例如，冷静理性，熟人面前有点幽默"
          />
        </label>

        <div v-if="draft.roleType !== 'narrator'" class="work-cast__head">
          <input
            ref="avatarInput"
            type="file"
            hidden
            accept="image/png,image/jpeg,image/webp"
            aria-label="选择角色头像"
            @change="handleSelectAvatar"
          />
          <base-poster
            class="work-cast__avatar"
            :src="draft.avatarPreviewUrl || undefined"
            :fallback="projectAvatar(draft.name || draft.id || 'role')"
            alt="角色头像"
          />
          <base-button size="sm" :disabled="isSaving" :loading="isCoverLoading" @click="avatarInput?.click()">
            {{ draft.avatarPreviewUrl ? '更换头像' : '上传头像' }}
          </base-button>
          <base-button
            v-if="draft.avatarPreviewUrl"
            size="sm"
            variant="ghost"
            :disabled="isSaving"
            @click="handleRemoveAvatar"
          >
            移除
          </base-button>
        </div>

        <p v-if="formError" class="work-cast__error" role="alert">{{ formError }}</p>
      </div>

      <template #footer>
        <div class="work-cast__footer">
          <base-button
            v-if="draft?.id && draft.roleType !== 'narrator'"
            variant="ghost"
            class="work-cast__delete"
            :disabled="isSaving"
            :loading="isDeleting"
            @click="handleDeleteCharacter"
          >
            删除角色
          </base-button>
          <div class="work-cast__footer-actions">
            <base-button :disabled="isSaving || isDeleting" @click="handleCloseEditor(false)">取消</base-button>
            <base-button
              variant="primary"
              :loading="isSaving"
              :disabled="!draft?.name.trim() || isCoverLoading || isDeleting"
              @click="handleSaveCharacter"
            >
              保存角色
            </base-button>
          </div>
        </div>
      </template>
    </base-dialog>
  </section>
</template>

<script setup lang="ts">
import RoleCard from '@/components/business/role-card/index.vue';
import NarratorFields from '@/components/business/role-card/narrator-fields.vue';
import VoiceDialogs from '@/components/business/role-card/voice-dialogs.vue';
import { confirmDialog, toast, useCoverImage } from '@/composables';
import { extractWorkErrorMessage } from '@/services';
import { useVoiceLibraryStore, useWorkbenchStore } from '@/stores';
import type { WorkCharacterSummary, WorkDetail } from '@foleystage/shared';
import type { CharacterDraft, SegmentedOption, VoiceActorOption } from '@/types';
import { encodeSquareCoverPng, projectAvatar, rolePortraits } from '@/utils';

/**
 * 角色管理面板入参
 */
interface Props {
  /**
   * 当前打开的作品完整资料
   */
  work: WorkDetail;
}

const props = defineProps<Props>();

/**
 * 角色或音色绑定保存后的向上通知
 */
interface Emits {
  /**
   * 返回最新持久化后的作品详情
   */
  updated: [work: WorkDetail];
}

const emits = defineEmits<Emits>();

const workbenchStore = useWorkbenchStore();
const voiceStore = useVoiceLibraryStore();
const { loadCover, isCoverLoading, cancelCover } = useCoverImage();

const voicesDialog = useTemplateRef<InstanceType<typeof VoiceDialogs>>('voicesDialog');
const avatarInput = useTemplateRef<HTMLInputElement>('avatarInput');

const draft = ref<CharacterDraft | null>(null);
const formError = ref('');
const isSaving = ref(false);
const isDeleting = ref(false);
const isBinding = ref(false);

const isMutating = computed<boolean>(() => isSaving.value || isDeleting.value || isBinding.value);
const portraits = computed<Map<string, string>>(() => rolePortraits(props.work.characters));

const roleTypeOptions: readonly SegmentedOption<'unspecified' | 'lead' | 'supporting'>[] = [
  { label: '未指定', value: 'unspecified' },
  { label: '主角', value: 'lead' },
  { label: '配角', value: 'supporting' },
];

const dialogTitle = computed<string>(() => {
  if (!draft.value) return '';
  if (draft.value.roleType === 'narrator') return '编辑本剧旁白';
  return draft.value.id ? '编辑角色' : '添加角色';
});

const parseAliases = (text: string): string[] => [
  ...new Set(
    text
      .split(/[，,、]/)
      .map((item) => item.trim())
      .filter(Boolean)
  ),
];

const revokeDraftBlob = (target: CharacterDraft | null): void => {
  if (target?.avatarPreviewUrl.startsWith('blob:')) {
    URL.revokeObjectURL(target.avatarPreviewUrl);
  }
};

const handleCloseEditor = (visible: boolean): void => {
  if (visible || isSaving.value || isDeleting.value) return;
  cancelCover();
  revokeDraftBlob(draft.value);
  draft.value = null;
  formError.value = '';
};

const handleOpenAdd = (): void => {
  revokeDraftBlob(draft.value);
  formError.value = '';
  draft.value = {
    id: undefined,
    name: '',
    roleType: 'unspecified',
    storyProfile: '',
    aliasesText: '',
    avatarPreviewUrl: '',
    avatarDirty: false,
  };
};

const handleOpenEdit = (role: WorkCharacterSummary): void => {
  revokeDraftBlob(draft.value);
  formError.value = '';
  draft.value = {
    id: role.id,
    name: role.name,
    roleType: role.roleType,
    storyProfile: role.storyProfile,
    aliasesText: role.aliases.join('，'),
    avatarPreviewUrl: role.avatarUrl ?? '',
    avatarDirty: false,
  };
};

const handleRoleTypeChange = (next: 'unspecified' | 'lead' | 'supporting' | null): void => {
  if (!draft.value || draft.value.roleType === 'narrator' || !next) return;
  draft.value.roleType = next;
};

const handleSelectAvatar = async (): Promise<void> => {
  const input = avatarInput.value;
  const file = input?.files?.[0];
  const current = draft.value;
  if (!input || !file || !current || current.roleType === 'narrator') return;
  input.value = '';

  const blobUrl = await loadCover(file);
  if (!blobUrl) return;
  if (draft.value !== current) {
    URL.revokeObjectURL(blobUrl);
    return;
  }
  revokeDraftBlob(current);
  current.avatarPreviewUrl = blobUrl;
  current.avatarDirty = true;
};

const handleRemoveAvatar = (): void => {
  if (!draft.value || draft.value.roleType === 'narrator') return;
  cancelCover();
  revokeDraftBlob(draft.value);
  draft.value.avatarPreviewUrl = '';
  draft.value.avatarDirty = true;
};

const handleSaveCharacter = async (): Promise<void> => {
  const current = draft.value;
  if (!current || isSaving.value || isCoverLoading.value) return;

  const trimmedName = current.name.trim();
  if (!trimmedName) {
    formError.value = '请填写角色姓名。';
    return;
  }

  const aliases = parseAliases(current.aliasesText);
  if (current.roleType !== 'narrator' && (trimmedName === '旁白' || aliases.includes('旁白'))) {
    formError.value = '「旁白」是全剧自带的角色，请换一个姓名或别称。';
    return;
  }

  isSaving.value = true;
  formError.value = '';
  try {
    let avatarBytes: Uint8Array | null | undefined;
    if (current.roleType !== 'narrator' && current.avatarDirty) {
      avatarBytes = current.avatarPreviewUrl ? await encodeSquareCoverPng(current.avatarPreviewUrl) : null;
    }

    const updated = await workbenchStore.saveCharacter({
      workId: props.work.id,
      id: current.id,
      name: trimmedName,
      roleType: current.roleType === 'narrator' ? undefined : current.roleType,
      storyProfile: current.storyProfile.trim(),
      aliases,
      avatar: avatarBytes,
    });

    revokeDraftBlob(current);
    draft.value = null;
    emits('updated', updated);
    toast.success(current.id ? '角色信息已保存' : `已添加角色「${trimmedName}」`);
  } catch (error) {
    formError.value = extractWorkErrorMessage(error, '保存角色失败，请重试。');
  } finally {
    isSaving.value = false;
  }
};

const handleDeleteCharacter = async (): Promise<void> => {
  const current = draft.value;
  if (!current?.id || current.roleType === 'narrator' || isDeleting.value) return;

  const confirmed = await confirmDialog({
    type: 'danger',
    title: '删除角色',
    message: `确定删除角色「${current.name.trim() || '未命名角色'}」吗？该操作不会删除全局音色库中的声音。`,
    confirmText: '确认删除',
  });
  if (!confirmed) return;

  isDeleting.value = true;
  formError.value = '';
  try {
    const updated = await workbenchStore.deleteCharacter({
      workId: props.work.id,
      characterId: current.id,
    });
    revokeDraftBlob(current);
    draft.value = null;
    emits('updated', updated);
    toast.success(`已删除角色「${current.name.trim()}」`);
  } catch (error) {
    formError.value = extractWorkErrorMessage(error, '删除角色失败，请重试。');
  } finally {
    isDeleting.value = false;
  }
};

const handleBindVoice = async (characterId: string, voice: VoiceActorOption): Promise<void> => {
  if (isBinding.value) return;
  isBinding.value = true;
  try {
    const updated = await workbenchStore.bindCharacterVoice({
      workId: props.work.id,
      characterId,
      voiceId: voice.id,
    });
    emits('updated', updated);
  } catch (error) {
    if (voiceStore.ready) void voiceStore.loadCatalog();
    toast.error(extractWorkErrorMessage(error, '音色绑定失败，请重试。'));
  } finally {
    isBinding.value = false;
  }
};

onBeforeUnmount(() => {
  cancelCover();
  revokeDraftBlob(draft.value);
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
