import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { createRenderer, defineComponent, h, nextTick, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';

import { resetEpisodesService, resetWorkbenchService, setEpisodesService, setWorkbenchService } from '@/services';
import type { EpisodesAPI, EpisodeStudioDetail, ProductionJobEvent, ProductionJobSnapshot } from '@foleystage/shared';
import { useConfirmHost } from '@/composables/modules/use-confirm';
import { useEpisodeStudio } from '@/views/episode-studio/composables/use-episode-studio';

const createSampleDetail = (): EpisodeStudioDetail => ({
  work: {
    id: 'w1',
    title: '停摆的钟',
    author: '',
    synopsis: '',
    defaultMode: 'script',
    origin: 'imported',
    speechEngine: 'qwen',
    speechEngineLocked: false,
    hasCustomCover: false,
    bookRev: 0,
    outlineMd: null,
    episodeCount: 1,
    characterCount: 1,
    hasPendingManuscript: false,
    totalDurationSec: 0,
    manuscriptCount: 1,
    updatedAtMs: 1000,
    createdAtMs: 1000,
    characters: [
      {
        id: 'narrator',
        name: '旁白',
        roleType: 'narrator',
        storyProfile: '',
        aliases: [],
        gender: 'male',
        ageBand: 'middle',
        hasCustomAvatar: false,
        voiceId: 'v1',
        voiceName: '沉稳旁白',
        voiceSource: 'design',
      },
    ],
    episodes: [],
  },
  episode: {
    id: 'ep1',
    index: 1,
    title: '午夜敲门',
    mode: 'script',
    scriptRev: 1,
    mixRev: null,
    status: 'draft',
    updatedAtMs: 1000,
    lastEditedAtMs: 1000,
    studioOpenedAtMs: 1000,
    manuscriptId: 'ms1',
    manuscriptTitle: '午夜敲门',
    manuscriptBody: '旁白：门外响了两下。',
    sourceRev: 1,
    charCount: 10,
  },
  context: { schemaVersion: 1, intro: '开篇', sceneNotes: {} },
  scenes: [{ id: 's1', listener: null, context: '旧宅', turningPoint: null, direction: '压低' }],
  lines: [
    {
      id: 'L1',
      position: 1,
      sceneId: 's1',
      characterId: 'narrator',
      body: '门外响了两下。',
      publicName: '旁白',
      expression: null,
      intent: null,
      unresolvedName: null,
      attributionEvidence: null,
      direction: '低缓起句',
      gapAfterMs: null,
      manualFields: [],
      listeners: [],
      triggers: [],
      sources: [],
    },
  ],
  segments: [
    {
      id: 'seg1',
      firstLineId: 'L1',
      lastLineId: 'L1',
      firstPosition: 1,
      lastPosition: 1,
      lineIds: ['L1'],
      reason: '开篇',
      carryIn: null,
      sceneSound: null,
      lockedBefore: false,
      estimatedMs: 2000,
      recording: null,
    },
  ],
  soundCues: [],
  directorMessages: [],
  mixes: [],
  exports: [],
  canRemixOnly: false,
  pendingPrepareRun: null,
});

const createSnapshot = (): ProductionJobSnapshot => ({
  jobId: 'job-r2-1',
  workId: 'w1',
  episodeId: 'ep1',
  scope: 'episode',
  segmentId: null,
  mode: 'record_and_mix',
  state: 'running_speech',
  stopping: false,
  seq: 3,
  baseScriptRev: 1,
  currentScriptRev: 2,
  stepIndex: 1,
  doneEffects: 2,
  totalEffects: 2,
  doneSegments: 0,
  totalSegments: 2,
  doneLines: 0,
  totalLines: 4,
  reusedLines: 0,
  activeTaskId: 'req-1',
  message: '正在合成第 1 / 2 段新录人声…',
  reasonCode: null,
  errorMessage: null,
  failedCueId: null,
  mixRev: null,
  recordedCount: 0,
  reusedCount: 0,
  effects: [],
  createdAtMs: 1000,
  updatedAtMs: 2000,
  finishedAtMs: null,
});

const mountStudio = async (detail: EpisodeStudioDetail) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => h('div') } }],
  });
  const detailRef = ref<EpisodeStudioDetail>(structuredClone(detail));
  let studio!: ReturnType<typeof useEpisodeStudio>;

  const Host = defineComponent({
    setup() {
      studio = useEpisodeStudio(detailRef, async () => undefined);
      return () => h('div');
    },
  });

  const createNoopHost = () => ({ children: [] as unknown[], parent: null as unknown });
  const { createApp } = createRenderer<Record<string, unknown>, Record<string, unknown>>({
    patchProp: () => undefined,
    insert: (child, parent) => {
      child.parent = parent;
    },
    remove: () => undefined,
    createElement: () => createNoopHost(),
    createText: () => createNoopHost(),
    createComment: () => createNoopHost(),
    setText: () => undefined,
    setElementText: () => undefined,
    parentNode: (node) => (node.parent as Record<string, unknown>) ?? null,
    nextSibling: () => null,
  });

  const app = createApp(Host);
  app.use(createPinia());
  app.use(router);
  app.mount(createNoopHost());
  await nextTick();
  await Promise.resolve();
  return { app, studio, detailRef };
};

