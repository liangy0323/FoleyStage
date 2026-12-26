import type { SpeechEngine } from '@foleystage/shared';
import { speechError } from '@/services/modules/desktop-voice';
import { confirmDialog, toast, useAudioPlayer, useLibraryPages } from '@/composables';
import { useVoiceLibraryStore } from '@/stores';
import type { VoiceActorOption, VoiceDesignListController, VoiceSource, VoiceTabItem } from '@/types';
import { matchesVoice, projectAvatar, voiceAgeOptions, voiceGenderOptions } from '@/utils';

const VOICE_SOURCES: readonly { value: VoiceSource; label: string }[] = [
  { value: 'design', label: '音色设计' },
  { value: 'clone', label: '音色克隆' },
];

const ARK_SOURCES: typeof VOICE_SOURCES = [
  { value: 'preset', label: '内置音色' },
  { value: 'clone', label: '音色克隆' },
];

const resolveInitialTab = (action: unknown, tab: unknown): VoiceSource => {
  if (action === 'design') return 'design';
  return VOICE_SOURCES.find((item) => item.value === tab)?.value ?? 'design';
};

/**
 * 音色设计列表页组合逻辑：统一管理双页签切换、筛选搜索、18 条分页与失败重试、
 * 一次性消费 action=design、试听以及单个/批量删除与影响提示。
 */
