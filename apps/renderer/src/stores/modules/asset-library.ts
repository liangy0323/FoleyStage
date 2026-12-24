import { getAssetLibraryService } from '@/services';
import type {
  AssetLibraryItem,
  AssetLibraryTab,
  AudioPlayerTrack,
  BgmAssetItem,
  ImportBgmInput,
  ImportSfxInput,
  SfxAssetItem,
} from '@/types';

import { useWorkbenchStore } from './workbench';

const revokeBlobUrl = (url?: string): void => {
  if (url?.startsWith('blob:')) {
    URL.revokeObjectURL(url);
  }
};

/**
 * 素材库状态仓库：管理音效与背景音乐的本地目录、导入与千问生成，
 * 并将 BGM 与音效数量实时同步到工作台概况。
 */
export const useAssetLibraryStore = defineStore('asset-library', () => {
  const workbenchStore = useWorkbenchStore();

  const sfxItems = ref<SfxAssetItem[]>([]);
  const bgmItems = ref<BgmAssetItem[]>([]);
  const packAvailable = ref(true);
  const ready = ref(false);
  const loadFailed = ref(false);
  let loadSeq = 0;

  const syncWorkbenchAssets = (): void => {
    workbenchStore.syncAssetCounts({
      bgmCount: bgmItems.value.length,
      sfxCount: sfxItems.value.length,
    });
  };

  const loadCatalog = async (): Promise<void> => {
    const seq = ++loadSeq;
    loadFailed.value = false;
    try {
      const snapshot = await getAssetLibraryService().fetchCatalog();
      if (seq !== loadSeq) return;
      packAvailable.value = snapshot.packAvailable !== false;
      sfxItems.value = snapshot.sfxItems;
      bgmItems.value = snapshot.bgmItems;
      ready.value = true;
      syncWorkbenchAssets();
    } catch {
      if (seq !== loadSeq) return;
      loadFailed.value = true;
    }
  };

  const ensureLoaded = async (): Promise<void> => {
    if (ready.value) return;
    await loadCatalog();
  };

  const loadNextPage = async (tab: AssetLibraryTab, nextOffset: number): Promise<void> => {
    await getAssetLibraryService().loadNextPage(tab, nextOffset);
  };

  const importSfxAsset = async (input: ImportSfxInput, file?: File): Promise<SfxAssetItem> => {
    await ensureLoaded();
    const created = await getAssetLibraryService().importSfxAsset(input, file);
    sfxItems.value.unshift(created);
    syncWorkbenchAssets();
    return created;
  };

  const importBgmAsset = async (input: ImportBgmInput, file?: File): Promise<BgmAssetItem> => {
    await ensureLoaded();
    const created = await getAssetLibraryService().importBgmAsset(input, file);
    bgmItems.value.unshift(created);
    syncWorkbenchAssets();
    return created;
  };

  const removeAssets = async (kind: AssetLibraryTab, ids: readonly string[]): Promise<string[]> => {
    await ensureLoaded();
    const requested = new Set(ids);
    const list = kind === 'sfx' ? sfxItems.value : bgmItems.value;
    const targets = list.filter((item) => requested.has(item.id));
    if (!targets.length) return [];

    const removed = await getAssetLibraryService().removeAssets(
      kind,
      targets.map((item) => item.id)
    );
    const removedSet = new Set(removed);

    for (const item of targets) {
      if (removedSet.has(item.id)) {
        revokeBlobUrl(item.audioUrl);
      }
    }

    if (kind === 'sfx') {
      sfxItems.value = sfxItems.value.filter((item) => !removedSet.has(item.id));
    } else {
      bgmItems.value = bgmItems.value.filter((item) => !removedSet.has(item.id));
    }

    syncWorkbenchAssets();
    return removed;
  };

  const resolveAudioUrl = (item: AssetLibraryItem): string | undefined =>
    getAssetLibraryService().resolvePlayableAudioUrl(item);

  const toSfxPlayerTrack = (item: SfxAssetItem): AudioPlayerTrack => ({
    id: `asset-sfx-${item.id}`,
    title: item.name,
    subtitle: `${item.category} · ${item.loop ? '循环音效' : '单次音效'} · ${item.format}`,
    badge: item.source === 'builtin' ? '内置音效' : item.source === 'qwen' ? '千问生成' : '外部导入',
    duration: Math.max(0.5, item.durationSec),
    audioUrl: resolveAudioUrl(item),
  });

  const toBgmPlayerTrack = (item: BgmAssetItem): AudioPlayerTrack => ({
    id: `asset-bgm-${item.id}`,
    title: item.name,
    subtitle: `${item.mood} · ${item.sceneHint}`,
    badge: item.source === 'builtin' ? '内置配乐' : '外部导入',
    duration: Math.max(1, item.durationSec),
    audioUrl: resolveAudioUrl(item),
  });

  const resetStore = (): void => {
    loadSeq += 1;
    for (const item of sfxItems.value) revokeBlobUrl(item.audioUrl);
    for (const item of bgmItems.value) revokeBlobUrl(item.audioUrl);
    sfxItems.value = [];
    bgmItems.value = [];
    ready.value = false;
    loadFailed.value = false;
  };

  return {
    sfxItems,
    bgmItems,
    packAvailable,
    ready,
    loadFailed,
    loadCatalog,
    ensureLoaded,
    loadNextPage,
    importSfxAsset,
    importBgmAsset,
    removeAssets,
    toSfxPlayerTrack,
    toBgmPlayerTrack,
    resetStore,
  };
});