describe('R2 渲染端薄订阅层：离开页面不中断后台制作、重连同步与单调序号去重', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setWorkbenchService({
      async fetchWorks() {
        return [];
      },
      async fetchStudioStats() {
        return { dramaCount: 1, voiceCount: 1 };
      },
      async fetchCreationActivity() {
        return { events: [], isDemoData: false };
      },
    });
  });

  afterEach(() => {
    resetEpisodesService();
    resetWorkbenchService();
  });

  it('页面卸载仅退订监听、绝不调用 stopProductionJob；重新进入自动重连并按 seq 单调去重', async () => {
    const detail = createSampleDetail();
    const listeners = new Set<(event: ProductionJobEvent) => void>();
    const stopCalls: string[] = [];
    let unsubCount = 0;

    let currentSnapshot = createSnapshot();

    const mockService = {
      async getActiveProductionJob() {
        return structuredClone(currentSnapshot);
      },
      async stopProductionJob(input: { jobId: string }) {
        stopCalls.push(input.jobId);
        return true;
      },
      onProductionJobEvent(listener: (event: ProductionJobEvent) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          unsubCount += 1;
        };
      },
      onPrepareProgress: () => () => {},
      onDirectorProgress: () => () => {},
      onProduceProgress: () => () => {},
      stopPrepare: async () => false,
      directorStop: async () => false,
    } as unknown as EpisodesAPI;

    setEpisodesService(mockService);

    // 1. 首次进入导演台 -> 自动重连活跃制作任务
    const first = await mountStudio(detail);
    await nextTick();
    expect(first.studio.produceProgress.value?.jobId).toBe('job-r2-1');
    expect(first.studio.produceProgress.value?.stepIndex).toBe(1);

    // 2. 离开页面卸载组件 -> 退订事件，但绝不调用 stopProductionJob！
    first.app.unmount();
    expect(unsubCount).toBe(1);
    expect(stopCalls).toEqual([]);

    // 3. 后台任务继续推进至第 2 段
    currentSnapshot = {
      ...currentSnapshot,
      seq: 5,
      doneSegments: 1,
      doneLines: 2,
      message: '正在合成第 2 / 2 段新录人声…',
    };

    // 4. 用户重新回到导演台 -> 立即恢复到最新进度 seq=5
    const second = await mountStudio(detail);
    await nextTick();
    expect(second.studio.produceProgress.value?.doneSegments).toBe(1);
    expect(second.studio.produceProgress.value?.message).toContain('第 2 / 2 段');

    // 5. 推送过期的旧序号 seq=4 事件 -> 应被严格忽略
    for (const fn of listeners) {
      fn({
        type: 'progress',
        seq: 4,
        snapshot: { ...currentSnapshot, seq: 4, doneSegments: 0, message: '过期事件' },
      });
    }
    expect(second.studio.produceProgress.value?.doneSegments).toBe(1);
    expect(second.studio.produceProgress.value?.message).toContain('第 2 / 2 段');

    // 6. 用户显式点击「停止后续制作」-> 仅此时调用一次 stopProductionJob
    await second.studio.handleStopProduction();
    expect(stopCalls).toEqual(['job-r2-1']);
    expect(second.studio.produceProgress.value?.stopping).toBe(true);

    // 7. 收到 seq=6 的 settled 事件 -> 关闭进度页并展示最新状态
    const finishedDetail = structuredClone(detail);
    finishedDetail.episode.mixRev = 1;
    finishedDetail.episode.status = 'ready';
    for (const fn of listeners) {
      fn({
        type: 'settled',
        seq: 6,
        snapshot: {
          ...currentSnapshot,
          seq: 6,
          state: 'succeeded',
          stopping: false,
          doneSegments: 2,
          mixRev: 1,
          message: '整集配音与混音完成（版本 1）',
          finishedAtMs: 3000,
        },
        detail: finishedDetail,
      });
    }
    await nextTick();
    await Promise.resolve();
    expect(second.studio.produceProgress.value).toBeNull();
    expect(second.detailRef.value.episode.mixRev).toBe(1);

    second.app.unmount();
  });

  it('A1 重新进入可继续制作，取消核账保留拦截，确认后只更新详情和范围', async () => {
    const detail = createSampleDetail();
    detail.recovery = [
      {
        requestId: 'pending-1',
        providerId: null,
        segment: 'seg1',
        state: 'unknown',
        scriptRev: 1,
        segmentNumber: 1,
        firstPosition: 1,
        lastPosition: 1,
        approvedAtMs: 1000,
        startedAtMs: null,
        failureDetail: null,
        downloadable: false,
        reason: 'NETWORK_UNKNOWN',
      },
    ];
    const snapshot: ProductionJobSnapshot = { ...createSnapshot(), state: 'failed', finishedAtMs: 3000 };
    const blocked = {
      ok: false,
      code: 'IN_FLIGHT',
      issues: ['待核账'],
      firstIssueLineId: 'L1',
      message: '待核账',
      recovery: detail.recovery,
    };
    const calls: string[] = [];
    setEpisodesService({
      getActiveProductionJob: async () => snapshot,
      resumeProductionJob: async () => ({ action: 'replan_required', detail, plan: blocked }),
      async recover(input: { requestId: string; action: string }) {
        calls.push(input.action + '/' + input.requestId);
        return { ...detail, recovery: [] };
      },
      async planProductionJob(input: { scope: string }) {
        calls.push('plan/' + input.scope);
        return { ...blocked, code: 'CONFIG', recovery: [] };
      },
      async confirmProductionJob() {
        calls.push('confirm');
      },
      onProductionJobEvent: () => () => {},
      onPrepareProgress: () => () => {},
      onDirectorProgress: () => () => {},
      onProduceProgress: () => () => {},
      stopPrepare: async () => false,
      directorStop: async () => false,
    } as unknown as EpisodesAPI);

    const first = await mountStudio(detail);
    await first.studio.handleResumeProduction();
    expect(first.studio.produceState.value?.plan).toEqual(blocked);
    expect(first.studio.resumableProductionJob.value?.jobId).toBe(snapshot.jobId);
    const host = useConfirmHost();
    const cancelled = first.studio.handleRecovery('acknowledge', 'pending-1');
    expect(host.activeRequest.value?.message).toContain('pending-1');
    host.handleCancel();
    await cancelled;
    await first.studio.handleCancelProduce();
    expect(first.detailRef.value.recovery).toEqual(detail.recovery);
    expect(calls).toEqual([]);
    first.app.unmount();

    const second = await mountStudio(detail);
    await second.studio.handleResumeProduction();
    const confirmed = second.studio.handleRecovery('acknowledge', 'pending-1');
    await host.handleConfirm();
    await confirmed;
    expect(second.detailRef.value.recovery).toEqual([]);
    expect(second.studio.produceState.value?.plan).toMatchObject({ code: 'CONFIG', recovery: [] });
    expect(calls).toEqual(['acknowledge/pending-1', 'plan/episode']);
    second.app.unmount();
  });

  it('A3 暂停后重新报价，取消仅撤销新报价，同页可再次查看剩余范围', async () => {
    const detail = createSampleDetail();
    const paused: ProductionJobSnapshot = {
      ...createSnapshot(),
      state: 'paused',
      reasonCode: 'QUOTE_EXPIRED',
      finishedAtMs: 3000,
    };
    const calls: string[] = [];
    setEpisodesService({
      getActiveProductionJob: async () => paused,
      async resumeProductionJob({ jobId }: { jobId: string }) {
        calls.push('resume/' + jobId);
        return {
          action: 'replan_required',
          detail,
          plan: {
            ok: true,
            jobId: 'renewed',
            effects: { cueCount: 0, newRequestCount: 0, retryRequestCount: 0 },
            episode: {
              mode: 'record_and_mix',
              reuseSegments: [{ segmentId: 'seg1' }],
              recordSegments: [{ segmentId: 'seg2' }],
            },
          },
        };
      },
      async cancelProductionJob({ jobId }: { jobId: string }) {
        calls.push('cancel/' + jobId);
        return true;
      },
      onProductionJobEvent: () => () => {},
      onPrepareProgress: () => () => {},
      onDirectorProgress: () => () => {},
      onProduceProgress: () => () => {},
      stopPrepare: async () => false,
      directorStop: async () => false,
    } as unknown as EpisodesAPI);
    const { studio, app } = await mountStudio(detail);
    await studio.handleResumeProduction();
    expect(studio.produceState.value?.jobId).toBe('renewed');
    await studio.handleCancelProduce();
    expect(studio.resumableProductionJob.value?.jobId).toBe(paused.jobId);
    await studio.handleResumeProduction();
    expect(calls).toEqual(['resume/' + paused.jobId, 'cancel/renewed', 'resume/' + paused.jobId]);
    app.unmount();
  });
});
