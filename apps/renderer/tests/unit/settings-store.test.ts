import { MODEL_PRESETS, getThinkingCapability } from '@foleystage/shared';
import type { SettingsChange, SettingsSnapshot } from '@foleystage/shared';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, getActivePinia, setActivePinia } from 'pinia';
import { createSSRApp, effectScope, h } from 'vue';
import { renderToString } from 'vue/server-renderer';

import { useSpeechDraft } from '@/layouts/components/app-settings/composables/use-speech-draft';
import ModelPanel from '@/layouts/components/app-settings/model-panel.vue';
import {
  createDemoSettingsService,
  createElectronSettingsService,
  resetSettingsService,
  setSettingsService,
} from '@/services';
import { useAppStore, useSettingsStore } from '@/stores';

const renderModelPanel = () =>
  renderToString(
    createSSRApp({
      render: () => h(ModelPanel, { adding: false, browsingPresets: true, proxyOptions: [] }),
    }).use(getActivePinia()!)
  );

describe('S2 设置桥接：读写、失败回滚与串行防乱序', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('桌面设置桥缺失时如实进入 error 状态，绝不回落虚假成功', async () => {
    setSettingsService(createElectronSettingsService());
    const settings = useSettingsStore();

    const loaded = await settings.loadSettings();
    expect(loaded).toBe(false);
    expect(settings.loadStatus).toBe('error');
    expect(settings.loadError).toContain('桌面设置服务暂不可用');
    expect(settings.shouldPromptOnStartup).toBe(false);
  });

  it('读取失败后可点击重试恢复，写入失败完整回滚并保留上次提交快照', async () => {
    setSettingsService(createDemoSettingsService({ delayMs: 0, failReadOnce: true, failApplyOnce: true }));
    const settings = useSettingsStore();

    expect(await settings.loadSettings()).toBe(false);
    expect(settings.loadStatus).toBe('error');

    expect(await settings.loadSettings()).toBe(true);
    expect(settings.loadStatus).toBe('ready');
    expect(settings.globalProxyUrl).toBe('http://127.0.0.1:7897');

    // 首次 apply 模拟失败 -> 原快照完好无损
    await expect(settings.updateGlobalProxy('http://127.0.0.1:9999')).rejects.toThrow('模拟写入设置失败');
    expect(settings.globalProxyUrl).toBe('http://127.0.0.1:7897');

    // 再次提交成功
    await settings.updateGlobalProxy('http://127.0.0.1:9999');
    expect(settings.globalProxyUrl).toBe('http://127.0.0.1:9999');
  });

  it('连续并发提交经由队列串行执行，避免慢响应倒序覆盖最新配置', async () => {
    const inner = createDemoSettingsService({ delayMs: 0 });
    const callOrder: string[] = [];
    let firstApplied = false;

    setSettingsService({
      ...inner,
      async applySettings(change: SettingsChange): Promise<SettingsSnapshot> {
        callOrder.push(change.type === 'globalProxy' ? change.url : change.type);
        if (!firstApplied) {
          firstApplied = true;
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
        return inner.applySettings(change);
      },
    });

    const settings = useSettingsStore();
    await settings.loadSettings();

    const first = settings.updateGlobalProxy('http://127.0.0.1:8001');
    const second = settings.updateGlobalProxy('http://127.0.0.1:8002');
    await Promise.all([first, second]);

    expect(callOrder).toEqual(['http://127.0.0.1:8001', 'http://127.0.0.1:8002']);
    expect(settings.globalProxyUrl).toBe('http://127.0.0.1:8002');
  });
});

