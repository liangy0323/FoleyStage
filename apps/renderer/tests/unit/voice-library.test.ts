import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, effectScope, h, nextTick } from 'vue';

import { previewVoicePrompt, reviseVoicePrompt } from '@/components/business/voice-design-dialog/prompt-demo';
import { audioPlayer, useConfirmHost } from '@/composables';
import { createAppRouter } from '@/router';
import {
  buildLargeVoiceCatalog,
  createDemoVoiceLibraryService,
  resetVoiceLibraryService,
  resetWorkbenchService,
  setVoiceLibraryService,
} from '@/services';
import { useVoiceLibraryStore, useWorkbenchStore } from '@/stores';
import type { VoiceDesignListController, VoiceCloneCreateController } from '@/types';
import { matchesVoice, validateCloneAudioMeta } from '@/utils';
import { useVoiceCloneCreate } from '@/views/voice-clone-create/composables/use-voice-clone-create';
import { useVoiceDesignList } from '@/views/voice-design/composables/use-voice-design-list';

const mountComposable = async <T>(
  factory: () => T,
  initialPath = '/voice-design'
): Promise<{
  result: T;
  router: ReturnType<typeof createAppRouter>;
  unmount: () => void;
}> => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createAppRouter();
  await router.push(initialPath);
  await router.isReady();

  let captured!: T;
  const app = createApp({ render: () => h('div') });
  app.use(pinia);
  app.use(router);

  const scope = effectScope();
  app.runWithContext(() => {
    scope.run(() => {
      captured = factory();
    });
  });

  return {
    result: captured,
    router,
    unmount: () => {
      scope.stop();
    },
  };
};

describe('音色设计：规则校验、AI 提示词整理与参考干声校验', () => {
  it('validateCloneAudioMeta 精确校验格式、非空、10MB 与 5–60 秒约束', () => {
    expect(validateCloneAudioMeta({ name: 'clip.flac', sizeBytes: 1024, durationSec: 15 })).toContain(
      'WAV、MP3 或 M4A'
    );
    expect(validateCloneAudioMeta({ name: 'clip.wav', sizeBytes: 0, durationSec: 15 })).toContain('为空');
    expect(validateCloneAudioMeta({ name: 'clip.wav', sizeBytes: 11 * 1024 * 1024, durationSec: 15 })).toContain(
      '10 MB'
    );
    expect(validateCloneAudioMeta({ name: 'clip.wav', sizeBytes: 2048, durationSec: 4.9 })).toContain('不足 5 秒');
    expect(validateCloneAudioMeta({ name: 'clip.mp3', sizeBytes: 2048, durationSec: 60.5 })).toContain('超过 60 秒');
    expect(validateCloneAudioMeta({ name: 'clip.m4a', sizeBytes: 512_000, durationSec: 5 })).toBeNull();
    expect(validateCloneAudioMeta({ name: 'clip.wav', sizeBytes: 512_000, durationSec: 60 })).toBeNull();
  });

  it('AI 整理提示词支持空描述起步、保留多轮补充要求，且全文检索覆盖绑定角色与远端 ID', () => {
    const emptyDraft = previewVoicePrompt({ description: '', gender: 'female', ageGroup: 'young' });
    expect(emptyDraft).toContain('青年女声');
    expect(emptyDraft.length).toBeGreaterThan(10);

    const revised = reviseVoicePrompt(emptyDraft, '尾音带一点笑意');
    expect(revised).toContain('尾音带一点笑意');

    const service = createDemoVoiceLibraryService({ trialDelayMs: 0 });
    setVoiceLibraryService(service);
    setActivePinia(createPinia());
    const store = useVoiceLibraryStore();
    return store.loadCatalog().then(() => {
      const innkeeper = store.getVoiceById('voice-design-innkeeper')!;
      const bindings = store.getVoiceBindings(innkeeper.id);
      expect(matchesVoice(innkeeper, 'demo-design-20261218-rb04', bindings)).toBe(true);
      expect(matchesVoice(innkeeper, '旧宅女管家', bindings)).toBe(true);
      expect(matchesVoice(innkeeper, '试探感', bindings)).toBe(true);
      expect(matchesVoice(innkeeper, '不存在的关键词', bindings)).toBe(false);
    });
  });
});

