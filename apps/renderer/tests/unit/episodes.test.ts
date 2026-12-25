import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { createRenderer, defineComponent, h, nextTick, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';

import {
  createDemoWorksService,
  resetEpisodesService,
  resetWorkbenchService,
  resetWorksService,
  setEpisodesService,
  setWorkbenchService,
  setWorksService,
} from '@/services';
import { useWorkbenchStore } from '@/stores';
import type {
  CreateSingleEpisodeInput,
  CreateSingleEpisodeResult,
  EpisodesAPI,
  EpisodeStudioDetail,
  WorkDetail,
  WorkSummary,
} from '@foleystage/shared';
import { useEpisodeStudio } from '@/views/episode-studio/composables/use-episode-studio';

describe('S7.3 单集原稿入库、最近创作切集与导演台问题自动前进', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    resetEpisodesService();
    resetWorksService();
    resetWorkbenchService();
  });

  it('创建单集与补第二集后：作品总数恒为 1，最近创作从「进入作品」切换为指向最新编辑集的「继续制作」', async () => {
    const demoWorks = createDemoWorksService({ initialWorks: [] });
    const episodesByWork = new Map<string, WorkSummary['episodes']>();
    let seq = 0;

    const listWorks = async () => {
      const list = await demoWorks.list();
      return list.map((w) => {
        const eps = episodesByWork.get(w.id) ?? [];
        const sorted = [...eps].sort((a, b) => (b.editedAtMs ?? 0) - (a.editedAtMs ?? 0) || b.index - a.index);
        return {
          ...w,
          episodeCount: eps.length,
          lastEditedEpisodeId: sorted[0]?.id,
          episodes: sorted,
        };
      });
    };

    setWorksService({
      ...demoWorks,
      list: listWorks,
    });
    setWorkbenchService({
      fetchWorks: listWorks,
      async fetchStudioStats() {
        const list = await listWorks();
        return { dramaCount: list.length, bgmCount: 12, sfxCount: 68, voiceCount: 0 };
      },
      async fetchCreationActivity() {
        return { events: [], isDemoData: false };
      },
    });
    setEpisodesService({
      async readDirectorReport() {
        return '';
      },
      async createSingle(input: CreateSingleEpisodeInput): Promise<CreateSingleEpisodeResult> {
        let workId = input.workId ?? '';
        if (!workId && input.work) {
          const created = await demoWorks.create({ title: input.work.title, author: input.work.author });
          workId = created.id;
        }
        const eps = episodesByWork.get(workId) ?? [];
        const episodeNumber = eps.length + 1;
        const episodeId = `ep-${++seq}`;
        const title = input.episodeTitle?.trim() || `第 ${episodeNumber} 集`;
        eps.push({
          id: episodeId,
          index: episodeNumber,
          title,
          planned: false,
          editedAtMs: Date.now() + seq * 10,
          durationMs: 0,
          durationText: '',
          scriptRev: null,
          mixRev: null,
          status: 'planned',
          charCount: input.manuscriptText.length,
        });
        episodesByWork.set(workId, eps);
        return { workId, episodeId, episodeNumber, title };
      },
      async get() {
        return null;
      },
      async extractCast() {
        return { ok: false, code: 'CONFIG', message: '未配置模型' };
      },
      async prepare() {
        return {
          state: 'paused',
          reason: 'CONFIG',
          message: '未配置模型',
          attempt: 1,
          completedChunks: 0,
          totalChunks: null,
          usage: { knownTokens: 0, missing: 0, calls: 0, tools: 0 },
        };
      },
      async stopPrepare() {
        return false;
      },
      onPrepareProgress() {
        return () => {};
      },
      async updateLine() {
        throw new Error('not used');
      },
      async batchAssignSpeaker() {
        throw new Error('not used');
      },
      async precheckGenerate() {
        return { ok: false, voiceRequests: 0, firstIssueLineId: null, issues: [] };
      },
      async directorDiscuss() {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '未配置模型',
          usage: { knownTokens: 0, missing: 0, calls: 0, tools: 0 },
        };
      },
      async directorStop() {
        return false;
      },
      onDirectorProgress() {
        return () => {};
      },
      async directorAccept() {
        throw new Error('not used');
      },
      async directorUndo() {
        throw new Error('not used');
      },
      async saveSoundCue() {
        throw new Error('not used');
      },
      async removeSoundCue() {
        throw new Error('not used');
      },
      async toggleSegmentBreak() {
        throw new Error('not used');
      },
      async updateSegmentSound() {
        throw new Error('not used');
      },
      async planSegmentTrial() {
        return { ok: false, code: 'CONFIG', message: '未配置', issues: ['未配置'] };
      },
      async confirmSegmentTrial() {
        return { state: 'failed', code: 'CONFIG', message: '未配置', providerRequestId: null };
      },
      async cancelTrialQuote() {
        return false;
      },
      async readSegmentAudio() {
        return new Uint8Array();
      },
      async skipPendingCues() {
        throw new Error('not used');
      },
      async planEpisodeProduce() {
        return { ok: false, code: 'CONFIG', message: '未配置', firstIssueLineId: null, issues: ['未配置'] };
      },
      async confirmEpisodeProduce() {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '未配置',
          completedSegments: 0,
          totalSegments: 0,
          providerRequestId: null,
          detail: null,
        };
      },
      async cancelProduceQuote() {
        return false;
      },
      onProduceProgress() {
        return () => {};
      },
      async planProductionJob() {
        return { ok: false, code: 'CONFIG', message: '未配置', firstIssueLineId: null, issues: ['未配置'] };
      },
      async confirmProductionJob() {
        return { ok: false, code: 'CONFIG', message: '未配置' };
      },
      async cancelProductionJob() {
        return false;
      },
      async stopProductionJob() {
        return false;
      },
      async getProductionJob() {
        return null;
      },
      async getActiveProductionJob() {
        return null;
      },
      async resumeProductionJob() {
        throw new Error('not used');
      },
      onProductionJobEvent() {
        return () => {};
      },
      async readMixAudio() {
        return new Uint8Array();
      },
      async recover() {
        throw new Error('unexpected recovery');
      },
      async cancelExport() {
        return false;
      },
      async exportMix() {
        throw new Error('not used');
      },
    });

    const store = useWorkbenchStore();
    await store.loadAll();

    // 1. 先建空作品 -> 首页「我的有声剧」= 1，卡片按钮为「进入作品」
    const work = await store.createWork({ title: '停摆的钟' });
    expect(store.stats.dramaCount).toBe(1);
    expect(store.recentWorkCards[0].quickLabel).toBe('进入作品');

    // 2. 新增第 1 集 -> 作品总数仍为 1，卡片切换为「继续制作」指向第 1 集
    const ep1 = await store.createSingleEpisode({
      workId: work.id,
      episodeTitle: '午夜敲门',
      mode: 'script',
      manuscriptText: '旁白：门外响了两下。',
    });
    expect(store.stats.dramaCount).toBe(1);
    expect(store.recentWorkCards[0].quickLabel).toBe('继续制作');
    expect(store.recentWorkCards[0].quickRoute).toEqual({
      name: 'episode',
      params: { dramaId: work.id, episodeId: ep1.episodeId },
    });

    // 3. 补第 2 集 -> 首页仍只占 1 张卡，继续制作指向第 2 集
    const ep2 = await store.createSingleEpisode({
      workId: work.id,
      episodeTitle: '门外无人',
      mode: 'script',
      manuscriptText: '林夏：门外没人。',
    });
    expect(store.stats.dramaCount).toBe(1);
    expect(store.recentWorkCards).toHaveLength(1);
    expect(store.recentWorkCards[0].quickRoute).toEqual({
      name: 'episode',
      params: { dramaId: work.id, episodeId: ep2.episodeId },
    });
  });

  it('导演台缺声仅按出场人物去重计数；当前句仍有缺项停留，补齐后自动前进，未解决时生成复检拦截', async () => {
    const baseWork: WorkDetail = {
      id: 'w-clock',
      title: '停摆的钟',
      author: '幕声',
      synopsis: '',
      origin: 'imported',
      defaultMode: 'script',
      hasCustomCover: false,
      createdAtMs: 1000,
      updatedAtMs: 1000,
      bookRev: 1,
      characterCount: 3,
      episodeCount: 1,
      hasPendingManuscript: false,
      episodes: [],
      outlineMd: '## 开篇',
      totalDurationSec: 0,
      manuscriptCount: 0,
      characters: [
        {
          id: 'narrator',
          name: '旁白',
          roleType: 'narrator',
          storyProfile: '',
          aliases: [],
          gender: null,
          ageBand: null,
          hasCustomAvatar: false,
          voiceId: 'xunanchuan_v3.1',
          voiceName: '许南川',
          voiceSource: 'preset',
        },
        {
          id: 'lin',
          name: '林夏',
          roleType: 'lead',
          storyProfile: '',
          aliases: [],
          gender: 'female',
          ageBand: 'young',
          hasCustomAvatar: false,
          voiceId: null,
          voiceName: null,
          voiceSource: null,
        },
        {
          id: 'silent',
          name: '未出场人物',
          roleType: 'supporting',
          storyProfile: '',
          aliases: [],
          gender: null,
          ageBand: null,
          hasCustomAvatar: false,
          voiceId: null,
          voiceName: null,
          voiceSource: null,
        },
      ],
    };

    const makeDetail = (overrides?: Partial<EpisodeStudioDetail>): EpisodeStudioDetail => ({
      work: structuredClone(baseWork),
      episode: {
        id: 'ep-1',
        index: 1,
        title: '午夜来客',
        mode: 'script',
        scriptRev: 1,
        mixRev: null,
        status: 'draft',
        updatedAtMs: 1000,
        lastEditedAtMs: 1000,
        studioOpenedAtMs: 1000,
        manuscriptId: 'm-1',
        manuscriptTitle: '午夜来客',
        manuscriptBody: '旁白：门外响了两下。\n林夏：你不是说不回来吗？\n林夏：那你躲什么？',
        sourceRev: 1,
        charCount: 30,
      },
      context: { schemaVersion: 1, intro: '悬疑开场', sceneNotes: { s1: ['压低声音'] } },
      scenes: [{ id: 's1', listener: null, context: null, turningPoint: null, direction: '压低声线' }],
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
          direction: '低缓叙述，尾音略收',
          gapAfterMs: null,
          manualFields: [],
          listeners: [],
          triggers: [],
          sources: [],
        },
        {
          id: 'L2',
          position: 2,
          sceneId: 's1',
          characterId: 'lin',
          body: '你不是说不回来吗？',
          publicName: '林夏',
          expression: null,
          intent: null,
          unresolvedName: null,
          attributionEvidence: null,
          direction: null, // 同句同时缺音色 + 缺演播指导（验收 D3）
          gapAfterMs: null,
          manualFields: [],
          listeners: [],
          triggers: [],
          sources: [],
        },
        {
          id: 'L3',
          position: 3,
          sceneId: 's1',
          characterId: 'lin',
          body: '那你躲什么？',
          publicName: '林夏',
          expression: null,
          intent: null,
          unresolvedName: null,
          attributionEvidence: null,
          direction: '紧接追问，尾音略扬',
          gapAfterMs: null,
          manualFields: [],
          listeners: [],
          triggers: [],
          sources: [],
        },
      ],
      segments: [
        {
          id: 'seg-1',
          firstLineId: 'L1',
          lastLineId: 'L3',
          firstPosition: 1,
          lastPosition: 3,
          lineIds: ['L1', 'L2', 'L3'],
          reason: '连录段',
          carryIn: null,
          sceneSound: null,
          lockedBefore: false,
          estimatedMs: 9000,
          recording: null,
        },
      ],
      soundCues: [],
      directorMessages: [],
      pendingPrepareRun: null,
      mixes: [],
      exports: [],
      canRemixOnly: false,
      ...overrides,
    });

    let currentDetail = makeDetail();
    let precheckCalls = 0;

    const episodesMock: EpisodesAPI = {
      async readDirectorReport() {
        return '';
      },
      async createSingle() {
        throw new Error('unused');
      },
      async get() {
        return structuredClone(currentDetail);
      },
      async extractCast() {
        throw new Error('unused');
      },
      async prepare() {
        throw new Error('unused');
      },
      async stopPrepare() {
        return false;
      },
      onPrepareProgress() {
        return () => {};
      },
      async updateLine(input) {
        currentDetail = {
          ...currentDetail,
          episode: { ...currentDetail.episode, scriptRev: (currentDetail.episode.scriptRev ?? 1) + 1 },
          lines: currentDetail.lines.map((line) =>
            line.id === input.lineId
              ? { ...line, direction: input.direction ?? line.direction, manualFields: ['direction'] }
              : line
          ),
        };
        return structuredClone(currentDetail);
      },
      async batchAssignSpeaker() {
        return structuredClone(currentDetail);
      },
      async precheckGenerate() {
        precheckCalls += 1;
        return {
          ok: false,
          voiceRequests: 0,
          firstIssueLineId: 'L2',
          issues: [{ kind: 'delivery', lineId: 'L2', lineIndex: 1, characterId: 'lin', message: '缺指导' }],
        };
      },
      async directorDiscuss(input) {
        const now = Date.now();
        const isPropose = input.request.includes('调整');
        const targetId = input.selectedLineIds[0] ?? 'L3';
        return {
          state: 'succeeded',
          authorMessage: { id: `m-a-${now}`, speaker: 'author', body: input.request, createdAtMs: now },
          assistantMessage: {
            id: `m-d-${now}`,
            speaker: 'assistant',
            body: isPropose ? '已给出局部演法提案。' : '这里先讨论周远为什么停顿，不动正式剧本。',
            createdAtMs: now + 1,
          },
          proposal: isPropose
            ? {
                id: input.operationId,
                baseScriptRev: input.baseScriptRev,
                kind: 'delivery',
                reason: '收紧追问节奏，避免提前暴露情绪',
                warning: null,
                changes: [
                  {
                    lineId: targetId,
                    linePosition: targetId === 'L2' ? 2 : 3,
                    speakerName: '林夏',
                    previousDirection: currentDetail.lines.find((l) => l.id === targetId)?.direction ?? null,
                    direction: '停半拍后低声追问，重音落在“躲”字',
                    overwritesManual: Boolean(
                      currentDetail.lines.find((l) => l.id === targetId)?.manualFields.includes('direction')
                    ),
                  },
                ],
                affectedLineIds: [targetId],
                rerecordSegmentIds: ['seg-1'],
                conflicts: [],
              }
            : null,
          usage: { knownTokens: 80, missing: 0, calls: 1, tools: 0 },
        };
      },
      async directorStop() {
        return true;
      },
      onDirectorProgress() {
        return () => {};
      },
      async directorAccept(input) {
        if (currentDetail.episode.scriptRev !== input.baseScriptRev) {
          throw new Error('本集剧本已更新，旧提案不能覆盖最新修改');
        }
        const prevRev = currentDetail.episode.scriptRev ?? 1;
        const patchMap = new Map(input.changes.map((c) => [c.lineId, c]));
        currentDetail = {
          ...currentDetail,
          episode: { ...currentDetail.episode, scriptRev: prevRev + 1 },
          lines: currentDetail.lines.map((line) => {
            const p = patchMap.get(line.id);
            return p ? { ...line, direction: p.direction, manualFields: [] } : line;
          }),
        };
        return { detail: structuredClone(currentDetail), previousScriptRev: prevRev };
      },
      async directorUndo(input) {
        currentDetail = {
          ...currentDetail,
          episode: { ...currentDetail.episode, scriptRev: input.currentScriptRev + 1 },
          lines: currentDetail.lines.map((line) =>
            line.id === 'L3' ? { ...line, direction: '紧接追问，尾音略扬' } : line
          ),
        };
        return structuredClone(currentDetail);
      },
      async saveSoundCue() {
        return { detail: structuredClone(currentDetail), previousScriptRev: currentDetail.episode.scriptRev ?? 1 };
      },
      async removeSoundCue() {
        return { detail: structuredClone(currentDetail), previousScriptRev: currentDetail.episode.scriptRev ?? 1 };
      },
      async toggleSegmentBreak() {
        return { detail: structuredClone(currentDetail), previousScriptRev: currentDetail.episode.scriptRev ?? 1 };
      },
      async updateSegmentSound() {
        return { detail: structuredClone(currentDetail), previousScriptRev: currentDetail.episode.scriptRev ?? 1 };
      },
      async planSegmentTrial() {
        return { ok: false, code: 'CONFIG', message: '未配置', issues: ['未配置'] };
      },
      async confirmSegmentTrial() {
        return { state: 'failed', code: 'CONFIG', message: '未配置', providerRequestId: null };
      },
      async cancelTrialQuote() {
        return false;
      },
      async readSegmentAudio() {
        return new Uint8Array();
      },
      async skipPendingCues() {
        return { detail: structuredClone(currentDetail), previousScriptRev: currentDetail.episode.scriptRev ?? 1 };
      },
      async planEpisodeProduce() {
        return { ok: false, code: 'CONFIG', message: '未配置', firstIssueLineId: null, issues: ['未配置'] };
      },
      async confirmEpisodeProduce() {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '未配置',
          completedSegments: 0,
          totalSegments: 0,
          providerRequestId: null,
          detail: null,
        };
      },
      async cancelProduceQuote() {
        return false;
      },
      onProduceProgress() {
        return () => {};
      },
      async planProductionJob() {
        return { ok: false, code: 'CONFIG', message: '未配置', firstIssueLineId: null, issues: ['未配置'] };
      },
      async confirmProductionJob() {
        return { ok: false, code: 'CONFIG', message: '未配置' };
      },
      async cancelProductionJob() {
        return false;
      },
      async stopProductionJob() {
        return false;
      },
      async getProductionJob() {
        return null;
      },
      async getActiveProductionJob() {
        return null;
      },
      async resumeProductionJob() {
        throw new Error('not used');
      },
      onProductionJobEvent() {
        return () => {};
      },
      async readMixAudio() {
        return new Uint8Array();
      },
      async recover() {
        throw new Error('unexpected recovery');
      },
      async cancelExport() {
        return false;
      },
      async exportMix() {
        throw new Error('not used');
      },
    };
    setEpisodesService(episodesMock);
    setWorkbenchService({
      async fetchWorks() {
        return [];
      },
      async fetchStudioStats() {
        return { dramaCount: 1, bgmCount: 12, sfxCount: 68, voiceCount: 0 };
      },
      async fetchCreationActivity() {
        return { events: [], isDemoData: false };
      },
    });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { render: () => h('div') } }],
    });

    const detailRef = ref<EpisodeStudioDetail>(structuredClone(currentDetail));
    let studio!: ReturnType<typeof useEpisodeStudio>;

    const Host = defineComponent({
      setup() {
        studio = useEpisodeStudio(detailRef, async () => {
          detailRef.value = structuredClone(currentDetail);
        });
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
      parentNode: (node) => (node.parent as Record<string, unknown> | null) ?? null,
      nextSibling: () => null,
    });
    const container = createNoopHost();
    const app = createApp(Host);
    app.use(createPinia());
    app.use(router);
    app.mount(container);
    await nextTick();

    // 1. 缺声只计本集出场的林夏（1 人），未出场人物不计入；待处理 2 句（L2, L3）
    expect(studio.issues.value).toEqual([1, 2]);
    expect(studio.groups.value.find((g) => g.kind === 'unbound')).toMatchObject({ count: 1, unit: '人' });
    expect(studio.groups.value.find((g) => g.kind === 'delivery')).toMatchObject({ count: 1, unit: '句' });
    expect(studio.current.value).toBe(1); // 自动定位第一处问题句 L2

    // 2. 给林夏绑定音色：L3 立即就绪，L2 仍缺演播指导 -> 必须停留在 L2（验收 D3）
    currentDetail = {
      ...currentDetail,
      work: {
        ...currentDetail.work,
        characters: currentDetail.work.characters.map((c) =>
          c.id === 'lin' ? { ...c, voiceId: 'v-1', voiceName: '清冷女声', voiceSource: 'design' } : c
        ),
      },
    };
    detailRef.value = structuredClone(currentDetail);
    await nextTick();
    expect(studio.issues.value).toEqual([1]); // 只剩 L2 缺演播指导
    expect(studio.flags.value[2]).toEqual([]); // L3 变为可配音
    expect(studio.current.value).toBe(1); // 停留在 L2 不跳走

    // 3. 未解决指导时点击生成配音：服务端复检拦截并定位到 L2，零语音请求（验收 D2）
    await studio.handleGeneratePrecheck();
    expect(precheckCalls).toBe(1);
    expect(studio.current.value).toBe(1);

    // 4. 补齐 L2 演播指导：所有待处理清零
    await studio.confirmDelivery('压低声线急促追问，尾音略紧');
    await nextTick();
    expect(studio.issues.value).toEqual([]);

    // 5. S7.4：Shift 连选引用范围 -> 纯讨论不改剧本 -> 提案放弃不改剧本 -> 采纳后支持撤销 -> 手改后旧提案标过期
    studio.quote(1, false);
    studio.quote(2, true);
    expect(studio.quoted.value).toBe(true);
    expect(studio.range.value).toEqual([1, 2]);
    const revBeforeDiscuss = studio.episode.value.scriptRev;

    await studio.handleDirectorDiscuss('先讨论为什么停顿', { providerId: 'p1', model: 'm1', effort: null });
    expect(studio.directorMessages.value.length).toBe(2);
    expect(studio.directorProposal.value).toBeNull();
    expect(studio.episode.value.scriptRev).toBe(revBeforeDiscuss);

    studio.quote(2, false);
    await studio.handleDirectorDiscuss('只调整这一句的接话', { providerId: 'p1', model: 'm1', effort: null });
    expect(studio.directorProposal.value).not.toBeNull();
    studio.handleDiscardProposal();
    expect(studio.directorProposal.value).toBeNull();
    expect(studio.episode.value.scriptRev).toBe(revBeforeDiscuss);

    await studio.handleDirectorDiscuss('只调整这一句的接话', { providerId: 'p1', model: 'm1', effort: null });
    expect(studio.directorProposal.value?.changes[0]?.lineId).toBe('L3');
    await studio.handleAcceptProposal();
    expect(studio.lines.value[2].direction).toBe('停半拍后低声追问，重音落在“躲”字');
    expect(studio.canUndoDirector.value).toBe(true);

    await studio.handleUndoDirector();
    expect(studio.lines.value[2].direction).toBe('紧接追问，尾音略扬');
    expect(studio.canUndoDirector.value).toBe(false);

    // 生成提案后外部手改脚本版本递增 -> proposalIsStale 为真且拒绝覆盖
    await studio.handleDirectorDiscuss('只调整这一句的接话', { providerId: 'p1', model: 'm1', effort: null });
    await studio.confirmDelivery('作者亲自改定的最新演播指导');
    await nextTick();
    expect(studio.proposalIsStale.value).toBe(true);
    await studio.handleAcceptProposal();
    expect(studio.directorProposal.value).toBeNull();

    app.unmount();
  });
});
