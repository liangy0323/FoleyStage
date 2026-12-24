import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { createRenderer, createSSRApp, effectScope, h, nextTick, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';

import EffortPicker from '@/components/business/ai-prompt-bar/effort-picker.vue';
import AiPromptBar from '@/components/business/ai-prompt-bar/index.vue';
import VoicePromptAssistant from '@/components/business/voice-design-dialog/voice-prompt-assistant.vue';
import { useClickOutside, useEscapeStack } from '@/composables';
import { createDemoSettingsService, resetSettingsService, setSettingsService } from '@/services';
import { useAppStore, useSettingsStore } from '@/stores';
import type { AiPromptSendOptions } from '@/types';

interface VNodeHost {
  kind: 'element' | 'text' | 'comment';
  tag: string;
  props: Record<string, unknown>;
  listeners: Record<string, Array<(event: unknown) => void>>;
  children: VNodeHost[];
  parent: VNodeHost | null;
  text: string;
  value: string;
  composing: boolean;
  focused: boolean;
  addEventListener: (type: string, handler: (event: unknown) => void) => void;
  removeEventListener: (type: string, handler: (event: unknown) => void) => void;
  dispatchEvent: (event: { type?: string }) => boolean;
  focus: (options?: FocusOptions) => void;
  scrollTo: (x: number, y: number) => void;
  closest: () => null;
  getBoundingClientRect: () => DOMRect;
  getRootNode: () => { activeElement: null };
  ownerDocument: { body: { offsetHeight: number } };
  querySelector: () => null;
  contains: (target: unknown) => boolean;
  classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    contains: (name: string) => boolean;
  };
}

class StubDocument {}
class StubShadowRoot {}

const createClassList = (getClass: () => string, setClass: (value: string) => void): VNodeHost['classList'] => ({
  add(...names: string[]) {
    const set = new Set(getClass().split(/\s+/).filter(Boolean));
    for (const name of names) set.add(name);
    setClass([...set].join(' '));
  },
  remove(...names: string[]) {
    const set = new Set(getClass().split(/\s+/).filter(Boolean));
    for (const name of names) set.delete(name);
    setClass([...set].join(' '));
  },
  contains(name: string) {
    return getClass().split(/\s+/).includes(name);
  },
});

const teleportBody = {
  kind: 'element' as const,
  tag: 'body',
  props: {} as Record<string, unknown>,
  listeners: {} as Record<string, Array<(event: unknown) => void>>,
  children: [] as VNodeHost[],
  parent: null as VNodeHost | null,
  text: '',
  value: '',
  composing: false,
  focused: false,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => true,
  focus: () => undefined,
  scrollTo: () => undefined,
  closest: () => null,
  getBoundingClientRect: () =>
    ({
      x: 0,
      y: 0,
      top: 0,
      bottom: 860,
      left: 0,
      right: 1360,
      width: 1360,
      height: 860,
      toJSON: () => ({}),
    }) as DOMRect,
  getRootNode: () => ({ activeElement: null }),
  ownerDocument: { body: { offsetHeight: 0 } },
  querySelector: () => null,
  contains: () => false,
  classList: createClassList(
    () => '',
    () => undefined
  ),
} satisfies VNodeHost;

const createHostNode = (kind: VNodeHost['kind'], tag: string, text = ''): VNodeHost => {
  const node: VNodeHost = {
    kind,
    tag,
    props: {},
    listeners: {},
    children: [],
    parent: null,
    text,
    value: '',
    composing: false,
    focused: false,
    addEventListener(type, handler) {
      const key = type.toLowerCase();
      const list = node.listeners[key] ?? [];
      list.push(handler);
      node.listeners[key] = list;
    },
    removeEventListener(type, handler) {
      const key = type.toLowerCase();
      const list = node.listeners[key];
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      if (event?.type) {
        emitHostEvent(node, event.type);
      }
      return true;
    },
    focus() {
      node.focused = true;
    },
    scrollTo() {
      return undefined;
    },
    closest() {
      return null;
    },
    getBoundingClientRect() {
      return {
        x: 100,
        y: 400,
        top: 400,
        bottom: 428,
        left: 100,
        right: 180,
        width: 80,
        height: 28,
        toJSON: () => ({}),
      };
    },
    getRootNode() {
      return { activeElement: null };
    },
    ownerDocument: { body: { offsetHeight: 0 } },
    querySelector() {
      return null;
    },
    contains(target) {
      return target === node;
    },
    classList: createClassList(
      () => (typeof node.props.class === 'string' ? node.props.class : ''),
      (value) => {
        node.props.class = value;
      }
    ),
  };
  return node;
};

