<template>
  <base-dialog
    v-model="isOpen"
    :title="
      currentVoice?.source === 'preset' ? '内置声音详情' : canEdit ? '编辑音色资料' : currentVoice?.label || '音色详情'
    "
    :width="580"
    align-center
  >
    <div v-if="currentVoice" class="voice-detail">
      <div v-if="canEdit && currentVoice.source !== 'preset'" class="voice-detail__fields">
        <div class="voice-detail__field">
          <label class="voice-detail__label" for="voice-detail-name">音色名称</label>
          <base-input
            id="voice-detail-name"
            v-model="draftLabel"
            :maxlength="128"
            clearable
            placeholder="输入便于识别的音色名称"
            @keydown.enter.prevent="handleSave"
          />
        </div>

        <div class="voice-detail__pair">
          <div class="voice-detail__field">
            <span class="voice-detail__label">声线性别</span>
            <base-select v-model="draftGender" :options="genderOptions" aria-label="声线性别" />
          </div>
          <div class="voice-detail__field">
            <span class="voice-detail__label">年龄段</span>
            <base-select v-model="draftAgeGroup" :options="ageGroupOptions" aria-label="声线年龄段" />
          </div>
        </div>

        <div class="voice-detail__field">
          <label class="voice-detail__label" for="voice-detail-style">风格与适用角色</label>
          <base-input
            id="voice-detail-style"
            v-model="draftStyle"
            :maxlength="500"
            clearable
            placeholder="例如：冷峻克制、尾音带气息感"
          />
        </div>
      </div>

      <section class="voice-detail__card" aria-label="音色档案">
        <div class="voice-detail__card-head">
          <strong>{{ currentVoice.source === 'preset' ? currentVoice.label : '音色档案' }}</strong>
        </div>
        <dl class="voice-detail__grid u-tabular">
          <template v-if="currentVoice.workspaceId"
            ><dt>百炼空间</dt>
            <dd>
              {{ currentVoice.workspaceId
              }}<span v-if="settings.speech.workspaceId !== currentVoice.workspaceId">
                · 仅可本地回听，合成前请切回此业务空间</span
              >
            </dd></template
          >
          <dt>音色 ID</dt>
          <dd class="voice-detail__id-cell">
            <span :title="remoteId">{{ remoteId }}</span>
            <base-button v-if="remoteId" variant="ghost" size="xs" @click="handleCopyRemoteId">
              <base-icon icon="Copy" :size="13" aria-hidden="true" />复制
            </base-button>
          </dd>

          <template v-if="currentVoice.source === 'preset'">
            <dt>声线</dt>
            <dd>{{ formatVoiceAgeGroup(currentVoice.ageGroup) }}{{ formatVoiceGender(currentVoice.gender) }} · 中文</dd>
            <dt>音色说明</dt>
            <dd>{{ currentVoice.style }}</dd>
          </template>
          <template v-if="currentVoice.designMeta">
            <dt>声音描述</dt>
            <dd>{{ currentVoice.designMeta.prompt }}</dd>
          </template>
          <template v-if="meta">
            <dt>试镜台词</dt>
            <dd>{{ meta.previewText }}</dd>
          </template>
          <template v-if="currentVoice.cloneMeta">
            <dt>参考干声</dt>
            <dd>
              {{ currentVoice.cloneMeta.sourceAudioName }} ·
              {{ formatAudioDuration(currentVoice.cloneMeta.sourceDurationSec) }} ·
              {{ formatFileSize(currentVoice.cloneMeta.sourceSizeBytes) }}
            </dd>

            <dt>音频预处理</dt>
            <dd>{{ currentVoice.cloneMeta.needVolumeNormalization ? '音量归一化' : '保留原音量' }}</dd>

            <dt v-if="currentVoice.cloneMeta.sourceAudioPath">工作区路径</dt>
            <dd
              v-if="currentVoice.cloneMeta.sourceAudioPath"
              class="voice-detail__path"
              :title="currentVoice.cloneMeta.sourceAudioPath"
            >
              {{ currentVoice.cloneMeta.sourceAudioPath }}
            </dd>
          </template>
          <dt>剧目绑定</dt>
          <dd>
            <div v-if="bindings.length" class="voice-detail__bindings">
              <button
                v-for="item in bindings"
                :key="`${item.dramaId}-${item.characterId}`"
                type="button"
                class="voice-detail__binding-link"
                @click="handleOpenDrama(item.dramaId)"
              >
                《{{ item.dramaTitle }}》· {{ item.characterName }}
                <base-icon icon="ArrowUpRight" :size="12" aria-hidden="true" />
              </button>
            </div>
            <span v-else class="voice-detail__muted">尚未绑定到任何有声剧角色</span>
          </dd>
        </dl>
      </section>
    </div>

    <template #footer="{ close }">
      <base-button v-if="!canEdit || currentVoice?.source === 'preset'" variant="secondary" @click="close"
        >关闭</base-button
      >
      <div v-else class="voice-detail__actions">
        <base-button variant="secondary" @click="close">取消</base-button>
        <base-button variant="primary" :disabled="!draftLabel.trim()" :loading="saving" @click="handleSave"
          >保存修改</base-button
        >
      </div>
    </template>
  </base-dialog>