describe('音色库 Store：试听复用、删除影响、同名隔离、内置保护与工作台同步', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setVoiceLibraryService(createDemoVoiceLibraryService({ trialDelayMs: 0 }));
    resetWorkbenchService();
    audioPlayer.closePlayer();
  });

  afterEach(() => {
    audioPlayer.closePlayer();
    resetVoiceLibraryService();
    resetWorkbenchService();
  });

  it('设计音色保存与删除同步更新工作台我的音色计数（仅统计 design + clone，不含 preset）', async () => {
    const voiceStore = useVoiceLibraryStore();
    const workbenchStore = useWorkbenchStore();

    await voiceStore.loadCatalog();
    await workbenchStore.loadStats();

    expect(voiceStore.personalVoiceCount).toBe(6);
    expect(workbenchStore.stats.voiceCount).toBe(6);

    // 复用试听生成的远端 ID 和样音地址
    const trial = await voiceStore.generateDesignTrial({
      prompt: '三十岁温和知性女声，语速平稳，收尾干净利落',
      previewText: '今夜的风比往常冷些，先把案头的灯拨亮，我们再细细盘算。',
      gender: 'female',
      ageGroup: 'middle',
    });

    const created = await voiceStore.createDesignedVoice({
      label: '改名后仍复用同试听',
      prompt: '三十岁温和知性女声，语速平稳，收尾干净利落',
      previewText: '今夜的风比往常冷些，先把案头的灯拨亮，我们再细细盘算。',
      gender: 'female',
      ageGroup: 'middle',
      remoteVoiceId: trial.remoteVoiceId,
      previewAudioUrl: trial.previewAudioUrl,
      previewDurationSec: trial.previewDurationSec,
    });

    expect(created.designMeta?.remoteVoiceId).toBe(trial.remoteVoiceId);
    expect(created.designMeta?.previewAudioUrl).toBe(trial.previewAudioUrl);
    expect(voiceStore.personalVoiceCount).toBe(7);
    expect(workbenchStore.stats.voiceCount).toBe(7);

    // 内置声音受保护不可删除、不可编辑
    const presetEdit = await voiceStore.updateVoiceProfile('voice-narrator-deep', { label: '试图篡改内置' });
    expect(presetEdit).toBeUndefined();
    const presetDelete = await voiceStore.deletePersonalVoices(['voice-narrator-deep']);
    expect(presetDelete.deletedIds).toEqual([]);
    expect(voiceStore.getVoiceById('voice-narrator-deep')).toBeDefined();

    // 删除有 4 处绑定的音色后同步解除绑定并更新工作台数量
    const deleteResult = await voiceStore.deletePersonalVoices(['voice-design-innkeeper']);
    expect(deleteResult.deletedIds).toEqual(['voice-design-innkeeper']);
    expect(deleteResult.detachedBindingCount).toBe(4);
    expect(voiceStore.getVoiceBindings('voice-design-innkeeper')).toEqual([]);
    expect(workbenchStore.stats.voiceCount).toBe(6);
  });

  it('同名不同 ID 音色按稳定 ID 精确删除，不误删另一条同名音色', async () => {
    setVoiceLibraryService(
      createDemoVoiceLibraryService({
        voices: buildLargeVoiceCatalog(6),
        trialDelayMs: 0,
      })
    );
    const voiceStore = useVoiceLibraryStore();
    await voiceStore.loadCatalog();

    const sameNamed = voiceStore.voices.filter((item) => item.label === '同名测试声线');
    expect(sameNamed).toHaveLength(2);

    await voiceStore.deletePersonalVoices([sameNamed[0].id]);
    expect(voiceStore.getVoiceById(sameNamed[0].id)).toBeUndefined();
    expect(voiceStore.getVoiceById(sameNamed[1].id)).toBeDefined();
  });
});