const testRenderer = createRenderer<VNodeHost, VNodeHost>({
  patchProp(el, key, prevValue, nextValue) {
    if (key.startsWith('on') && key.length > 2) {
      const eventName = key.slice(2).toLowerCase();
      if (typeof prevValue === 'function') {
        el.removeEventListener(eventName, prevValue as (event: unknown) => void);
      }
      if (typeof nextValue === 'function') {
        el.addEventListener(eventName, nextValue as (event: unknown) => void);
      }
      return;
    }
    if (key === 'value') {
      el.value = nextValue === null || nextValue === undefined ? '' : String(nextValue);
    }
    if (nextValue === null || nextValue === undefined) {
      delete el.props[key];
    } else {
      el.props[key] = nextValue;
    }
  },
  insert(child, parent, anchor) {
    if (child.parent) {
      const oldIndex = child.parent.children.indexOf(child);
      if (oldIndex !== -1) child.parent.children.splice(oldIndex, 1);
    }
    child.parent = parent;
    if (anchor) {
      const idx = parent.children.indexOf(anchor);
      if (idx !== -1) {
        parent.children.splice(idx, 0, child);
        return;
      }
    }
    parent.children.push(child);
  },
  remove(child) {
    if (!child.parent) return;
    const idx = child.parent.children.indexOf(child);
    if (idx !== -1) child.parent.children.splice(idx, 1);
    child.parent = null;
  },
  createElement(type) {
    return createHostNode('element', type);
  },
  createText(text) {
    return createHostNode('text', '#text', text);
  },
  createComment(text) {
    return createHostNode('comment', '#comment', text);
  },
  setText(node, text) {
    node.text = text;
  },
  setElementText(node, text) {
    node.children = [];
    node.text = text;
  },
  parentNode(node) {
    return node.parent;
  },
  nextSibling(node) {
    if (!node.parent) return null;
    const idx = node.parent.children.indexOf(node);
    return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null;
  },
  querySelector() {
    return teleportBody;
  },
});

const findNodes = (root: VNodeHost, predicate: (node: VNodeHost) => boolean): VNodeHost[] => {
  const matched: VNodeHost[] = [];
  const walk = (node: VNodeHost): void => {
    if (predicate(node)) matched.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return matched;
};

const getTextContent = (node: VNodeHost): string => {
  if (node.kind === 'text') return node.text;
  if (node.children.length === 0) return node.text;
  return node.children.map((child) => getTextContent(child)).join('');
};

const emitHostEvent = (node: VNodeHost, eventName: string, payload: Record<string, unknown> = {}): void => {
  const listeners = node.listeners[eventName.toLowerCase()] ?? [];
  const eventObject = { target: node, ...payload };
  for (const fn of [...listeners]) {
    fn(eventObject);
  }
};

const hasClass = (node: VNodeHost, className: string): boolean => {
  const raw = node.props.class;
  if (typeof raw === 'string') return raw.split(/\s+/).includes(className);
  return false;
};

const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await nextTick();
  await Promise.resolve();
  await nextTick();
};

const installDomStubs = (): (() => void) => {
  const globals = globalThis as Record<string, unknown>;
  const prevDocument = globals.Document;
  const prevShadowRoot = globals.ShadowRoot;
  const prevWindow = globals.window;
  const prevRaf = globalThis.requestAnimationFrame;

  globals.Document = StubDocument;
  globals.ShadowRoot = StubShadowRoot;
  globals.window = {
    innerWidth: 1360,
    innerHeight: 860,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getComputedStyle: () => ({
      transitionDelay: '0s',
      transitionDuration: '0s',
      animationDelay: '0s',
      animationDuration: '0s',
    }),
  };
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  }) as typeof requestAnimationFrame;

  return () => {
    globals.Document = prevDocument;
    globals.ShadowRoot = prevShadowRoot;
    globals.window = prevWindow;
    globalThis.requestAnimationFrame = prevRaf;
  };
};

