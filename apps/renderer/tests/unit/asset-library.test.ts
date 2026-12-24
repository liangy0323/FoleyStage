import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, effectScope, h, nextTick } from 'vue';

import { audioPlayer, useConfirmHost } from '@/composables';
import { makeSfxPreview } from '@/engine/sfx-preview';
import { createAppRouter } from '@/router';
import {
  buildLargeAssetCatalog,
  createBuiltinSfxItems,
  createDemoAssetLibraryService,
  resetAssetLibraryService,
  createDemoWorkbenchService,
  setWorkbenchService,
  resetWorkbenchService,
  setAssetLibraryService,
} from '@/services';
import { useAssetLibraryStore, useWorkbenchStore } from '@/stores';
import type { AssetLibraryController } from '@/types';
import { useAssetLibrary } from '@/views/asset-library/composables/use-asset-library';

const mountAssetLibrary = async (): Promise<{
  result: AssetLibraryController;
  unmount: () => void;
}> => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createAppRouter();
  await router.push('/assets');
  await router.isReady();

  let captured!: AssetLibraryController;
  const app = createApp({ render: () => h('div') });
  app.use(pinia);
  app.use(router);

  const scope = effectScope();
  app.runWithContext(() => {
    scope.run(() => {
      captured = useAssetLibrary();
    });
  });

  return {
    result: captured,
    unmount: () => {
      scope.stop();
    },
  };
};

