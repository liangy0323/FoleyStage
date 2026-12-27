import type { SpeechCandidateCleanupResult } from '@foleystage/shared';
import { getVoiceLibraryService } from '@/services';
import type {
  CreateClonedVoiceInput,
  CreateDesignedVoiceInput,
  UpdateVoiceProfileInput,
  VoiceActorOption,
  VoiceBindingRef,
  VoiceDesignTrialOptions,
  VoiceSource,
  VoiceTrialResult,
} from '@/types';

import { useSettingsStore } from './settings';
import { useWorkbenchStore } from './workbench';

const revokeBlobUrl = (url?: string): void => {
  if (url?.startsWith('blob:')) {
    URL.revokeObjectURL(url);
  }
};

/**
 * 音色设计工坊状态仓库：统一管理我的音色与音色克隆，
 * 并将个人音色总量（设计 + 克隆）实时同步到工作台概况。
 */
export const useVoiceLibraryStore = defineStore('voice-library', () => {
  const workbenchStore = useWorkbenchStore();

  const voices = ref<VoiceActorOption[]>([]);
  const bindingsByVoiceId = ref<Record<string, VoiceBindingRef[]>>({});
  const ready = ref(false);
  const loadFailed = ref(false);
  let loadSeq = 0;

  const personalVoiceCount = computed<number>(() => voices.value.filter((v) => v.source !== 'preset').length);

  const syncWorkbenchVoices = (): void => {
    workbenchStore.syncVoiceCount(personalVoiceCount.value);
  };

  const revokeCatalogBlobUrls = (items: readonly VoiceActorOption[]): void => {
    for (const item of items) {
      revokeBlobUrl(item.designMeta?.coverUrl);
      revokeBlobUrl(item.designMeta?.previewAudioUrl);
      revokeBlobUrl(item.cloneMeta?.coverUrl);
      revokeBlobUrl(item.cloneMeta?.previewAudioUrl);
      revokeBlobUrl(item.previewAudioUrl);
    }
  };

  const loadCatalog = async (): Promise<void> => {
    const seq = ++loadSeq;
    loadFailed.value = false;
    try {
      const snapshot = await getVoiceLibraryService().fetchCatalog();
      if (seq !== loadSeq) return;
      voices.value = snapshot.voices;
      bindingsByVoiceId.value = snapshot.bindings;
      ready.value = true;
      syncWorkbenchVoices();
    } catch {
      if (seq !== loadSeq) return;
      loadFailed.value = true;
    }
  };

  // 设置、音色库和选声弹窗共用一次同步，切页不会打断或重复拉取整个目录。
  const arkSync = shallowRef<Promise<void> | null>(null);
  const arkSyncing = computed(() => !!arkSync.value);
  const arkSyncError = ref('');

  const syncArkCatalog = async (force = false): Promise<void> => {
    if (arkSync.value) return arkSync.value;
    const settings = useSettingsStore();
    const { hasKey, hasAccessKeys, sampleCount, avatarCount } = settings.ark;
    if (!hasKey || !hasAccessKeys) return;
    if (!force && (arkSyncError.value || (sampleCount && avatarCount))) return;

    arkSyncError.value = '';
    arkSync.value = settings
      .syncArkSpeakers()
      .then(async ({ ark }) => {
        // 即使首次本地读取还未结束，也必须刷新，让 loadSeq 淘汰同步前的快照。
        await loadCatalog();
        if (loadFailed.value) arkSyncError.value = '同步完成，但读取本地音色库失败。';
        else if (!ark.avatarCount) arkSyncError.value = '火山暂未返回可用头像，已保留官方试听。';
      })
      .catch((error) => {
        arkSyncError.value = error instanceof Error ? error.message : '同步失败，请检查火山访问密钥和网络。';
      })
      .finally(() => {
        arkSync.value = null;
      });
    return arkSync.value;
  };

  const arkSettingsChanged = (): void => {
    arkSyncError.value = '';
    // 换密钥或删除时主进程已清空索引，先撤掉上一份目录的头像。
    if (!useSettingsStore().ark.catalogCount) void loadCatalog();
    void syncArkCatalog();
  };

  const ensureLoaded = async (): Promise<void> => {
    if (ready.value) return;
    await loadCatalog();
  };

  const loadNextPage = async (source: VoiceSource, nextOffset: number): Promise<void> => {
    await getVoiceLibraryService().loadNextPage(source, nextOffset);
  };

  const getVoiceById = (id: string): VoiceActorOption | undefined => voices.value.find((item) => item.id === id);

  const getVoiceBindings = (id: string): VoiceBindingRef[] => bindingsByVoiceId.value[id] ?? [];

  const ensurePlayableAudioUrl = (voice: VoiceActorOption) => {
    const play = () => getVoiceLibraryService().ensurePlayableAudioUrl(voice);
    if (voice.source === 'preset' && arkSync.value && !useSettingsStore().ark.sampleCount)
      return arkSync.value.then(play);
    return play();
  };

  const generateDesignTrial = async (input: VoiceDesignTrialOptions): Promise<VoiceTrialResult> =>
    getVoiceLibraryService().generateDesignTrial(input);

  const cleanupDesignCandidates = async (jobIds: readonly string[]): Promise<SpeechCandidateCleanupResult> => {
    const cleaner = getVoiceLibraryService().cleanupDesignCandidates;
    if (!cleaner) return { cleanedIds: [], skippedIds: [...jobIds], failures: [] };
    return cleaner(jobIds);
  };

  const createDesignedVoice = async (input: CreateDesignedVoiceInput): Promise<VoiceActorOption> => {
    await ensureLoaded();
    const created = await getVoiceLibraryService().createDesignedVoice(input);
    loadSeq++;
    voices.value = [created, ...voices.value.filter((v) => v.id !== created.id)];
    if (input.linkedNovelId && input.linkedCharacterId && input.linkedCharacterName) {
      bindingsByVoiceId.value[created.id] = [
        {
          dramaId: input.linkedNovelId,
          dramaTitle: input.linkedNovelTitle || '未命名作品',
          characterId: input.linkedCharacterId,
          characterName: input.linkedCharacterName,
        },
      ];
    }
    syncWorkbenchVoices();
    return created;
  };

  const createClonedVoice = async (input: CreateClonedVoiceInput): Promise<VoiceActorOption> => {
    await ensureLoaded();
    const created = await getVoiceLibraryService().createClonedVoice(input);
    loadSeq++;
    voices.value = [created, ...voices.value.filter((v) => v.id !== created.id)];
    syncWorkbenchVoices();
    return created;
  };

  const updateVoiceProfile = async (
    id: string,
    patch: UpdateVoiceProfileInput
  ): Promise<VoiceActorOption | undefined> => {
    const index = voices.value.findIndex((item) => item.id === id);
    if (index < 0 || voices.value[index].source === 'preset') return undefined;

    const previous = voices.value[index];
    const previousCoverUrl = previous.designMeta?.coverUrl ?? previous.cloneMeta?.coverUrl;

    const updated = await getVoiceLibraryService().updateVoiceProfile(id, patch);
    if (!updated) return undefined;

    if ('coverUrl' in patch && previousCoverUrl && previousCoverUrl !== patch.coverUrl) {
      revokeBlobUrl(previousCoverUrl);
    }

    const current = voices.value.findIndex((item) => item.id === id);
    if (current < 0) return undefined;
    voices.value[current] = updated;
    return updated;
  };

  const deletePersonalVoices = async (
    ids: readonly string[]
  ): Promise<{ deletedIds: string[]; failures?: { id: string; message: string }[]; detachedBindingCount: number }> => {
    const requested = new Set(ids);
    const targets = voices.value.filter((item) => item.source !== 'preset' && requested.has(item.id));
    if (!targets.length) {
      return { deletedIds: [], detachedBindingCount: 0 };
    }

    const result = await getVoiceLibraryService().deletePersonalVoices(targets.map((item) => item.id));
    const removedSet = new Set(result.deletedIds);

    for (const item of targets) {
      if (!removedSet.has(item.id)) continue;
      revokeBlobUrl(item.designMeta?.coverUrl);
      revokeBlobUrl(item.designMeta?.previewAudioUrl);
      revokeBlobUrl(item.cloneMeta?.coverUrl);
      revokeBlobUrl(item.cloneMeta?.previewAudioUrl);
      delete bindingsByVoiceId.value[item.id];
    }

    voices.value = voices.value.filter((item) => !removedSet.has(item.id));
    syncWorkbenchVoices();
    return result;
  };

  const resetStore = (): void => {
    loadSeq += 1;
    arkSyncError.value = '';
    revokeCatalogBlobUrls(voices.value);
    voices.value = [];
    bindingsByVoiceId.value = {};
    ready.value = false;
    loadFailed.value = false;
  };

  return {
    voices,
    bindingsByVoiceId,
    ready,
    loadFailed,
    personalVoiceCount,
    loadCatalog,
    arkSyncing,
    arkSyncError,
    syncArkCatalog,
    arkSettingsChanged,
    ensureLoaded,
    loadNextPage,
    getVoiceById,
    getVoiceBindings,
    ensurePlayableAudioUrl,
    generateDesignTrial,
    cleanupDesignCandidates,
    createDesignedVoice,
    createClonedVoice,
    updateVoiceProfile,
    deletePersonalVoices,
    resetStore,
  };
});