</template>

<script setup lang="ts">
import { toast } from '@/composables';
import { getVoiceLibraryService } from '@/services';
import { useSettingsStore, useVoiceLibraryStore } from '@/stores';
import type { CharacterAgeGroup, CharacterGender, VoiceActorOption } from '@/types';
import {
  formatAudioDuration,
  formatFileSize,
  formatVoiceAgeGroup,
  formatVoiceGender,
  voiceAgeOptions as ageGroupOptions,
  voiceGenderOptions as genderOptions,
} from '@/utils';

const isOpen = defineModel<boolean>({ default: false });

/**
 * 父组件传入的目标音色
 */
interface Props {
  /**
   * 当前查看或编辑的音色条目
   */
  voice?: VoiceActorOption;
}

const props = defineProps<Props>();
const canEdit = !getVoiceLibraryService().readOnlyProfiles;

const router = useRouter();
const settings = useSettingsStore();
const voiceStore = useVoiceLibraryStore();

const currentVoice = computed<VoiceActorOption | undefined>(() =>
  props.voice ? (voiceStore.getVoiceById(props.voice.id) ?? props.voice) : undefined
);
const meta = computed(() => currentVoice.value?.cloneMeta ?? currentVoice.value?.designMeta);
const remoteId = computed(() => meta.value?.remoteVoiceId ?? currentVoice.value?.remoteVoiceId);
const bindings = computed(() => (currentVoice.value ? voiceStore.getVoiceBindings(currentVoice.value.id) : []));

const draftLabel = ref('');
const draftGender = ref<CharacterGender>('male');
const draftAgeGroup = ref<CharacterAgeGroup>('young');
const draftStyle = ref('');

const syncDraft = (): void => {
  if (!currentVoice.value) return;
  draftLabel.value = currentVoice.value.label;
  draftGender.value = currentVoice.value.gender;
  draftAgeGroup.value = currentVoice.value.ageGroup ?? 'young';
  draftStyle.value = currentVoice.value.style;
};

watch([isOpen, () => props.voice?.id], ([open]) => {
  if (open) syncDraft();
});

const handleCopyRemoteId = async (): Promise<void> => {
  if (!remoteId.value) return;
  try {
    await navigator.clipboard.writeText(remoteId.value);
    toast.success(`已复制 Voice ID：${remoteId.value}`);
  } catch {
    toast.info(`Voice ID：${remoteId.value}`);
  }
};

const handleOpenDrama = (dramaId: string): void => {
  isOpen.value = false;
  void router.push({ name: 'drama-detail', params: { dramaId } });
};

const saving = ref(false);
const handleSave = async (): Promise<void> => {
  if (saving.value || !currentVoice.value || currentVoice.value.source === 'preset' || !draftLabel.value.trim()) return;
  saving.value = true;
  const id = currentVoice.value.id;
  try {
    const updated = await voiceStore.updateVoiceProfile(id, {
      label: draftLabel.value.trim(),
      gender: draftGender.value,
      ageGroup: draftAgeGroup.value,
      style: draftStyle.value.trim(),
    });
    if (!updated || currentVoice.value?.id !== id) return;
    isOpen.value = false;
    toast.success('已保存音色资料');
  } catch {
    toast.error('资料保存失败，请检查名称和风格后重试。');
  } finally {
    saving.value = false;
  }
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