describe('素材库 Store：内置目录、导入/生成入库、真实可播判定、移除保留与工作台同步', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setAssetLibraryService(createDemoAssetLibraryService());
    setWorkbenchService(createDemoWorkbenchService());
    audioPlayer.closePlayer();
  });

  afterEach(() => {
    audioPlayer.closePlayer();
    resetAssetLibraryService();
    resetWorkbenchService();
  });

  it('首次加载内置音效和背景音乐，导入与千问生成保存到顶部并实时同步工作台计数', async () => {
    const assetStore = useAssetLibraryStore();
    const workbenchStore = useWorkbenchStore();

    await assetStore.loadCatalog();
    await workbenchStore.loadStats();

    expect(assetStore.sfxItems).toHaveLength(23);
    expect(assetStore.bgmItems).toHaveLength(12);
    expect(workbenchStore.stats.sfxCount).toBe(23);
    expect(workbenchStore.stats.bgmCount).toBe(12);

    // 外部导入音效排入顶部并更新音效计数
    const importedSfx = await assetStore.importSfxAsset({
      name: '瓷碗 · 落地摔碎',
      category: '日常',
      keywords: ['摔碗', '碎裂'],
      loop: false,
      durationSec: 1.8,
      fileName: 'bowl_break.wav',
      format: 'WAV 本地',
      sizeLabel: '82 KB',
      audioUrl: 'mock-local://bowl_break.wav',
    });
    expect(assetStore.sfxItems[0].id).toBe(importedSfx.id);
    expect(importedSfx.source).toBe('local');
    expect(importedSfx.playable).toBe(true);
    expect(workbenchStore.stats.sfxCount).toBe(24);
    expect(workbenchStore.stats.bgmCount).toBe(12);

    // 千问生成音效仅在显式保存后入库，来源为 qwen 并带真实本地样音
    const generatedFile = makeSfxPreview('door', 2, 'qwen-test', 'knock.wav');
    expect(generatedFile.size).toBeGreaterThan(44);
    const savedQwen = await assetStore.importSfxAsset(
      {
        name: '木门轻敲两下',
        prompt: '近处的旧木门被轻敲两下，无人声和配乐。',
        category: '门窗',
        keywords: ['门窗'],
        loop: false,
        durationSec: 2,
        fileName: '木门轻敲两下.wav',
        format: 'WAV 本地演示',
        sizeLabel: `${Math.ceil(generatedFile.size / 1024)} KB`,
        audioUrl: 'mock-qwen://knock.wav',
      },
      generatedFile
    );
    expect(assetStore.sfxItems[0].id).toBe(savedQwen.id);
    expect(savedQwen.source).toBe('qwen');
    expect(workbenchStore.stats.sfxCount).toBe(25);

    // 外部导入背景音乐排入顶部并单独更新 BGM 计数
    const importedBgm = await assetStore.importBgmAsset({
      name: '雨巷残灯（钢琴循环）',
      mood: '悬疑',
      sceneHint: '深夜对峙段落',
      keywords: ['悬疑', '钢琴'],
      loop: true,
      durationSec: 72,
      fileName: 'rain_lane.m4a',
      format: 'M4A 本地',
      sizeLabel: '1.12 MB',
      audioUrl: 'mock-local://rain_lane.m4a',
    });
    expect(assetStore.bgmItems[0].id).toBe(importedBgm.id);
    expect(workbenchStore.stats.bgmCount).toBe(13);
    expect(workbenchStore.stats.sfxCount).toBe(25);
  });

  it('内置素材移出目录后同会话刷新不会自动回填，且基础包定义保持完好', async () => {
    const assetStore = useAssetLibraryStore();
    const workbenchStore = useWorkbenchStore();
    await assetStore.loadCatalog();

    await assetStore.removeAssets('sfx', ['sfx-004-01']);
    expect(assetStore.sfxItems.some((item) => item.id === 'sfx-004-01')).toBe(false);
    expect(workbenchStore.stats.sfxCount).toBe(22);

    // 重新读取目录不应自动恢复已移出的内置条目
    await assetStore.loadCatalog();
    expect(assetStore.sfxItems.some((item) => item.id === 'sfx-004-01')).toBe(false);
    expect(createBuiltinSfxItems()).toHaveLength(23);
  });

  it('只有本地真实可播素材才标为可播放，缺失音频文件时拒绝伪造播放', async () => {
    setAssetLibraryService(createDemoAssetLibraryService({ unplayableIds: ['sfx-004-01'] }));
    const assetStore = useAssetLibraryStore();
    await assetStore.loadCatalog();

    const missingAudioSfx = assetStore.sfxItems.find((item) => item.id === 'sfx-004-01')!;
    const playableSfx = assetStore.sfxItems.find((item) => item.id === 'sfx-038-01')!;

    expect(missingAudioSfx.playable).toBe(false);
    expect(assetStore.toSfxPlayerTrack(missingAudioSfx).audioUrl).toBeUndefined();
    expect(audioPlayer.playTrack(assetStore.toSfxPlayerTrack(missingAudioSfx))).toBe(false);
    expect(audioPlayer.currentTrack.value).toBeNull();

    // 缺少 audioUrl 的导入条目也不可伪造为可播放
    const noAudioImported = await assetStore.importSfxAsset({
      name: '无音频占位校验',
      category: '日常',
      keywords: ['测试'],
      loop: false,
      durationSec: 2,
      fileName: 'missing.wav',
    });
    expect(noAudioImported.playable).toBe(false);

    // 真实可播素材正常起播并互斥切换
    expect(playableSfx.playable).toBe(true);
    const trackA = assetStore.toSfxPlayerTrack(playableSfx);
    expect(trackA.audioUrl).toBeTruthy();
    expect(audioPlayer.playTrack(trackA)).toBe(true);
    expect(audioPlayer.isTrackPlaying(trackA.id)).toBe(true);

    const bgmTrack = assetStore.toBgmPlayerTrack(assetStore.bgmItems[0]);
    expect(audioPlayer.playTrack(bgmTrack)).toBe(true);
    expect(audioPlayer.isTrackPlaying(trackA.id)).toBe(false);
    expect(audioPlayer.isTrackPlaying(bgmTrack.id)).toBe(true);
  });
});

