import { afterEach, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, reactive, ref } from 'vue';
import type { ResearchBookInput } from '@foleystage/shared';
import { createDemoWorksService, setWorksService, resetWorksService } from '@/services';
import { useSettingsStore } from '@/stores';
import type { StoryDraft } from '@/types';
import { useStoryPrefill } from '@/views/work-create/composables/use-story-prefill';

const setup = (found = true) => {
  setActivePinia(createPinia());
  const settings = useSettingsStore();
  const model = settings.snapshot.models[0];
  model.configured = true;
  settings.snapshot.activeModelId = model.id;
  const props = reactive({
    title: '停摆的钟',
    author: '幕声',
    synopsis: '作者手填简介',
    raw: '未公开正文',
    busy: false,
  });
  const draft = ref<StoryDraft>({
    profile: { summary: '', tone: '温暖', people: [], notes: '' },
    reference: '作者大纲',
    review: '',
  });
  const calls: ResearchBookInput[] = [];
  const service = createDemoWorksService();
  service.researchBook = async (input) => {
    calls.push(input);
    const usage = { calls: 0, knownTokens: 0, missing: 0, tools: 0 };
    if (input.lookupOnly)
      return {
        ok: true,
        found,
        summary: found ? '公开简介' : '',
        sourceNote: 'https://example.test',
        outlineMd: '',
        usage,
      };
    const profile = {
      summary: '整理结果',
      tone: '悬疑',
      people: [],
      notes: '暗线',
    };
    return {
      ok: true,
      found: true,
      profile,
      sourceNote: '',
      summary: profile.summary,
      outlineMd: '档案',
      usage,
    };
  };
  setWorksService(service);
  const scope = effectScope();
  const controller = scope.run(() =>
    useStoryPrefill(props, draft, (value) => {
      props.synopsis = value;
    })
  )!;
  return { scope, controller, props, draft, calls };
};
afterEach(() => resetWorksService());

it('联网命中只发公开简介给模型，保留作者资料且可还原', async () => {
  const { scope, controller, props, draft, calls } = setup();
  const run = controller.handleSearch();
  expect(controller.searching.value).toBe(true);
  await Promise.all([run, controller.handleSearch(), controller.handleOrganize()]);
  expect(calls).toHaveLength(2);
  expect(calls[0].manuscript).toBeUndefined();
  expect(calls[1].manuscript?.text).toContain('公开简介');
  expect(calls[1].manuscript?.fromLookup).toBe(true);
  expect(JSON.stringify(calls)).not.toMatch(/未公开正文|作者手填简介|作者大纲/);
  expect(draft.value.profile).toMatchObject({
    summary: '整理结果',
    tone: '温暖',
    notes: '暗线',
  });
  expect(draft.value.reference).toBe('作者大纲');
  expect(props.synopsis).toBe('作者手填简介');
  controller.handleRestore();
  expect(draft.value.profile.summary).toBe('');
  scope.stop();
});

it('未命中或搜索中停止时，不再调用模型，也不改原档案', async () => {
  for (const found of [false, true]) {
    const { scope, controller, draft, calls } = setup(found);
    const run = controller.handleSearch();
    if (found) controller.handleStop();
    await run;
    expect(calls).toHaveLength(1);
    expect(controller.locked.value).toBe(false);
    expect(controller.feedback.value).toContain(found ? '已停止' : '未找到');
    expect(draft.value.profile.summary).toBe('');
    scope.stop();
  }
});

it('AI 填写期间换书丢弃迟到回复，已完成的自动简介随书名失效', async () => {
  const { scope, controller, draft, props } = setup();
  props.synopsis = '';
  const run = controller.handleSearch();
  await Promise.resolve();
  expect(controller.running.value).toBe(1);
  props.title = '第二本';
  await run;
  expect(draft.value.profile.summary).toBe('');
  await controller.handleSearch();
  expect(props.synopsis).toBe('整理结果');
  props.title = '第三本';
  expect(props.synopsis).toBe('');
  expect(draft.value.profile.summary).toBe('');
  scope.stop();
});