describe('音色列表与克隆向导：action=design 一次消费、18/36 分页全选不扩展、追加失败可重试、授权重置', () => {
  beforeEach(() => {
    setVoiceLibraryService(createDemoVoiceLibraryService({ trialDelayMs: 0 }));
    resetWorkbenchService();
    audioPlayer.closePlayer();
  });

  afterEach(() => {
    audioPlayer.closePlayer();
    resetVoiceLibraryService();
    resetWorkbenchService();
  });

  it('从工作台带 action=design 进入时仅自动打开一次新建弹窗，并立即清除一次性参数', async () => {
    const { result, router, unmount } = await mountComposable<VoiceDesignListController>(
      () => useVoiceDesignList(),
      '/voice-design?action=design'
    );

    expect(result.activeTab.value).toBe('design');
    expect(result.isDesignDialogOpen.value).toBe(true);

    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(router.currentRoute.value.query.action).toBeUndefined();

    // 关闭弹窗后不会再次自动弹出
    result.isDesignDialogOpen.value = false;
    await nextTick();
    expect(result.isDesignDialogOpen.value).toBe(false);
    unmount();

    // 直接从侧栏或工作室概况进入 /voice-design 不应自动弹出弹窗
    const direct = await mountComposable<VoiceDesignListController>(() => useVoiceDesignList(), '/voice-design');
    expect(direct.result.isDesignDialogOpen.value).toBe(false);
    direct.unmount();
  });

  it('56 条设计音色按 18 条分页：全选仅选中已加载 18 条，追加失败保留状态且重试扩展到 36 条不自动勾选新增项', async () => {
    setVoiceLibraryService(
      createDemoVoiceLibraryService({
        voices: buildLargeVoiceCatalog(53),
        failOnceAppend: true,
        trialDelayMs: 0,
      })
    );

    const { result, unmount } = await mountComposable<VoiceDesignListController>(
      () => useVoiceDesignList(),
      '/voice-design'
    );
    await result.retryCatalog();

    expect(result.voices.value).toHaveLength(56);
    expect(result.rows.value).toHaveLength(18);
    expect(result.hasMore.value).toBe(true);

    result.beginBatch();
    result.toggleAll();
    expect(result.allSelected.value).toBe(true);
    expect(result.selected.value).toHaveLength(18);

    // 首次追加下一页失败：保留 18 条、已选 18 条与错误提示
    await result.loadMore();
    expect(result.appendError.value).toContain('加载更多音色失败');
    expect(result.rows.value).toHaveLength(18);
    expect(result.selected.value).toHaveLength(18);

    // 点击重试后成功加载至 36 条，但已选仍保持原先 18 条，不自动勾选新追加的 18 条
    await result.retryLoadMore();
    expect(result.appendError.value).toBe('');
    expect(result.rows.value).toHaveLength(36);
    expect(result.selected.value).toHaveLength(18);
    expect(result.allSelected.value).toBe(false);

    // 切换页签退出批量模式并清空选择
    result.activeTab.value = 'preset';
    await nextTick();
    expect(result.batching.value).toBe(false);
    expect(result.selected.value).toHaveLength(0);
    unmount();
  });

  it('删除正在试听的音色时停止播放器，删除含多处绑定音色时弹框列出最多 3 处样例与总数', async () => {
    const { result, unmount } = await mountComposable<VoiceDesignListController>(
      () => useVoiceDesignList(),
      '/voice-design'
    );
    await result.retryCatalog();

    const innkeeper = result.rows.value.find((item) => item.id === 'voice-design-innkeeper')!;
    result.preview(innkeeper);
    expect(audioPlayer.isTrackActive(innkeeper.id)).toBe(true);
    expect(audioPlayer.isPlaying.value).toBe(true);

    const confirmHost = useConfirmHost();
    const pendingDelete = result.remove(innkeeper);
    await nextTick();

    const req = confirmHost.activeRequest.value;
    expect(req).not.toBeNull();
    expect(req?.message).toContain('共 4 处角色绑定');
    expect(req?.message).toContain('等');
    expect(req?.message).toContain('不会删除云端音色');

    await confirmHost.handleConfirm();
    await pendingDelete;

    expect(audioPlayer.currentTrack.value).toBeNull();
    expect(audioPlayer.isPlaying.value).toBe(false);
    expect(result.rows.value.some((item) => item.id === innkeeper.id)).toBe(false);
    unmount();
  });

  it('音色克隆向导：授权默认未勾选，更换/重录/清空音源均强制重置授权为未勾选', async () => {
    const { result, unmount } = await mountComposable<VoiceCloneCreateController>(
      () => useVoiceCloneCreate(),
      '/voice-design/clone'
    );

    expect(result.isAuthorized.value).toBe(false);

    // 载入示例干声后授权依然必须为未勾选
    result.handleLoadSampleAudio();
    expect(result.sourceAudio.value).not.toBeNull();
    expect(result.isAuthorized.value).toBe(false);

    // 勾选授权后，一旦录音替换或清空音源，授权必须立即重置为 false
    result.isAuthorized.value = true;
    result.handleRecordedAudio({
      name: 'mic_recording_120000.wav',
      sizeBytes: 120_000,
      durationSec: 12,
      objectUrl: 'mock-blob://rec-1',
      sampleRate: 44100,
      isSimulated: true,
    });
    expect(result.isAuthorized.value).toBe(false);

    result.isAuthorized.value = true;
    result.handleClearSourceAudio();
    expect(result.sourceAudio.value).toBeNull();
    expect(result.isAuthorized.value).toBe(false);
    unmount();
  });
});