describe('素材库视图：组合筛选、50/100 分页全选不扩展、追加失败可重试与删除停播', () => {
  beforeEach(() => {
    setAssetLibraryService(createDemoAssetLibraryService());
    setWorkbenchService(createDemoWorkbenchService());
    audioPlayer.closePlayer();
  });

  afterEach(() => {
    audioPlayer.closePlayer();
    resetAssetLibraryService();
    resetWorkbenchService();
  });

  it('双页签区分来源选项（背景音乐不含千问生成），组合筛选、重置与切页签退出批量均生效', async () => {
    const { result, unmount } = await mountAssetLibrary();
    await result.retryCatalog();

    expect(result.activeTab.value).toBe('sfx');
    expect(result.sourceOptions.value.some((opt) => opt.value === 'qwen')).toBe(true);

    result.group.value = '天气';
    result.loopFilter.value = 'loop';
    await nextTick();
    expect(result.rows.value.every((item) => 'category' in item && item.category === '天气' && item.loop)).toBe(true);
    expect(result.rows.value.length).toBeGreaterThan(0);

    result.batching.value = true;
    result.activeTab.value = 'bgm';
    await nextTick();
    expect(result.batching.value).toBe(false);
    expect(result.group.value).toBe('all');
    expect(result.loopFilter.value).toBe('all');
    expect(result.sourceOptions.value.some((opt) => opt.value === 'qwen')).toBe(false);
    unmount();
  });

  it('108 条音效按 50 条分页：全选仅选 50 条，追加失败保留状态，重试加载至 100 条不自动勾选新增项', async () => {
    const large = buildLargeAssetCatalog(85, 46);
    setAssetLibraryService(
      createDemoAssetLibraryService({
        sfxItems: large.sfxItems,
        bgmItems: large.bgmItems,
        failOnceAppend: true,
      })
    );

    const { result, unmount } = await mountAssetLibrary();
    await result.retryCatalog();

    expect(result.tabOptions.value[0].count).toBe(108);
    expect(result.rows.value).toHaveLength(50);
    expect(result.hasMore.value).toBe(true);

    result.batching.value = true;
    result.toggleAll();
    expect(result.allSelected.value).toBe(true);
    expect(result.selected.value).toHaveLength(50);

    // 首次追加失败保留 50 条与已选 50 条
    await result.loadMore();
    expect(result.appendError.value).toContain('加载更多素材失败');
    expect(result.rows.value).toHaveLength(50);
    expect(result.selected.value).toHaveLength(50);

    // 重试加载后扩展到 100 条，但已选仍保持原先 50 条，不自动勾选新追加项
    await result.retryLoadMore();
    expect(result.appendError.value).toBe('');
    expect(result.rows.value).toHaveLength(100);
    expect(result.selected.value).toHaveLength(50);
    expect(result.allSelected.value).toBe(false);
    unmount();
  });

  it('删除正在播放的素材时自动停播并关闭播放器，取消删除保留勾选状态', async () => {
    const { result, unmount } = await mountAssetLibrary();
    await result.retryCatalog();

    const first = result.rows.value[0];
    result.play(first);
    expect(result.playing(first)).toBe(true);
    expect(audioPlayer.currentTrack.value).not.toBeNull();

    const confirmHost = useConfirmHost();

    // 先测取消批量删除：应保持勾选集合不丢失
    result.batching.value = true;
    result.toggleRowSelection(first);
    expect(result.selected.value).toHaveLength(1);
    const canceledRemove = result.remove();
    await nextTick();
    confirmHost.handleCancel();
    await canceledRemove;
    expect(result.selected.value).toHaveLength(1);
    expect(result.playing(first)).toBe(true);

    // 确认单删正在播放的素材：停止播放并移出列表
    result.exitBatch();
    const confirmedRemove = result.remove(first);
    await nextTick();
    await confirmHost.handleConfirm();
    await confirmedRemove;

    expect(audioPlayer.currentTrack.value).toBeNull();
    expect(audioPlayer.isPlaying.value).toBe(false);
    expect(result.rows.value.some((item) => item.id === first.id)).toBe(false);
    unmount();
  });
});
