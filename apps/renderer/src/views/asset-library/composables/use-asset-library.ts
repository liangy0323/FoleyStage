import { desktopBridge } from '@/services/modules/desktop';
import type BasePage from '@/components/base/base-page/index.vue';
import { confirmDialog, toast, useAudioPlayer, useLibraryPages } from '@/composables';
import { BGM_MOODS, SFX_CATEGORIES } from '@/services';
import { useAssetLibraryStore } from '@/stores';
import type { AssetLibraryController, AssetLibraryItem, AssetLibraryTab, AssetTabItem, SelectOption } from '@/types';

const BASE_SOURCE_OPTIONS: readonly SelectOption[] = [
  { value: 'all', label: '来源' },
  { value: 'builtin', label: '内置' },
  { value: 'local', label: '外部导入' },
];

const LOOP_OPTIONS: readonly SelectOption[] = [
  { value: 'all', label: '模式' },
  { value: 'loop', label: '循环' },
  { value: 'once', label: '单次' },
];

const formatDescription = (item: AssetLibraryItem): string =>
  'sceneHint' in item
    ? item.sceneHint
    : item.prompt || (item.keywords.length ? `匹配词：${item.keywords.join(' · ')}` : item.fileName || '');

const formatSpec = (item: AssetLibraryItem): string => {
  const seconds = Math.round(item.durationSec);
  const duration =
    'category' in item
      ? `${item.durationSec.toFixed(1)}s`
      : [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
  return [duration, item.format, item.sizeLabel].join(' · ');
};

/**
 * 素材库视图组合逻辑：管理音效与背景音乐双页签、组合筛选、50 条分页与失败重试、
 * 真实本地试听、批量删除及与工作台统计同步。
 */
export const useAssetLibrary = (): AssetLibraryController => {
  const page = useTemplateRef<InstanceType<typeof BasePage>>('page');
  const assetStore = useAssetLibraryStore();
  const player = useAudioPlayer();

  const activeTab = ref<AssetLibraryTab>('sfx');
  const isSfx = computed<boolean>(() => activeTab.value === 'sfx');
  const typeLabel = computed<string>(() => (isSfx.value ? '音效' : '背景音乐'));

  const isReady = computed<boolean>(() => assetStore.ready);
  const loadFailed = computed<boolean>(() => assetStore.loadFailed);

  const tabOptions = computed<readonly AssetTabItem[]>(() => [
    { value: 'sfx', label: '音效', count: assetStore.sfxItems.length },
    { value: 'bgm', label: '背景音乐', count: assetStore.bgmItems.length },
  ]);

  const groupOptions = computed<readonly SelectOption[]>(() => [
    { value: 'all', label: isSfx.value ? '分类' : '情绪' },
    ...(isSfx.value ? SFX_CATEGORIES : BGM_MOODS).map((value) => ({ value, label: value })),
  ]);

  const sourceOptions = computed<readonly SelectOption[]>(() =>
    isSfx.value ? [...BASE_SOURCE_OPTIONS, { value: 'qwen', label: '千问生成' }] : BASE_SOURCE_OPTIONS
  );

  const generating = ref(false);
  const isImportDialogOpen = ref(false);
  const keyword = ref('');
  const group = ref('all');
  const sourceFilter = ref('all');
  const loopFilter = ref('all');
  const batching = ref(false);

  const hasFilter = computed<boolean>(
    () => Boolean(keyword.value.trim()) || [group, sourceFilter, loopFilter].some((filter) => filter.value !== 'all')
  );

  const filtered = computed<AssetLibraryItem[]>(() => {
    const query = keyword.value.trim().toLowerCase();
    const items: AssetLibraryItem[] = isSfx.value ? assetStore.sfxItems : assetStore.bgmItems;
    return items.filter((item) => {
      const label = 'category' in item ? item.category : item.mood;
      if (group.value !== 'all' && group.value !== label) return false;
      if (sourceFilter.value !== 'all' && sourceFilter.value !== item.source) return false;
      if (loopFilter.value !== 'all' && (loopFilter.value === 'loop') !== item.loop) return false;
      if (!query) return true;
      return [
        item.name,
        label,
        item.fileName,
        ...item.keywords,
        ...('category' in item ? [item.object, item.action, item.enKeyword, item.prompt] : [item.sceneHint]),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(query);
    });
  });

  const {
    rows,
    hasMore,
    isLoadingMore,
    appendError,
    loadMore,
    retryLoadMore,
    resetPage,
    selectedIds,
    selected,
    allSelected,
    toggleAll,
    toggleItem,
  } = useLibraryPages(filtered, 50, {
    onBeforeAppend: (nextOffset) => assetStore.loadNextPage(activeTab.value, nextOffset),
  });

  const reset = (): void => {
    keyword.value = '';
    group.value = 'all';
    sourceFilter.value = 'all';
    loopFilter.value = 'all';
  };

  const exitBatch = (): void => {
    batching.value = false;
    selectedIds.value = new Set();
  };

  const toggleRowSelection = (item: AssetLibraryItem): void => {
    if (!batching.value) return;
    toggleItem(item);
  };

  const firstPage = (): void => {
    resetPage();
    page.value?.scrollElement?.scrollTo({ top: 0 });
  };

  const afterImport = (): void => {
    reset();
    firstPage();
  };

  const retryCatalog = async (): Promise<void> => {
    await assetStore.loadCatalog();
  };

  watch(activeTab, () => {
    exitBatch();
    reset();
  });

  watch([activeTab, keyword, group, sourceFilter, loopFilter], firstPage);

  if (getCurrentInstance()) {
    onMounted(() => {
      void assetStore.ensureLoaded();
    });
  }

  onScopeDispose(exitBatch);

  const trackId = (item: AssetLibraryItem): string => `asset-${'category' in item ? 'sfx' : 'bgm'}-${item.id}`;
  const playing = (item: AssetLibraryItem): boolean => player.isTrackPlaying(trackId(item));

  let playSeq = 0;
  watch([activeTab, generating], () => {
    playSeq++;
  });
  onScopeDispose(() => {
    playSeq++;
  });
  const play = async (item: AssetLibraryItem): Promise<void> => {
    const request = ++playSeq;
    if (!item.playable) {
      toast.warning('该素材暂无本地可播放音频文件');
      return;
    }
    const track = 'category' in item ? assetStore.toSfxPlayerTrack(item) : assetStore.toBgmPlayerTrack(item);
    if (player.isTrackActive(track.id)) {
      player.togglePlay();
      return;
    }
    if (!track.audioUrl) {
      try {
        const bytes = await desktopBridge().library.audio(item.id);
        if (request !== playSeq) return;
        track.audioUrl = URL.createObjectURL(new Blob([Uint8Array.from(bytes)]));
        track.releaseOnClose = true;
      } catch {
        if (request === playSeq) toast.error('素材音频读取失败，请检查本地文件。');
        return;
      }
    }
    player.playTrack(track);
  };

  const remove = async (single?: AssetLibraryItem): Promise<void> => {
    const kind = activeTab.value;
    const targets = single ? [single] : [...selected.value];
    if (!targets.length) return;

    const label = single ? `「${single.name}」` : `选中的 ${targets.length}${isSfx.value ? ' 条音效' : ' 首背景音乐'}`;

    const confirmed = await confirmDialog({
      type: 'danger',
      title: `${single ? '删除' : '批量删除'}${typeLabel.value}`,
      message: `确定从素材库移除${label}吗？保留基础包和原始文件。后续制作可能需要重新选择素材。`,
      confirmText: '确认删除',
    });

    if (!confirmed || activeTab.value !== kind) return;

    const visibleIds = new Set((single ? rows.value : selected.value).map((item) => item.id));
    if (targets.some((item) => !visibleIds.has(item.id))) return;

    try {
      await assetStore.removeAssets(
        kind,
        targets.map((item) => item.id)
      );
      playSeq++;
      if (targets.some((item) => player.isTrackActive(trackId(item)))) {
        player.closePlayer();
      }
      exitBatch();
      toast.success(`已移除${label}`);
    } catch {
      toast.error('移除失败，请重试');
    }
  };

  return {
    page,
    isReady,
    loadFailed,
    retryCatalog,
    activeTab,
    typeLabel,
    tabOptions,
    keyword,
    group,
    sourceFilter,
    loopFilter,
    groupOptions,
    sourceOptions,
    loopOptions: LOOP_OPTIONS,
    isImportDialogOpen,
    generating,
    hasFilter,
    rows,
    hasMore,
    isLoadingMore,
    appendError,
    loadMore,
    retryLoadMore,
    selectedIds,
    selected,
    allSelected,
    toggleAll,
    toggleRowSelection,
    batching,
    exitBatch,
    player,
    playing,
    play,
    remove,
    reset,
    description: formatDescription,
    spec: formatSpec,
    afterImport,
  };
};
