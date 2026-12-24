import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope } from 'vue';

import { useSpeechDraft } from '@/layouts/components/app-settings/composables/use-speech-draft';
import { createDemoSettingsService, resetSettingsService, setSettingsService } from '@/services';
import { useAppStore, useSettingsStore } from '@/stores';

describe('设置中心：模型管理首次启用、全局单选与移除回退', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('初始未配置且六大预设按 DeepSeek、Kimi、豆包、GLM、MiniMax、Gemini 排列', () => {
    const settings = useSettingsStore();
    expect(settings.needsFirstModel).toBe(true);
    const starterLabels = settings.llmPresets
      .filter((preset) => preset.id !== 'ollama' && preset.id !== 'custom')
      .map((preset) => preset.label);
    expect(starterLabels).toEqual(['DeepSeek', 'Kimi', '豆包', 'GLM', 'MiniMax', 'Gemini']);
  });

  it('首个新增模型自动启用，后续新增不切换默认模型；移除按 PRD 规则回退', () => {
    const settings = useSettingsStore();

    const firstId = settings.addLlmModel('deepseek', {
      label: 'DeepSeek 主力',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-key-1',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    expect(settings.activeLlmProviderId).toBe(firstId);
    expect(settings.needsFirstModel).toBe(false);

    const secondId = settings.addLlmModel('kimi', {
      label: 'Kimi 剧本',
      model: 'moonshot-v1-32k',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'demo-key-2',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    // 后续新增保持原启用项不变
    expect(settings.activeLlmProviderId).toBe(firstId);

    const thirdId = settings.addLlmModel('gemini', {
      label: 'Gemini 审稿',
      model: 'gemini-2.5-pro',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'demo-key-3',
      proxyMode: 'global',
      customProxyUrl: '',
    });
    expect(settings.activeLlmProviderId).toBe(firstId);

    // 移除未启用模型保留原启用项
    settings.removeLlmModel(thirdId);
    expect(settings.activeLlmProviderId).toBe(firstId);

    // 移除已启用模型 -> 回退到剩余个人模型第一项（secondId）
    settings.removeLlmModel(firstId);
    expect(settings.activeLlmProviderId).toBe(secondId);
    expect(settings.needsFirstModel).toBe(false);

    // 移除最后一个个人模型 -> 回退到 deepseek 预设，并重新回到首次添加态
    settings.removeLlmModel(secondId);
    expect(settings.activeLlmProviderId).toBe('deepseek');
    expect(settings.needsFirstModel).toBe(true);
  });

  it('校验重复显示名称、无效地址与代理，以及模拟测试失败后重试恢复', async () => {
    setSettingsService(createDemoSettingsService({ delayMs: 0, failLlmTestOnce: true }));
    const settings = useSettingsStore();

    const id = settings.addLlmModel('deepseek', {
      label: '我的模型 A',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-key-a',
      proxyMode: 'direct',
      customProxyUrl: '',
    });

    expect(() =>
      settings.addLlmModel('kimi', {
        label: '我的模型 A',
        model: 'moonshot-v1-32k',
        baseUrl: 'https://api.moonshot.cn/v1',
        apiKey: '',
        proxyMode: 'direct',
        customProxyUrl: '',
      })
    ).toThrow('名称已存在');

    expect(() =>
      settings.addLlmModel('custom', {
        label: '非法地址',
        model: 'm1',
        baseUrl: 'ftp://invalid-host',
        apiKey: '',
        proxyMode: 'direct',
        customProxyUrl: '',
      })
    ).toThrow('有效的 HTTP 或 HTTPS 接口地址');

    // 首次模拟检测失败
    const failed = await settings.testLlmConnection(id);
    expect(failed.ok).toBe(false);
    expect(settings.getLlmProvider(id)?.lastTestStatus).toBe('error');

    // 修改字段立即清除旧测试状态
    settings.updateLlmProvider(id, { model: 'deepseek-reasoner' });
    expect(settings.getLlmProvider(id)?.lastTestStatus).toBe('idle');

    // 再次重试通过
    const passed = await settings.testLlmConnection(id);
    expect(passed.ok).toBe(true);
    expect(settings.getLlmProvider(id)?.lastTestStatus).toBe('ok');
    expect(passed.message).toContain('模拟');
  });
});

describe('设置中心：语音服务保存/取消语义、测试不保存与代理校验', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('测试连通只检查本次输入，不保存配置、不改变已配置状态', async () => {
    const settings = useSettingsStore();
    expect(settings.isQwenReady).toBe(false);
    expect(settings.qwenTts.proxyMode).toBe('direct');

    const result = await settings.testQwenConnection({
      workspaceId: 'ws-draft-01',
      apiKey: 'demo-draft-key',
      proxyMode: 'direct',
      customProxyUrl: '',
    });

    expect(result.ok).toBe(true);
    expect(result.message).toContain('未保存');
    // 已保存配置仍为空，未被测试副作用写入
    expect(settings.isQwenReady).toBe(false);
    expect(settings.qwenTts.workspaceId).toBe('');
    expect(settings.qwenTts.apiKey).toBe('');
  });

  it('显式保存生效，代理无效时拒绝保存并保留原有有效配置', () => {
    const settings = useSettingsStore();

    settings.saveQwenTts({
      workspaceId: '  ws-beijing-01  ',
      apiKey: '  demo-qwen-key  ',
      proxyMode: 'direct',
      customProxyUrl: '',
    });

    expect(settings.isQwenReady).toBe(true);
    expect(settings.qwenTts.workspaceId).toBe('ws-beijing-01');
    expect(settings.qwenTts.apiKey).toBe('demo-qwen-key');

    // 清空全局代理后尝试以全局代理保存，应报错指向“网络代理”且不破坏原配置
    settings.updateGlobalProxy('');
    expect(() =>
      settings.saveQwenTts({
        workspaceId: 'ws-beijing-02',
        apiKey: 'demo-qwen-key-2',
        proxyMode: 'global',
        customProxyUrl: '',
      })
    ).toThrow('网络代理');

    expect(settings.qwenTts.workspaceId).toBe('ws-beijing-01');
    expect(settings.qwenTts.proxyMode).toBe('direct');
  });

  it('语音草稿支持编辑未保存、取消恢复原值、测试不保存且改值清除旧测试结果', async () => {
    const scope = effectScope();
    const settings = useSettingsStore();

    await scope.run(async () => {
      const controller = useSpeechDraft();

      // 待配置状态下填写草稿并测试：测试通过但不保存
      expect(controller.isReadOnly.value).toBe(false);
      expect(controller.canSave.value).toBe(false);

      controller.updateDraft({ workspaceId: 'ws-first', apiKey: 'demo-key-first' });
      expect(controller.canSave.value).toBe(true);
      await controller.runConnectionTest();
      expect(controller.testStatus.value).toBe('ok');
      expect(settings.isQwenReady).toBe(false);

      // 显式保存后转为只读态
      controller.saveDraft();
      expect(settings.isQwenReady).toBe(true);
      expect(controller.isReadOnly.value).toBe(true);
      expect(controller.testStatus.value).toBe('idle');

      // 进入编辑、修改草稿、测试草稿，再点击取消 -> 彻底恢复原保存配置
      controller.startEdit();
      expect(controller.isReadOnly.value).toBe(false);
      expect(controller.isDirty.value).toBe(false);
      expect(controller.canSave.value).toBe(false);

      controller.updateDraft({ workspaceId: 'ws-unsaved', proxyMode: 'global' });
      expect(controller.isDirty.value).toBe(true);
      expect(controller.canSave.value).toBe(true);

      await controller.runConnectionTest();
      expect(controller.testStatus.value).toBe('ok');
      // 再次编辑输入立即清空旧测试结果
      controller.updateDraft({ workspaceId: 'ws-unsaved-2' });
      expect(controller.testStatus.value).toBe('idle');

      controller.cancelEdit();
      expect(controller.isReadOnly.value).toBe(true);
      expect(controller.draft.value.workspaceId).toBe('ws-first');
      expect(controller.draft.value.proxyMode).toBe('direct');
      expect(settings.qwenTts.workspaceId).toBe('ws-first');
      expect(settings.qwenTts.proxyMode).toBe('direct');
    });

    scope.stop();
  });
});

describe('设置中心：导出默认值、存储路径规范化、缓存清理与检查更新', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('导出默认 WAV、-16 LUFS、开启 LRC 字幕，并正确规范化工作根目录', () => {
    const app = useAppStore();
    const settings = useSettingsStore();

    expect(settings.exportConfig).toEqual({
      defaultFormat: 'wav',
      defaultLoudness: '-16',
      exportLrcSubtitle: true,
    });

    settings.updateWorkspaceRoot('  E:\\AudioWork\\\\  ');
    expect(app.workspaceRoot).toBe('E:\\AudioWork');

    settings.updateWorkspaceRoot('   ');
    expect(app.workspaceRoot).toBe('D:\\FoleyStage');
  });

  it('缓存模拟清理支持失败保留占用与重试清空，检查更新覆盖可用与失败重试状态', async () => {
    setSettingsService(
      createDemoSettingsService({
        delayMs: 0,
        failClearCacheOnce: true,
        updateOutcome: 'error',
      })
    );
    const settings = useSettingsStore();
    const initialBytes = settings.cacheBytes;
    expect(initialBytes).toBeGreaterThan(0);

    await expect(settings.clearAudioCache()).rejects.toThrow('模拟清理失败');
    expect(settings.cacheBytes).toBe(initialBytes);

    const freed = await settings.clearAudioCache();
    expect(freed).toBe(initialBytes);
    expect(settings.cacheBytes).toBe(0);

    await settings.checkForUpdates();
    expect(settings.updateStatus).toBe('error');

    await settings.checkForUpdates();
    expect(settings.updateStatus).toBe('current');

    setSettingsService(
      createDemoSettingsService({ delayMs: 0, updateOutcome: 'available', availableVersion: '0.2.0' })
    );
    await settings.checkForUpdates();
    expect(settings.updateStatus).toBe('available');
    expect(settings.updateLatestVersion).toBe('0.2.0');
  });
});