describe('全局统一 AI 输入框：未配置引导、思考档位、输入法防误发与停止控制', () => {
  let pinia: ReturnType<typeof createPinia>;
  let restoreDom: (() => void) | null = null;

  beforeEach(async () => {
    restoreDom = installDomStubs();
    pinia = createPinia();
    setActivePinia(pinia);
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
    await useSettingsStore().loadSettings();
  });

  afterEach(() => {
    resetSettingsService();
    restoreDom?.();
    restoreDom = null;
  });

  it('未配置模型时引导前往模型设置、隐藏思考控件、不渲染无功能麦克风或附件按钮，且预留 context/tools 插槽', async () => {
    const text = ref('');
    const app = createSSRApp({
      render: () =>
        h(
          AiPromptBar,
          {
            modelValue: text.value,
            'onUpdate:modelValue': (val: string) => {
              text.value = val;
            },
            label: '测试 AI 输入',
            placeholder: '输入指令',
          },
          {
            context: () => h('span', { class: 'slot-context-marker' }, '上下文引用'),
            tools: () => h('span', { class: 'slot-tools-marker' }, '扩展工具'),
          }
        ),
    });
    app.use(pinia);

    const html = await renderToString(app);
    expect(html).toContain('前往配置模型');
    expect(html).not.toContain('effort-chip');
    expect(html).toContain('slot-context-marker');
    expect(html).toContain('slot-tools-marker');
    expect(html).not.toContain('语音输入');
    expect(html).not.toContain('添加附件');
  });

  it('支持 Enter 发送、Shift+Enter 换行、空白禁发、中文输入法防误发、切模型保草稿、busy 停止与 focus 暴露', async () => {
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

    await settings.setThinkingEffort('max', deepseekId);

    const text = ref('   ');
    const busy = ref(false);
    const sentRecords: Array<{ text: string; options: AiPromptSendOptions }> = [];
    let stopCount = 0;
    const barRef = ref<{ focus: (options?: FocusOptions) => void } | null>(null);

    const root = createHostNode('element', 'div');
    const app = testRenderer.createApp({
      render: () =>
        h(AiPromptBar, {
          ref: barRef,
          modelValue: text.value,
          'onUpdate:modelValue': (val: string) => {
            text.value = val;
          },
          label: '继续调整声音描述',
          placeholder: '说说想怎么调',
          busy: busy.value,
          onSend: (payload: string, options: AiPromptSendOptions) => {
            sentRecords.push({ text: payload, options });
          },
          onStop: () => {
            stopCount += 1;
          },
        }),
    });
    app.use(pinia);
    app.mount(root);
    await flushMicrotasks();

    const textarea = findNodes(root, (node) => node.tag === 'textarea')[0]!;
    const sendButton = findNodes(root, (node) => hasClass(node, 'ai-prompt-bar__send'))[0]!;
    const effortChip = findNodes(root, (node) => hasClass(node, 'effort-chip'))[0]!;

    // DeepSeek 最高档带 is-max 类且显示“最高”
    expect(hasClass(effortChip, 'is-max')).toBe(true);
    expect(getTextContent(effortChip)).toContain('最高');

    // 空白文本禁发
    expect(sendButton.props.disabled).toBe(true);
    emitHostEvent(sendButton, 'click');
    expect(sentRecords).toHaveLength(0);

    // 输入有效草稿后测试 IME 防误发（isComposing、keyCode 229、compositionstart 期间）
    text.value = '声音再低沉一点';
    await flushMicrotasks();
    expect(sendButton.props.disabled).toBe(false);

    let prevented = false;
    emitHostEvent(textarea, 'keydown', {
      key: 'Enter',
      isComposing: true,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(sentRecords).toHaveLength(0);
    expect(prevented).toBe(false);

    emitHostEvent(textarea, 'keydown', {
      key: 'Enter',
      isComposing: false,
      keyCode: 229,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(sentRecords).toHaveLength(0);

    emitHostEvent(textarea, 'compositionstart');
    emitHostEvent(textarea, 'keydown', {
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(sentRecords).toHaveLength(0);
    emitHostEvent(textarea, 'compositionend');

    // Shift+Enter 换行不发送
    emitHostEvent(textarea, 'keydown', {
      key: 'Enter',
      shiftKey: true,
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(sentRecords).toHaveLength(0);

    // 切换模型（DeepSeek -> GLM -> Kimi）保留草稿且动态切换思考能力展示
    await settings.activateModel(glmId);
    await flushMicrotasks();
    expect(text.value).toBe('声音再低沉一点');
    const glmChip = findNodes(root, (node) => hasClass(node, 'effort-chip'))[0]!;
    expect(getTextContent(glmChip)).toContain('默认思考');

    await settings.activateModel(kimiId);
    await flushMicrotasks();
    expect(text.value).toBe('声音再低沉一点');
    expect(findNodes(root, (node) => hasClass(node, 'effort-chip'))).toHaveLength(0);

    // 切回 DeepSeek -> 记忆仍为 max，纯 Enter 发送附带当前模型与思考档位
    await settings.activateModel(deepseekId);
    await flushMicrotasks();
    emitHostEvent(textarea, 'keydown', {
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(sentRecords).toEqual([
      {
        text: '声音再低沉一点',
        options: {
          providerId: deepseekId,
          model: 'deepseek-flash',
          effort: 'max',
        },
      },
    ]);

    // busy 状态切换为停止按钮，点击触发 stop 而非 send
    busy.value = true;
    await flushMicrotasks();
    const stopButton = findNodes(root, (node) => hasClass(node, 'ai-prompt-bar__send'))[0]!;
    expect(hasClass(stopButton, 'is-busy')).toBe(true);
    expect(stopButton.props['aria-label']).toBe('停止生成');
    expect(stopButton.props.disabled).toBe(false);
    emitHostEvent(stopButton, 'click');
    expect(stopCount).toBe(1);
    expect(sentRecords).toHaveLength(1);

    // 对外暴露 focus()
    textarea.focused = false;
    barRef.value?.focus({ preventScroll: true });
    expect(textarea.focused).toBe(true);

    app.unmount();
  });

  it('未配置模型时点击“前往配置模型”直接打开设置中心的模型栏目', async () => {
    const appStore = useAppStore();
    expect(appStore.isSettingsOpen).toBe(false);

    const text = ref('');
    const root = createHostNode('element', 'div');
    const app = testRenderer.createApp({
      render: () =>
        h(AiPromptBar, {
          modelValue: text.value,
          'onUpdate:modelValue': (val: string) => {
            text.value = val;
          },
          label: '模型引导测试',
          placeholder: '测试',
        }),
    });
    app.use(pinia);
    app.mount(root);
    await flushMicrotasks();

    const guideBtn = findNodes(root, (node) => hasClass(node, 'chat-model-empty'))[0]!;
    emitHostEvent(guideBtn, 'click');
    expect(appStore.isSettingsOpen).toBe(true);
    expect(appStore.settingsTab).toBe('models');

    app.unmount();
  });

  it('思考选择器按 capability.levels 渲染默认态/高档/最高档、28 粒子填充、两档开关与失败回滚', async () => {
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

    teleportBody.children = [];
    const root = createHostNode('element', 'div');
    const app = testRenderer.createApp({
      render: () => (settings.activeModel ? h(EffortPicker, { model: settings.activeModel, disabled: false }) : null),
    });
    app.use(pinia);
    app.mount(root);
    try {
      await flushMicrotasks();

      // 默认态（effort === null）：触发器显示“默认思考”，打开后无滑块圆点、无粒子填充、恢复默认禁用
      const trigger = (): VNodeHost => findNodes(root, (node) => hasClass(node, 'effort-chip'))[0]!;
      expect(getTextContent(trigger())).toContain('默认思考');
      emitHostEvent(trigger(), 'click');
      await flushMicrotasks();

      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel'))).toHaveLength(1);
      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__thumb'))).toHaveLength(0);
      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__fill'))).toHaveLength(0);
      const resetBtn = (): VNodeHost => findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__reset'))[0]!;
      expect(resetBtn().props.disabled).toBe(true);

      // 拖动至高档（index = 2）：出现 28 颗粒子填充层与白色圆形滑块
      const rangeInput = (): VNodeHost => findNodes(teleportBody, (node) => node.tag === 'input')[0]!;
      emitHostEvent(rangeInput(), 'input', { target: { valueAsNumber: 2 } });
      await flushMicrotasks();
      expect(settings.activeModel?.effort).toBe('high');
      expect(getTextContent(trigger())).toContain('高');
      expect(hasClass(trigger(), 'is-max')).toBe(false);
      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__thumb'))).toHaveLength(1);
      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__particle'))).toHaveLength(28);
      expect(resetBtn().props.disabled).toBe(false);

      // 拖动至最高档（index = 3）：触发器与轨道均带 is-max 类
      emitHostEvent(rangeInput(), 'input', { target: { valueAsNumber: 3 } });
      await flushMicrotasks();
      expect(settings.activeModel?.effort).toBe('max');
      expect(getTextContent(trigger())).toContain('最高');
      expect(hasClass(trigger(), 'is-max')).toBe(true);
      const track = findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__track'))[0]!;
      expect(hasClass(track, 'is-max')).toBe(true);

      // 写入失败回滚：模拟 S2 apply 失败后，恢复原最高档且不破坏状态
      const currentSnapshot = settings.snapshot;
      setSettingsService(
        createDemoSettingsService({ delayMs: 0, initialSnapshot: currentSnapshot, failApplyOnce: true })
      );
      emitHostEvent(resetBtn(), 'click');
      await flushMicrotasks();
      expect(settings.activeModel?.effort).toBe('max');
      expect(getTextContent(trigger())).toContain('最高');

      // 重试恢复默认成功 -> effort 回到 null，圆点与粒子层卸载
      emitHostEvent(resetBtn(), 'click');
      await flushMicrotasks();
      expect(settings.activeModel?.effort).toBeNull();
      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__thumb'))).toHaveLength(0);
      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__particle'))).toHaveLength(0);

      // 切换至两档开关模型 GLM：显示“关闭/开启”二元开关，不渲染 range 滑轨
      await settings.activateModel(glmId);
      await flushMicrotasks();
      emitHostEvent(trigger(), 'click');
      await flushMicrotasks();
      expect(findNodes(teleportBody, (node) => hasClass(node, 'effort-panel__choices'))).toHaveLength(1);
      expect(findNodes(teleportBody, (node) => node.tag === 'input')).toHaveLength(0);

      // 点击“关闭”写入 GLM 独立记忆
      const choiceBtns = findNodes(
        teleportBody,
        (node) => node.tag === 'button' && node.parent !== null && hasClass(node.parent, 'effort-panel__choices')
      );
      expect(choiceBtns.map((btn) => getTextContent(btn).trim())).toEqual(['关闭', '开启']);
      emitHostEvent(choiceBtns[0]!, 'click');
      await flushMicrotasks();
      expect(settings.getModelById(glmId)?.effort).toBe('off');
      expect(settings.getModelById(deepseekId)?.effort).toBeNull();
    } finally {
      app.unmount();
      teleportBody.children = [];
    }
  });
});

describe('音色设计 AI 整理提示词：接入 ai-prompt-bar 的多轮整理与停止取消', () => {
  let pinia: ReturnType<typeof createPinia>;
  let restoreDom: (() => void) | null = null;

  beforeEach(async () => {
    restoreDom = installDomStubs();
    pinia = createPinia();
    setActivePinia(pinia);
    setSettingsService(createDemoSettingsService({ delayMs: 0 }));
    await useSettingsStore().loadSettings();
  });

  afterEach(() => {
    resetSettingsService();
    restoreDom?.();
    restoreDom = null;
  });

  it('发送后进入整理态，可中途停止并恢复输入草稿；正常完成后生成新版本并支持版本切换', async () => {
    await useSettingsStore().activateModel('deepseek');
    const draft = ref('已有声音描述');
    const calls: import('@foleystage/shared').AgentRequest[] = [];
    let stops = 0;
    let subscriptions = 0;
    let push: (progress: import('@foleystage/shared').AgentProgress) => void;
    const agent: import('@foleystage/shared').AgentAPI = {
      async pending() {
        return [];
      },
      onProgress(cb) {
        push = cb;
        subscriptions++;
        return () => {
          subscriptions--;
        };
      },
      async start(input) {
        const ref = { operationId: input.operationId, attempt: 1 };
        const n = calls.push(input);
        push({ ...ref, status: 'streaming', phase: 'model', completed: 0, total: null, delta: '生成中' });
        if (n === 2) await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          ...ref,
          state: 'succeeded',
          usage: { knownTokens: 100, missing: 0, calls: 1, tools: 0 },
          text: n === 1 ? '三十岁微哑女声，语速偏慢。' : n === 2 ? '迟到的旧结果' : '三十岁女声，尾音带一点笑意',
        };
      },
      async stop() {
        stops++;
        return true;
      },
      async resume() {
        throw new Error('独立音色不恢复');
      },
    };
    Object.assign(window, { electronAPI: { agent } });
    const root = createHostNode('element', 'div');
    const app = testRenderer.createApp({
      render: () =>
        h(VoicePromptAssistant, {
          modelValue: draft.value,
          'onUpdate:modelValue': (val: string) => {
            draft.value = val;
          },
          name: '夜雨茶馆掌柜',
          work: '雨夜茶馆',
          gender: 'female',
          ageGroup: 'young',
          preview: '外头雨越下越大，咱们把账簿摊在灯下慢慢算。',
        }),
    });
    app.use(pinia);
    app.mount(root);
    await flushMicrotasks();

    const promptTextarea = findNodes(root, (node) => hasClass(node, 'ai-prompt-bar__editor'))[0]!;
    const sendBtn = (): VNodeHost => findNodes(root, (node) => hasClass(node, 'ai-prompt-bar__send'))[0]!;

    expect(calls).toHaveLength(0);
    expect(sendBtn().props.disabled).toBe(true);
    expect(findNodes(root, (node) => hasClass(node, 'prompt-assistant__draft'))).toHaveLength(0);
    promptTextarea.value = '三十岁，声音微哑';
    emitHostEvent(promptTextarea, 'input', { target: promptTextarea });
    await flushMicrotasks();
    expect(calls).toHaveLength(0);
    emitHostEvent(sendBtn(), 'click');
    await flushMicrotasks();
    expect(calls[0]).toMatchObject({
      kind: 'voice_prompt',
      draft: '已有声音描述',
      request: '三十岁，声音微哑',
      providerId: 'deepseek',
    });
    expect(findNodes(root, (node) => hasClass(node, 'prompt-assistant__draft'))).toHaveLength(1);
    expect(draft.value).toBe('三十岁微哑女声，语速偏慢。');
    promptTextarea.value = '尾音带点笑意';
    emitHostEvent(promptTextarea, 'input', { target: promptTextarea });
    await flushMicrotasks();
    expect(sendBtn().props.disabled).toBe(false);

    // 追问后立即点击停止 -> 取消整理，不新增版本，且恢复输入内容
    emitHostEvent(sendBtn(), 'click');
    await flushMicrotasks();
    expect(hasClass(sendBtn(), 'is-busy')).toBe(true);
    expect(draft.value).toBe('生成中');

    emitHostEvent(sendBtn(), 'click');
    await flushMicrotasks();
    expect(hasClass(sendBtn(), 'is-busy')).toBe(false);
    expect(draft.value).toBe('三十岁微哑女声，语速偏慢。');
    expect(promptTextarea.value).toBe('尾音带点笑意');

    expect(stops).toBe(1);
    // 先前的结果迟到也不能覆盖新版本
    emitHostEvent(sendBtn(), 'click');
    await new Promise<void>((resolve) => setTimeout(resolve, 70));
    await flushMicrotasks();

    expect(hasClass(sendBtn(), 'is-busy')).toBe(false);
    expect(draft.value).toContain('尾音带一点笑意');
    expect(subscriptions).toBe(0);

    const prevVersionBtn = findNodes(root, (node) => node.props['aria-label'] === '上一版')[0]!;
    expect(prevVersionBtn.props.disabled).toBe(false);
    emitHostEvent(prevVersionBtn, 'click');
    await flushMicrotasks();
    expect(draft.value).toBe('三十岁微哑女声，语速偏慢。');

    app.unmount();
  });
});

describe('浮层交互：Escape 分层仅收最上层与点击外侧关闭', () => {
  it('useEscapeStack 按栈顶顺序逐层关闭，绝不穿透关闭下层弹窗', async () => {
    const keydownListeners: Array<(event: KeyboardEvent) => void> = [];
    const originalWindow = globalThis.window;

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => {
          keydownListeners.push(fn);
        },
        removeEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => {
          const idx = keydownListeners.indexOf(fn);
          if (idx !== -1) keydownListeners.splice(idx, 1);
        },
      },
    });

    const scope = effectScope();
    try {
      const dialogOpen = ref(true);
      const popoverOpen = ref(true);
      const closedOrder: string[] = [];

      scope.run(() => {
        useEscapeStack(dialogOpen, () => {
          closedOrder.push('dialog');
          dialogOpen.value = false;
        });
        useEscapeStack(popoverOpen, () => {
          closedOrder.push('popover');
          popoverOpen.value = false;
        });
      });

      const dispatchEscape = (): void => {
        const event = {
          key: 'Escape',
          stopPropagation: () => undefined,
        } as KeyboardEvent;
        for (const fn of [...keydownListeners]) fn(event);
      };

      // 第一次 Esc 只收最顶层的思考强度弹层
      dispatchEscape();
      await nextTick();
      expect(popoverOpen.value).toBe(false);
      expect(dialogOpen.value).toBe(true);
      expect(closedOrder).toEqual(['popover']);

      // 第二次 Esc 才关闭下层弹窗
      dispatchEscape();
      await nextTick();
      expect(dialogOpen.value).toBe(false);
      expect(closedOrder).toEqual(['popover', 'dialog']);
    } finally {
      scope.stop();
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: originalWindow,
      });
    }
  });

  it('useClickOutside 仅在点击排除元素外触发关闭，点击触发器或面板内部不关闭', () => {
    const mousedownListeners: Array<(event: MouseEvent) => void> = [];
    const originalDocument = globalThis.document;
    const originalNode = globalThis.Node;

    class FakeNode {
      contains(target: unknown): boolean {
        return target === this;
      }
    }

    Object.defineProperty(globalThis, 'Node', {
      configurable: true,
      value: FakeNode,
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        addEventListener: (_type: string, fn: (event: MouseEvent) => void) => {
          mousedownListeners.push(fn);
        },
        removeEventListener: (_type: string, fn: (event: MouseEvent) => void) => {
          const idx = mousedownListeners.indexOf(fn);
          if (idx !== -1) mousedownListeners.splice(idx, 1);
        },
      },
    });

    const scope = effectScope();
    try {
      const triggerEl = new FakeNode() as unknown as HTMLElement;
      const panelEl = new FakeNode() as unknown as HTMLElement;
      const outsideEl = new FakeNode() as unknown as HTMLElement;
      const open = ref(true);
      let outsideCalls = 0;

      scope.run(() => {
        useClickOutside(
          () => [triggerEl, panelEl],
          open,
          () => {
            outsideCalls += 1;
            open.value = false;
          }
        );
      });

      const fireMousedown = (target: unknown): void => {
        const event = { target } as MouseEvent;
        for (const fn of [...mousedownListeners]) fn(event);
      };

      fireMousedown(triggerEl);
      fireMousedown(panelEl);
      expect(outsideCalls).toBe(0);
      expect(open.value).toBe(true);

      fireMousedown(outsideEl);
      expect(outsideCalls).toBe(1);
      expect(open.value).toBe(false);
    } finally {
      scope.stop();
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: originalDocument,
      });
      Object.defineProperty(globalThis, 'Node', {
        configurable: true,
        value: originalNode,
      });
    }
  });
});