export const useVoiceDesignList = (): VoiceDesignListController => {
  const route = useRoute();
  const router = useRouter();
  const voiceStore = useVoiceLibraryStore();
  const player = useAudioPlayer();

  const engine = ref<SpeechEngine>('qwen');
  const activeTab = ref<VoiceSource>(resolveInitialTab(route.query.action, route.query.tab));
  const isDesignDialogOpen = ref(false);
  const editingVoice = ref<VoiceActorOption | undefined>(undefined);
  const isDetailOpen = ref(false);

  const ageOptions = [{ value: 'all', label: '年龄' }, ...voiceAgeOptions];
  const genderOptions = [{ value: 'all', label: '性别' }, ...voiceGenderOptions];
  const age = ref('all');
  const gender = ref('all');
  const keyword = ref('');

  const isReady = computed<boolean>(() => voiceStore.ready);
  const loadFailed = computed<boolean>(() => voiceStore.loadFailed);

  const catalog = computed(() =>
    voiceStore.voices.filter((item) => (engine.value === 'ark' ? item.source === 'preset' : item.source !== 'preset'))
  );
  const tabs = computed<readonly VoiceTabItem[]>(() =>
    (engine.value === 'ark' ? ARK_SOURCES : VOICE_SOURCES).map((tab) => ({
      ...tab,
      count: catalog.value.filter((item) => item.source === tab.value).length,
    }))
  );

  const voices = computed<VoiceActorOption[]>(() => catalog.value.filter((item) => item.source === activeTab.value));

  const filtered = computed<VoiceActorOption[]>(() =>
    voices.value.filter(
      (voice) =>
        (age.value === 'all' || voice.ageGroup === age.value) &&
        (gender.value === 'all' || voice.gender === gender.value) &&
        matchesVoice(voice, keyword.value, voiceStore.getVoiceBindings(voice.id))
    )
  );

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
  } = useLibraryPages(filtered, 18, {
    onBeforeAppend: (nextOffset) => voiceStore.loadNextPage(activeTab.value, nextOffset),
  });

  const batching = ref(false);

  const exitBatch = (): void => {
    batching.value = false;
    selectedIds.value = new Set();
  };

  const beginBatch = (): void => {
    if (engine.value === 'qwen') batching.value = true;
  };

  const toggleCardSelection = (voice: VoiceActorOption): void => {
    if (!batching.value) return;
    toggleItem(voice);
  };

  /**
   * 仅从工作台「音色设计」快捷入口进入时一次性打开新建音色弹窗，并立即清除地址栏中的一次性意图参数。
   */
  const consumeDesignAction = (): void => {
    if (route.query.action !== 'design') return;
    engine.value = 'qwen';
    activeTab.value = 'design';
    isDesignDialogOpen.value = true;
    const nextQuery = { ...route.query };
    delete nextQuery.action;
    void router.replace({ query: nextQuery });
  };

  consumeDesignAction();

  watch(
    () => route.query.action,
    () => {
      consumeDesignAction();
    }
  );

  watch(
    () => route.query.tab,
    (nextTab) => {
      const matched = VOICE_SOURCES.find((item) => item.value === nextTab)?.value;
      if (matched) {
        engine.value = 'qwen';
        activeTab.value = matched;
      }
    }
  );

  const retryCatalog = async (): Promise<void> => {
    await voiceStore.loadCatalog();
  };

  const remove = async (single?: VoiceActorOption): Promise<void> => {
    if (engine.value === 'ark') return;
    const targets = single ? [single] : [...selected.value];
    if (!targets.length) return;

    const bindings = targets.flatMap((voice) => voiceStore.getVoiceBindings(voice.id));
    const examples = bindings
      .slice(0, 3)
      .map((item) => `《${item.dramaTitle}》·${item.characterName}`)
      .join('、');
    const impact = bindings.length
      ? `将解除${examples}${bindings.length > 3 ? '等' : ''}共 ${bindings.length} 处角色绑定。`
      : '当前没有角色绑定。';

    const confirmed = await confirmDialog({
      type: 'danger',
      title: single ? '删除音色' : '批量删除音色',
      message:
        (single ? `确定删除「${single.label}」吗？` : `确定删除已选的 ${targets.length} 个音色吗？`) +
        impact +
        (activeTab.value === 'design' ? '将同时删除本地和百炼云端音色，云端删除不可撤销。' : '仅移除本地克隆音色。') +
        '保留历史录音和计费回执。',
      confirmText: '确认删除',
    });

    // 取消确认时保持已选项与当前滚动位置不变。
    if (!confirmed) return;

    const visibleIds = new Set((single ? rows.value : selected.value).map((item) => item.id));
    if (
      targets.some((voice) => {
        const latest = voiceStore.getVoiceById(voice.id);
        return !visibleIds.has(voice.id) || !latest || latest.source !== activeTab.value;
      })
    ) {
      return;
    }

    try {
      const { deletedIds, failures } = await voiceStore.deletePersonalVoices(targets.map((voice) => voice.id));

      if (deletedIds.includes(loadingVoice.value)) cancelPending();
      if (deletedIds.some((id) => player.isTrackActive(id))) player.closePlayer();
      if (failures?.length) {
        await voiceStore.loadCatalog();
        if (!single && activeTab.value === targets[0].source)
          selectedIds.value = new Set(failures.map((item) => item.id));
        toast.error(
          `已删除 ${deletedIds.length} 个。` +
            failures.map((item) => `${targets.find((v) => v.id === item.id)?.label}：${item.message}`).join(' ')
        );
        return;
      }
      exitBatch();
      toast.success(single ? `已删除音色「${single.label}」` : `已删除 ${deletedIds.length} 个音色`);
    } catch (error) {
      toast.error(speechError(error, '音色删除失败，请重试。'));
    }
  };

  const reset = (): void => {
    age.value = 'all';
    gender.value = 'all';
    keyword.value = '';
  };

  watch(activeTab, () => {
    exitBatch();
    reset();
  });

  watch([activeTab, age, gender, keyword], () => {
    resetPage();
  });

  if (getCurrentInstance()) {
    onMounted(() => {
      void voiceStore.loadCatalog();
    });
  }

  onScopeDispose(exitBatch);

  const openClone = (): void => {
    if (engine.value !== 'qwen') return;
    void router.push({ name: 'voice-design-clone' });
  };

  const openDetail = (voice: VoiceActorOption): void => {
    if (voice.source === 'preset') {
      void preview(voice);
      return;
    }
    editingVoice.value = voice;
    isDetailOpen.value = true;
  };

  let request = 0;
  const loadingVoice = ref('');
  const cancelPending = () => {
    request++;
    loadingVoice.value = '';
  };
  onScopeDispose(cancelPending);
  watch([activeTab, isDesignDialogOpen], cancelPending);
  watch(
    engine,
    (value) => {
      cancelPending();
      player.closePlayer();
      isDetailOpen.value = false;
      editingVoice.value = undefined;
      exitBatch();
      reset();
      activeTab.value = value === 'ark' ? 'preset' : 'design';
      resetPage();
    },
    { flush: 'sync' }
  );
  const preview = async (voice: VoiceActorOption): Promise<void> => {
    const seq = ++request;
    loadingVoice.value = '';
    if (player.isTrackActive(voice.id)) {
      player.togglePlay();
      return;
    }
    player.closePlayer();
    const meta = voice.designMeta ?? voice.cloneMeta;
    loadingVoice.value = voice.id;
    try {
      const result = voiceStore.ensurePlayableAudioUrl(voice);
      const voiceUrlOwned = typeof result !== 'string';
      const audioUrl = await result;
      if (request !== seq || player.currentTrack.value) {
        if (voiceUrlOwned && audioUrl.startsWith('blob:')) URL.revokeObjectURL(audioUrl);
        return;
      }
      player.playTrack({
        id: voice.id,
        title: voice.label,
        subtitle: meta?.previewText || voice.style,
        badge: tabs.value.find((tab) => tab.value === voice.source)?.label,
        coverUrl: voice.avatarUrl || meta?.coverUrl || projectAvatar(voice.id),
        duration: meta?.previewDurationSec ?? 0,
        audioUrl,
        releaseOnClose: voiceUrlOwned,
      });
    } catch (error) {
      if (request === seq) toast.error(speechError(error, '样音读取失败，请重试'));
    } finally {
      if (request === seq) loadingVoice.value = '';
    }
  };

  return {
    player,
    engine,
    loadingVoice,
    isReady,
    loadFailed,
    retryCatalog,
    activeTab,
    tabs,
    isDesignDialogOpen,
    isDetailOpen,
    editingVoice,
    voices,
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
    toggleCardSelection,
    batching,
    beginBatch,
    exitBatch,
    remove,
    age,
    gender,
    ageOptions,
    genderOptions,
    keyword,
    reset,
    openClone,
    openDetail,
    preview,
  };
};
