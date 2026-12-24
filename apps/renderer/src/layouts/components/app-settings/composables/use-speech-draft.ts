import type { SpeechDraft } from '@foleystage/shared';

import { useSettingsStore } from '@/stores';
import type { ConnectionTestStatus, ProxyMode, QwenSpeechDraftForm, SpeechDraftController } from '@/types';

/**
 * 管理百炼千问语音服务的待配置、已保存只读与编辑草稿状态。
 * 已保存密钥永不回显到表单；测试草稿与保存分离，取消或保存成功后立即清空临时密钥。
 */
export const useSpeechDraft = (): SpeechDraftController => {
  const settings = useSettingsStore();
  const { speech, isQwenReady, globalProxyUrl, isGlobalProxyValid } = storeToRefs(settings);
  const { saveSpeech, testSpeechConnection } = settings;

  const cloneSavedForm = (): QwenSpeechDraftForm => ({
    workspaceId: speech.value.workspaceId,
    apiKey: '',
    proxyMode: speech.value.proxyMode,
    customProxyUrl: speech.value.customProxyUrl,
  });

  const draft = ref<QwenSpeechDraftForm>(cloneSavedForm());
  const isEditing = ref(false);
  const isSaving = ref(false);
  const editSessionKey = ref(0);
  const testStatus = ref<ConnectionTestStatus>('idle');
  const testMessage = ref('');
  let testRequestSeq = 0;

  const isReadOnly = computed<boolean>(() => speech.value.hasKey && !!speech.value.workspaceId && !isEditing.value);

  const isDirty = computed<boolean>(() => {
    const saved = speech.value;
    const current = draft.value;
    return (
      current.workspaceId.trim() !== saved.workspaceId ||
      current.apiKey.trim().length > 0 ||
      current.proxyMode !== saved.proxyMode ||
      (current.proxyMode === 'custom' && current.customProxyUrl.trim() !== saved.customProxyUrl)
    );
  });

  const canSave = computed<boolean>(() => {
    if (!isDirty.value || isSaving.value) return false;
    if (!draft.value.workspaceId.trim()) return false;
    return speech.value.hasKey || draft.value.apiKey.trim().length > 0;
  });

  const clearTestState = (): void => {
    testRequestSeq += 1;
    testStatus.value = 'idle';
    testMessage.value = '';
  };

  const buildDraftPayload = (): SpeechDraft => {
    const payload: SpeechDraft = {
      workspaceId: draft.value.workspaceId.trim(),
      proxyMode: draft.value.proxyMode,
      customProxyUrl: draft.value.proxyMode === 'custom' ? draft.value.customProxyUrl.trim() : '',
    };
    const trimmedKey = draft.value.apiKey.trim();
    if (trimmedKey) {
      payload.apiKey = trimmedKey;
    }
    return payload;
  };

  const startEdit = (): void => {
    draft.value = cloneSavedForm();
    editSessionKey.value += 1;
    isEditing.value = true;
    clearTestState();
  };

  const updateDraft = (patch: Partial<QwenSpeechDraftForm>): void => {
    draft.value = { ...draft.value, ...patch };
    clearTestState();
  };

  const setProxyMode = (mode: ProxyMode | null): void => {
    if (mode) updateDraft({ proxyMode: mode });
  };

  const cancelEdit = (): void => {
    draft.value = cloneSavedForm();
    isEditing.value = false;
    clearTestState();
  };

  const saveDraft = async (): Promise<void> => {
    if (!canSave.value) return;
    isSaving.value = true;
    try {
      await saveSpeech(buildDraftPayload());
      draft.value = cloneSavedForm();
      editSessionKey.value += 1;
      isEditing.value = false;
      clearTestState();
    } finally {
      isSaving.value = false;
    }
  };

  const runConnectionTest = async (): Promise<void> => {
    if (testStatus.value === 'testing' || isSaving.value) return;
    const seq = ++testRequestSeq;
    testStatus.value = 'testing';
    testMessage.value = '正在检测语音服务连接…';

    const result = isReadOnly.value ? await testSpeechConnection() : await testSpeechConnection(buildDraftPayload());
    if (seq !== testRequestSeq) return;
    testStatus.value = result.ok ? 'ok' : 'error';
    testMessage.value = result.message;
  };

  watch(
    speech,
    () => {
      if (!isEditing.value) {
        draft.value = cloneSavedForm();
        clearTestState();
      }
    },
    { deep: false }
  );

  onScopeDispose(() => {
    testRequestSeq += 1;
    draft.value.apiKey = '';
  });

  return {
    speech,
    isQwenReady,
    globalProxyUrl,
    isGlobalProxyValid,
    draft,
    isEditing,
    isSaving,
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
