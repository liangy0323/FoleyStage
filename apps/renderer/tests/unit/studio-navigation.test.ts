import { expect, it } from '@rstest/core';
import { createPinia } from 'pinia';
import { computed, createSSRApp, h, shallowRef } from 'vue';
import { renderToString } from 'vue/server-renderer';
import type { EpisodeStudioDetail, StudioTaskSnapshot } from '@foleystage/shared';
import { createAppRouter } from '@/router';
import { useStudioTasksStore } from '@/stores/modules/studio-tasks';
import { useStudioPrepare } from '@/views/episode-studio/composables/use-studio-prepare';
import ExportDialog from '@/views/episode-studio/export-dialog.vue';

const task = (patch: Partial<StudioTaskSnapshot> = {}): StudioTaskSnapshot => ({
  id: 'job',
  workId: 'w',
  episodeId: 'e',
  title: '测试',
  mode: 'prepare',
  status: 'queued',
  attempt: 1,
  seq: 1,
  elapsedMs: 0,
  runningSince: null,
  createdAtMs: 1,
  updatedAtMs: 1,
  step: '等待',
  percent: null,
  ...patch,
});

it('取消排队再前进或后退，只展示已保存原稿。首次打开或主动重新制作才提交', async () => {
  const router = createAppRouter();
  const app = createSSRApp({ render: () => null })
    .use(createPinia())
    .use(router);
  const tasks = app.runWithContext(() => useStudioTasksStore());
  const detail = shallowRef({ work: { id: 'w' }, episode: { id: 'e', scriptRev: null } } as EpisodeStudioDetail);
  const sent: string[] = [];
  tasks.start = async (payload) => {
    if (payload.mode !== 'prepare') throw new Error('unexpected mode');
    sent.push(payload.input.operationId);
    const queued = task({ id: payload.input.operationId });
    tasks.tasks = [queued];
    return queued;
  };
  const enter = () => {
    const studio = app.runWithContext(() =>
      useStudioPrepare({
        detail,
        work: computed(() => detail.value.work),
        episode: computed(() => detail.value.episode),
      })
    );
    expect(studio.initPrepareOnMount()).toBe(true);
    return studio;
  };
  const go = (delta: number) =>
    new Promise<void>((resolve) => {
      const off = router.afterEach(() => {
        off();
        resolve();
      });
      router.go(delta);
    });

  const episode = '/drama/w/episode/e';
  await router.push('/drama/w');
  await router.push(episode);
  enter();
  enter();
  expect(sent).toHaveLength(1);
  // 任务未开始就取消，无落库的编剧断点。前台返回、后台取消均会留下历史入口。
  tasks.tasks = [];
  await router.push('/drama/w');
  await go(-1);
  expect(router.currentRoute.value.path).toBe(episode);
  enter();
  await go(-1);
  await go(1);
  const restored = enter();
  expect(sent).toHaveLength(1);
  expect(restored.prepareState.value).toBeNull();
  await restored.handleRetryPrepare();
  expect(sent).toHaveLength(2);
  tasks.tasks = [];
  await router.push('/drama/w');
  await router.push(episode);
  enter();
  expect(sent).toHaveLength(3);
  expect(new Set(sent).size).toBe(3);
});

async function exportPage(mixRev: number, ready = true) {
  const app = createSSRApp({
    render: () =>
      h(ExportDialog, {
        workId: 'w',
        episodeId: 'e',
        workTitle: '作品',
        episodeIndex: 1,
        episodeTitle: '上集',
        mixRev,
        ready,
        durationMs: 1000,
        sceneAudio: true,
        history: [
          {
            id: 'export-1',
            mixRev: 1,
            format: 'wav',
            loudnessTarget: null,
            withLrc: false,
            subtitlePath: null,
            createdAtMs: 100,
            files: [{ type: 'audio', path: 'first.wav', fullPath: '/tmp/first.wav', bytes: 1000, sha256: 'a' }],
          },
        ],
      }),
  })
    .use(createPinia())
    .use(createAppRouter());
  const tasks = app.runWithContext(() => useStudioTasksStore());
  tasks.exportResult = task({ mode: 'export', status: 'done', mixRev: 1, exportId: 'export-1' });
  const context: { teleports?: Record<string, string> } = {};
  const root = await renderToString(app, context);
  return root + (context.teleports?.body ?? '');
}

it('旧导出提醒只显示目标版本及文件，不以新版本重试或重新导出', async () => {
  for (const old of [await exportPage(2), await exportPage(1, false)]) {
    expect(old).toContain('历史导出记录');
    expect(old).toContain('本次记录对应混音版本 1');
    expect(old).toContain('first.wav');
    expect(old).not.toContain('再次导出');
    expect(old).not.toContain('导出文件名称');
  }
  const current = await exportPage(1);
  expect(current).toContain('当前导出混音版本 1');
  expect(current).toContain('再次导出');
});