describe('设置中心：模型分组、首次添加、移除回退与密钥隔离', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
    await useSettingsStore().loadSettings();
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('初始 activeModelId 为 null 且八个快捷预设严格来自共享 MODEL_PRESETS', () => {
    const settings = useSettingsStore();
    expect(settings.needsFirstModel).toBe(true);
    expect(settings.activeModelId).toBeNull();
    expect(settings.configuredModels).toHaveLength(0);
    expect(settings.modelOptions).toHaveLength(0);

    expect(settings.presetTemplates.map((item) => item.provider)).not.toContain('ollama');
    expect(settings.presetModels.map((item) => item.provider)).not.toContain('ollama');
    expect(settings.presetTemplates.map((item) => item.provider)).toContain('custom');
    const starterLabels = settings.presetTemplates
      .filter((item) => item.provider !== 'custom')
      .map((item) => item.label);
    expect(starterLabels).toEqual([
      'DeepSeek',
      'Kimi',
      '豆包',
      'GLM',
      'MiniMax',
      'Gemini',
      'OpenAI GPT',
      'Claude Opus',
    ]);
    expect(settings.presetTemplates.find((item) => item.provider === 'deepseek')?.model).toBe(
      MODEL_PRESETS.deepseek[1]
    );
  });

  it('未配置预设显示默认名称，保存和重开后使用自定义名称，连通反馈可见且不回显密钥', async () => {
    const settings = useSettingsStore();
    const initial = await renderModelPanel();
    expect(initial).toMatch(/<input[^>]*aria-label="显示名称"[^>]*value="DeepSeek"/);
    expect(initial).not.toContain('Ollama');
    expect(initial).toContain('仅查询模型目录');
    await settings.updateModel('deepseek', { label: '  剧本初稿  ' });
    expect(settings.getModelById('deepseek')?.configured).toBe(true);
    expect(settings.getModelById('deepseek')?.label).toBe('剧本初稿');
    const failed = await settings.testModelConnection('deepseek');
    expect(failed.ok).toBe(false);
    expect(await renderModelPanel()).toContain(failed.message);

    await settings.updateModel('deepseek', { apiKey: 'demo-llm-private-key' });
    await settings.activateModel('deepseek');
    await settings.setThinkingEffort('high');
    await settings.updateModel('deepseek', { label: '导演主力' });
    setActivePinia(createPinia());
    const reopened = useSettingsStore();
    await reopened.loadSettings();
    expect(reopened.activeModel).toMatchObject({
      id: 'deepseek',
      label: '导演主力',
      hasKey: true,
      preset: true,
      effort: 'high',
    });
    expect(reopened.modelOptions[0].label).toBe('导演主力');
    const passed = await reopened.testModelConnection('deepseek');
    expect(passed.ok).toBe(true);
    const html = await renderModelPanel();
    expect(html).toMatch(/<input[^>]*aria-label="显示名称"[^>]*value="导演主力"/);
    expect(html).toContain(passed.message);
    expect(html).not.toContain('demo-llm-private-key');
  });

  it('个人兼容模型与预设共用名称校验，留空默认使用模型 ID，校验失败不影响原配置', async () => {
    const settings = useSettingsStore();
    const id = await settings.addModel('custom', {
      label: 'My Model',
      model: 'custom-chat',
      baseUrl: 'https://example.test/v1',
      apiKey: 'demo',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    await expect(settings.updateModel('deepseek', { label: 'my model' })).rejects.toThrow('名称已存在');
    await expect(settings.updateModel(id, { label: 'kIMi' })).rejects.toThrow('名称已存在');
    await expect(settings.updateModel(id, { label: '名'.repeat(61) })).rejects.toThrow('60');
    expect(settings.getModelById(id)?.label).toBe('My Model');
    await settings.updateModel(id, { label: 'my model' });
    expect(settings.activeModel?.label).toBe('my model');
    await settings.updateModel(id, { label: ' ' });
    expect(settings.activeModel).toMatchObject({ label: 'custom-chat', hasKey: true, provider: 'custom' });
    await settings.updateModel('deepseek', { label: '', model: 'deepseek-chat' });
    expect(settings.getModelById('deepseek')?.label).toBe('deepseek-chat');
  });

  it('历史 Ollama 以个人配置保留，可改名、免密启用并在增删其他模型后继续使用', async () => {
    const settings = useSettingsStore();
    const legacy = {
      ...settings.presetModels[0],
      id: 'ollama',
      provider: 'ollama' as const,
      label: '本地模型',
      preset: false,
      configured: true,
      model: 'qwen3:14b',
      baseUrl: 'http://127.0.0.1:11434',
      capability: getThinkingCapability('ollama', 'qwen3:14b'),
    };
    setSettingsService(
      createDemoSettingsService({
        initialSnapshot: { ...settings.snapshot, models: [legacy, ...settings.models], activeModelId: legacy.id },
      })
    );
    await settings.loadSettings();
    expect(settings.isLlmReady).toBe(true);
    expect(settings.personalModels.map((item) => item.id)).toEqual(['ollama']);
    expect(settings.presetModels.map((item) => item.provider)).not.toContain('ollama');
    await settings.updateModel(legacy.id, { label: '离线导演' });
    await expect(settings.updateModel(legacy.id, { apiKey: 'not-allowed' })).rejects.toThrow('无需 API Key');
    const other = await settings.addModel('custom', {
      label: '测试服务',
      model: 'local',
      baseUrl: 'http://localhost:8000',
      apiKey: '',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    await settings.removeModel(other);
    expect(settings.activeModel).toMatchObject({ id: 'ollama', label: '离线导演', hasKey: false });
    expect(await renderModelPanel()).toContain('本机 Ollama 免密运行');
  });

  it('首个个人模型自动启用，后续新增不抢占默认项，移除按 S2 规则回退且预设不可删', async () => {
    const settings = useSettingsStore();

    const firstId = await settings.addModel('deepseek', {
      label: 'DeepSeek 主力',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-local-key-1',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    expect(settings.activeModelId).toBe(firstId);
    expect(settings.needsFirstModel).toBe(false);

    const secondId = await settings.addModel('kimi', {
      label: 'Kimi 剧本',
      model: 'moonshot-v1-32k',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'demo-local-key-2',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    expect(settings.activeModelId).toBe(firstId);

    const thirdId = await settings.addModel('gemini', {
      label: 'Gemini 审稿',
      model: 'gemini-2.5-pro',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'demo-local-key-3',
      proxyMode: 'global',
      customProxyUrl: '',
    });
    expect(settings.activeModelId).toBe(firstId);

    // 预设不可移除
    await expect(settings.removeModel('deepseek')).rejects.toThrow('预设模型不可移除');

    // 移除未启用模型不影响当前默认模型
    await settings.removeModel(thirdId);
    expect(settings.activeModelId).toBe(firstId);

    // 移除当前默认个人模型 -> 回退到剩余个人模型第一项
    await settings.removeModel(firstId);
    expect(settings.activeModelId).toBe(secondId);

    // 移除最后一个个人模型（且无已配置预设）-> 回到 null 首次添加态
    await settings.removeModel(secondId);
    expect(settings.activeModelId).toBeNull();
    expect(settings.needsFirstModel).toBe(true);
  });

  it('密钥永不回显：快照仅含 hasKey，省略 apiKey 保留旧密钥，改地址须重填或显式清除', async () => {
    const settings = useSettingsStore();

    const id = await settings.addModel('deepseek', {
      label: 'DeepSeek 密钥测试',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'secret-never-echo-token',
      proxyMode: 'direct',
      customProxyUrl: '',
    });

    // 快照中绝不包含任何明文密钥字段或密钥内容
    const serialized = JSON.stringify(settings.snapshot);
    expect(serialized).not.toContain('secret-never-echo-token');
    expect(serialized).not.toContain('"apiKey"');
    expect(settings.getModelById(id)?.hasKey).toBe(true);

    // 未修改密钥时省略 apiKey -> 保留原密钥
    await settings.updateModel(id, { proxyMode: 'global', customProxyUrl: '' });
    expect(settings.getModelById(id)?.hasKey).toBe(true);

    // 更改接口地址但未提供 apiKey -> 主进程/S2 规则拒绝
    await expect(settings.updateModel(id, { baseUrl: 'https://proxy.example.com/v1' })).rejects.toThrow(
      '接口地址已更改，请重新填写或清除密钥'
    );
    expect(settings.getModelById(id)?.baseUrl).toBe('https://api.deepseek.com/v1');

    // 显式清空密钥（apiKey: ''）可同时改地址并置 hasKey 为 false
    await settings.updateModel(id, { baseUrl: 'https://proxy.example.com/v1', apiKey: '' });
    expect(settings.getModelById(id)?.baseUrl).toBe('https://proxy.example.com/v1');
    expect(settings.getModelById(id)?.hasKey).toBe(false);

    // 旧配置仍可编辑，但不再提供新建入口。
    await expect(
      settings.addModel('ollama', {
        label: '本机 Ollama',
        model: 'qwen3:14b',
        baseUrl: 'http://127.0.0.1:11434',
        apiKey: '',
        proxyMode: 'direct',
        customProxyUrl: '',
      })
    ).rejects.toThrow('不再支持新增');
  });

  it('校验重名（大小写不敏感）、无效地址，以及测试失败后修改清除状态并重试通过', async () => {
    setSettingsService(createDemoSettingsService({ delayMs: 0, failLlmTestOnce: true }));
    const settings = useSettingsStore();
    await settings.loadSettings();

    const id = await settings.addModel('deepseek', {
      label: 'My Model A',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-key-a',
      proxyMode: 'direct',
      customProxyUrl: '',
    });

    await expect(
      settings.addModel('kimi', {
        label: 'my model a',
        model: 'moonshot-v1-32k',
        baseUrl: 'https://api.moonshot.cn/v1',
        apiKey: '',
        proxyMode: 'direct',
        customProxyUrl: '',
      })
    ).rejects.toThrow('名称已存在');

    await expect(
      settings.addModel('custom', {
        label: '非法地址',
        model: 'm1',
        baseUrl: 'ftp://invalid-host',
        apiKey: '',
        proxyMode: 'direct',
        customProxyUrl: '',
      })
    ).rejects.toThrow('有效的 HTTP 或 HTTPS 接口地址');

    const failed = await settings.testModelConnection(id);
    expect(failed.ok).toBe(false);
    expect(settings.getModelTestState(id).status).toBe('error');

    await settings.updateModel(id, { model: 'deepseek-chat' });
    expect(settings.getModelTestState(id).status).toBe('idle');

    const passed = await settings.testModelConnection(id);
    expect(passed.ok).toBe(true);
    expect(settings.getModelTestState(id).status).toBe('ok');
  });
});

describe('思考强度与共享能力：各模型独立记忆、跟随默认与动态档位', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
    await useSettingsStore().loadSettings();
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('档位严格对齐共享 getThinkingCapability，切换模型各自独立记忆思考强度', async () => {
    const settings = useSettingsStore();

    const deepseekId = await settings.addModel('deepseek', {
      label: 'DeepSeek 主力',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-key-ds',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    const glmId = await settings.addModel('glm', {
      label: 'GLM 助手',
      model: 'glm-4.5',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      apiKey: 'demo-key-glm',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    const kimiId = await settings.addModel('kimi', {
      label: 'Kimi 普通版',
      model: 'moonshot-v1-32k',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'demo-key-kimi',
      proxyMode: 'direct',
      customProxyUrl: '',
    });

    expect(settings.getModelById(deepseekId)?.capability).toEqual(getThinkingCapability('deepseek', 'deepseek-flash'));
    expect(settings.getModelById(glmId)?.capability).toEqual(getThinkingCapability('glm', 'glm-4.5'));
    expect(settings.getModelById(kimiId)?.capability).toEqual(getThinkingCapability('kimi', 'moonshot-v1-32k'));

    // 默认 effort 为 null（跟随模型默认）
    expect(settings.activeModel?.id).toBe(deepseekId);
    expect(settings.activeModel?.effort).toBeNull();

    // DeepSeek 设为 max
    await settings.setThinkingEffort('max');
    expect(settings.activeModel?.effort).toBe('max');

    // 切到 GLM 并设为 off（两档开关）
    await settings.activateModel(glmId);
    expect(settings.activeModel?.effort).toBeNull();
    await settings.setThinkingEffort('off');
    expect(settings.activeModel?.effort).toBe('off');

    // GLM 不支持 max，提交应被拒绝且原值不受影响
    await expect(settings.setThinkingEffort('max')).rejects.toThrow('不支持此思考档位');
    expect(settings.activeModel?.effort).toBe('off');

    // 切到无思考能力的 Kimi
    await settings.activateModel(kimiId);
    expect(settings.activeModel?.capability.levels).toEqual([]);
    await expect(settings.setThinkingEffort('high')).rejects.toThrow('不支持此思考档位');

    // 切回 DeepSeek 与 GLM，各自保留独立记忆
    await settings.activateModel(deepseekId);
    expect(settings.activeModel?.effort).toBe('max');
    await settings.activateModel(glmId);
    expect(settings.activeModel?.effort).toBe('off');

    // 恢复默认（null）
    await settings.setThinkingEffort(null);
    expect(settings.activeModel?.effort).toBeNull();
  });

  it('修改模型 ID 会重算 capability 并重置 effort 为 null', async () => {
    const settings = useSettingsStore();

    const id = await settings.addModel('deepseek', {
      label: 'DeepSeek 动态切换',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'demo-key-ds',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    await settings.setThinkingEffort('high', id);
    expect(settings.getModelById(id)?.effort).toBe('high');

    // 换为普通模型型号 -> 思考强度重置为 null，能力同步更新
    await settings.updateModel(id, { model: 'deepseek-chat' });
    expect(settings.getModelById(id)?.effort).toBeNull();
    expect(settings.getModelById(id)?.capability).toEqual(getThinkingCapability('deepseek', 'deepseek-chat'));
  });
});

describe('设置中心：百炼语音草稿、密钥不回显与北京空间校验', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
    await useSettingsStore().loadSettings();
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('仅方舟凭据不通过音色库检查，移除后恢复待配置', async () => {
    const settings = useSettingsStore();
    await settings.saveArk({ apiKey: 'test-ark-only', proxyMode: 'direct', customProxyUrl: '' });
    expect(settings.isArkReady).toBe(false);
    expect(settings.isQwenReady).toBe(false);
    expect(JSON.stringify(settings.snapshot)).not.toContain('test-ark-only');
    expect((await settings.preflightSpeech('ark')).ok).toBe(false);
    expect((await settings.preflightSpeech('qwen')).ok).toBe(false);
    await settings.removeArk();
    expect(settings.isArkReady).toBe(false);
  });

  it('测试连通只校验本次草稿不落库；拒绝纯数字或 sk- 空间 ID', async () => {
    const settings = useSettingsStore();
    expect(settings.isQwenReady).toBe(false);

    const invalidResult = await settings.testSpeechConnection({
      workspaceId: '123456',
      apiKey: 'demo-speech-key',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.message).toContain('北京业务空间');

    const okResult = await settings.testSpeechConnection({
      workspaceId: 'llm-demo-beijing',
      apiKey: 'demo-speech-key',
      proxyMode: 'direct',
      customProxyUrl: '',
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.message).toContain('未保存');
    expect(settings.isQwenReady).toBe(false);
    expect(settings.speech.workspaceId).toBe('');
    expect(settings.speech.hasKey).toBe(false);
  });

  it('语音草稿保存后清空临时密钥，再次编辑不回显旧密钥且留空可保留原密钥，取消彻底恢复', async () => {
    const scope = effectScope();
    const settings = useSettingsStore();

    await scope.run(async () => {
      const controller = useSpeechDraft();
      expect(controller.isReadOnly.value).toBe(false);
      expect(controller.canSave.value).toBe(false);

      // 首次配置：填写北京空间 URL 与密钥并测试（测试不落库）
      controller.updateDraft({
        workspaceId: 'https://llm-beijing-01.cn-beijing.maas.aliyuncs.com/v1',
        apiKey: 'secret-speech-never-echo',
      });
      expect(controller.canSave.value).toBe(true);

      await controller.runConnectionTest();
      expect(controller.testStatus.value).toBe('ok');
      expect(settings.isQwenReady).toBe(false);

      // 显式保存 -> 归一化空间 ID、进入只读态、清空草稿明文密钥、快照不含明文密钥
      await controller.saveDraft();
      expect(settings.isQwenReady).toBe(true);
      expect(settings.speech.workspaceId).toBe('llm-beijing-01');
      expect(settings.speech.hasKey).toBe(true);
      expect(controller.isReadOnly.value).toBe(true);
      expect(controller.draft.value.apiKey).toBe('');
      expect(JSON.stringify(settings.snapshot)).not.toContain('secret-speech-never-echo');

      // 再次编辑 -> apiKey 必须为空（不回显），修改空间名不填密钥仍可保存并保留旧密钥
      controller.startEdit();
      expect(controller.draft.value.apiKey).toBe('');
      expect(controller.isDirty.value).toBe(false);
      controller.updateDraft({ workspaceId: 'llm-beijing-02' });
      expect(controller.isDirty.value).toBe(true);
      expect(controller.canSave.value).toBe(true);

      await controller.saveDraft();
      expect(settings.speech.workspaceId).toBe('llm-beijing-02');
      expect(settings.speech.hasKey).toBe(true);
      expect(controller.isReadOnly.value).toBe(true);

      // 再次编辑并填写临时密钥，点击取消 -> 清空临时密钥且不改动已保存数据
      controller.startEdit();
      controller.updateDraft({ workspaceId: 'llm-unsaved-99', apiKey: 'temp-key-discard' });
      controller.cancelEdit();
      expect(controller.isReadOnly.value).toBe(true);
      expect(controller.draft.value.workspaceId).toBe('llm-beijing-02');
      expect(controller.draft.value.apiKey).toBe('');
      expect(settings.speech.workspaceId).toBe('llm-beijing-02');
    });

    scope.stop();
  });
});

describe('设置中心：导出默认项、工作目录、启动提示、缓存与更新模拟', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
    await useSettingsStore().loadSettings();
  });

  afterEach(() => {
    resetSettingsService();
  });

  it('导出默认项、工作根目录和跳过启动提示均通过 S2 持久化', async () => {
    const app = useAppStore();
    const settings = useSettingsStore();

    expect(settings.exportConfig).toEqual({
      defaultFormat: 'wav',
      defaultLoudness: '-16',
      exportLrcSubtitle: true,
    });

    await settings.updateExportConfig({
      defaultFormat: 'mp3_320',
      defaultLoudness: 'raw',
      exportLrcSubtitle: false,
    });
    expect(settings.snapshot.exportFormat).toBe('mp3_320');
    expect(settings.snapshot.loudnessTarget).toBeNull();
    expect(settings.snapshot.withLrc).toBe(false);

    await settings.updateWorkspaceRoot('  E:\\AudioWork\\\\  ');
    expect(app.workspaceRoot).toBe('E:\\AudioWork');

    await settings.resetWorkspaceRoot();
    expect(app.workspaceRoot).toBe('D:\\FoleyStage');

    expect(settings.shouldPromptOnStartup).toBe(true);
    settings.dismissStartupCheck(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(settings.snapshot.skipStartupCheck).toBe(true);
    expect(settings.shouldPromptOnStartup).toBe(false);
  });

  it('缓存清理与检查更新保持独立本地模拟（失败保留并支持重试）', async () => {
    setSettingsService(
      createDemoSettingsService({
        delayMs: 0,
        failClearCacheOnce: true,
        updateOutcome: 'error',
      })
    );
    const settings = useSettingsStore();
    await settings.loadSettings();

    const initialBytes = settings.cacheBytes;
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
