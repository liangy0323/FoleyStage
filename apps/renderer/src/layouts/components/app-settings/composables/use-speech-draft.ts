import { useSettingsStore } from '@/stores';
import type { ConnectionTestStatus, ProxyMode, QwenTtsEditableFields, SpeechDraftController } from '@/types';

/**
 * 管理百炼千问语音服务的待配置、已保存只读与编辑草稿状态，
 * 确保测试连通仅检查本次输入、取消或离开时丢弃未保存改动。
 */
export const useSpeechDraft = (): SpeechDraftController => {
  const settings = useSettingsStore();
  const { qwenTts, isQwenReady, globalProxyUrl, isGlobalProxyValid } = storeToRefs(settings);
  const { saveQwenTts, testQwenConnection } = settings;

  const cloneSaved = (): QwenTtsEditableFields => ({
    workspaceId: qwenTts.value.workspaceId,
    apiKey: qwenTts.value.apiKey,
    proxyMode: qwenTts.value.proxyMode,
    customProxyUrl: qwenTts.value.customProxyUrl,
  });

  const draft = ref<QwenTtsEditableFields>(cloneSaved());
  const isEditing = ref(false);
  const editSessionKey = ref(0);
  const testStatus = ref<ConnectionTestStatus>('idle');
  const testMessage = ref('');
  let testRequestSeq = 0;

  const isReadOnly = computed<boolean>(() => isQwenReady.value && !isEditing.value);

  const isDirty = computed<boolean>(() => {
    const saved = qwenTts.value;
    const current = draft.value;
    return (
      current.workspaceId !== saved.workspaceId ||
      current.apiKey !== saved.apiKey ||
      current.proxyMode !== saved.proxyMode ||
      (current.proxyMode === 'custom' && current.customProxyUrl !== saved.customProxyUrl)
    );
  });

  const canSave = computed<boolean>(
    () => isDirty.value && draft.value.workspaceId.trim().length > 0 && draft.value.apiKey.trim().length > 0
  );

  const clearTestState = (): void => {
    testRequestSeq += 1;
    testStatus.value = 'idle';
    testMessage.value = '';
  };

  const startEdit = (): void => {
    draft.value = cloneSaved();
    editSessionKey.value += 1;
    isEditing.value = true;
    clearTestState();
  };

  const updateDraft = (patch: Partial<QwenTtsEditableFields>): void => {
    draft.value = { ...draft.value, ...patch };
    clearTestState();
  };

  const setProxyMode = (mode: ProxyMode | null): void => {
    if (mode) updateDraft({ proxyMode: mode });
  };

  const cancelEdit = (): void => {
    draft.value = cloneSaved();
    isEditing.value = false;
    clearTestState();
  };

  const saveDraft = (): void => {
    if (!canSave.value) return;
    saveQwenTts(draft.value);
    draft.value = cloneSaved();
    isEditing.value = false;
    clearTestState();
  };

  const runConnectionTest = async (): Promise<void> => {
    if (testStatus.value === 'testing') return;
    const seq = ++testRequestSeq;
    testStatus.value = 'testing';
    testMessage.value = '正在执行模拟语音检测…';

    const target: QwenTtsEditableFields = isReadOnly.value ? cloneSaved() : { ...draft.value };
    const result = await testQwenConnection(target);
    if (seq !== testRequestSeq) return;
    testStatus.value = result.ok ? 'ok' : 'error';
    testMessage.value = result.message;
  };

  watch(
    qwenTts,
    () => {
      if (!isEditing.value) {
        draft.value = cloneSaved();
        clearTestState();
      }
    },
    { deep: false }
  );

  onScopeDispose(() => {
    testRequestSeq += 1;
  });

  return {
    qwenTts,
    isQwenReady,
    globalProxyUrl,
    isGlobalProxyValid,
    draft,
    isEditing,
    editSessionKey,
    isReadOnly,
    isDirty,
    canSave,
    testStatus,
    testMessage,
    startEdit,
    updateDraft,
    setProxyMode,
    cancelEdit,
    saveDraft,
    runConnectionTest,
  };
};
