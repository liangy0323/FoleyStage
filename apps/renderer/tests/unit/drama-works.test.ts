import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';

import { createAppRouter } from '@/router';
import {
  createDemoWorksService,
  resetVoiceLibraryService,
  resetWorkbenchService,
  resetWorksService,
  setVoiceLibraryService,
  setWorkbenchService,
  setWorksService,
} from '@/services';
import { useVoiceLibraryStore, useWorkbenchStore } from '@/stores';
import type { WorkDetail, WorksAPI } from '@foleystage/shared';
import type {
  VoiceActorOption,
  VoiceBindingRef,
  VoiceLibraryService,
  WorkbenchDramaSummary,
  WorkbenchService,
} from '@/types';
import {
  detectWorkDefaultMode,
  extractSuggestedWorkTitle,
  formatEpisodeFullTitle,
  matchesWorkSearch,
  NARRATOR_AVATAR,
  readManuscript,
  rolePortraits,
  suggestedEpisodeTitle,
} from '@/utils';
import { useWorkCreate } from '@/views/work-create/composables/use-work-create';

/**
 * 构造共享同一份隔离作品集合的工作台 + 作品服务适配器，
 * 验证首页统计、首页最近两部排序、有声剧检索与删除后跨页同步闭环。
 */
const setupIsolatedServices = (options?: {
  initialWorks?: WorkDetail[];
  voiceCount?: number;
  failFetchWorksOnce?: boolean;
  failDeleteOnce?: boolean;
}): {
  worksService: WorksAPI;
  workbenchService: WorkbenchService;
  setFailDeleteOnce: (next: boolean) => void;
} => {
  const demoWorks = createDemoWorksService({ initialWorks: options?.initialWorks ?? [] });
  let failFetchWorks = options?.failFetchWorksOnce ?? false;
  let failDelete = options?.failDeleteOnce ?? false;

  const worksService: WorksAPI = {
    ...demoWorks,
    async delete(id: string): Promise<void> {
      if (failDelete) {
        failDelete = false;
        throw new Error('模拟数据库删除失败，原作品数据未变动');
      }
      await demoWorks.delete(id);
    },
  };

  const workbenchService: WorkbenchService = {
    async fetchWorks(): Promise<WorkbenchDramaSummary[]> {
      if (failFetchWorks) {
        failFetchWorks = false;
        throw new Error('模拟作品列表读取失败');
      }
      return worksService.list();
    },
    async fetchStudioStats() {
      const list = await worksService.list();
      return {
        dramaCount: list.length,
        voiceCount: options?.voiceCount ?? 2,
      };
    },
    async fetchCreationActivity() {
      return { events: [], isDemoData: false };
    },
  };

  setWorksService(worksService);
  setWorkbenchService(workbenchService);

  return {
    worksService,
    workbenchService,
    setFailDeleteOnce(next: boolean): void {
      failDelete = next;
    },
  };
};

describe('S7.1 本地原稿解析、章目识别与制作方式建议', () => {
  it('卷章并存时不将卷名单独成集，完整保留原文与 Windows 换行', () => {
    const body = '序言\r\n第一卷 雨夜篇\r\n第一章 来电\r\n窗外暴雨。\r\n\r\n第二章 旧信\r\n桌上有信。\r\n';
    const parsed = readManuscript(body);

    expect(parsed.parts).toHaveLength(2);
    expect(parsed.parts[0].title).toBe('第一章 来电');
    expect(parsed.parts[1].title).toBe('第二章 旧信');
    // 拼接所有区间必须与原文逐字节一致
    const rebuilt = parsed.parts.map((part) => parsed.body.slice(part.start, part.end)).join('');
    expect(rebuilt).toBe(body);
    expect(suggestedEpisodeTitle(parsed.parts[0].title)).toBe('来电');
  });

  it('无章节标题正文归为单个“未命名”区间，仅有卷时按卷切分', () => {
    const plain = readManuscript('一段没有章标题的正文内容。');
    expect(plain.parts).toHaveLength(1);
    expect(plain.parts[0].title).toBe('未命名');

    const volumesOnly = readManuscript('第一卷 初雪\n雪落无声。\n第二卷 惊雷\n雷声突至。');
    expect(volumesOnly.parts).toHaveLength(2);
    expect(volumesOnly.parts[0].title).toBe('第一卷 初雪');
    expect(volumesOnly.parts[1].title).toBe('第二卷 惊雷');
  });

  it('自动识别剧本署名格式并按文件名或文首标题给出建议剧名', () => {
    expect(
      detectWorkDefaultMode('声明：本站提供下载 www.test.cn\n《古城》全集\n作者：阿远\n第一章 阁楼\n门在风里开了。')
    ).toBe('adapt');
    expect(detectWorkDefaultMode('旁白：门外响了两下。\n林夏：他今晚不回来吗？')).toBe('script');
    expect(detectWorkDefaultMode('暴雨敲打着老宅的窗棂，墙上的摆钟忽然停住了。')).toBe('adapt');
    expect(extractSuggestedWorkTitle('正文内容', '雨夜旧宅.txt')).toBe('雨夜旧宅');
    expect(extractSuggestedWorkTitle('# 停摆的钟\n正文内容', '')).toBe('停摆的钟');
    expect(extractSuggestedWorkTitle('《夜雨茶馆》\n正文内容', '')).toBe('夜雨茶馆');
  });

  it('小说的动作引语、零星冒号和章节名不会触发按剧本制作', () => {
    const prose = [
      '第1章：旧屋',
      '屋里没有开灯。',
      '姑娘没收刀，冷冷回了一句：“站住！”',
      '守夜人拢了拢袖子：“门关了吗？”',
      '他盯着她：“什么事？”',
    ];
    expect(detectWorkDefaultMode(prose.join('\r\n\r\n'))).toBe('adapt');
    expect(detectWorkDefaultMode('林夏说：“别动。”')).toBe('adapt');
    expect(detectWorkDefaultMode('巷口静了下来。\n暗号：月落。\n门忽然开了。')).toBe('adapt');
    expect(detectWorkDefaultMode('第一章：来电\n林夏：\n雨还在下。')).toBe('adapt');
  });

  it('单行署名、明确的旁白和语气括注，以及以署名对白为主的剧本仍优先识别', () => {
    expect(detectWorkDefaultMode('第一集 雨夜\r\n\r\n  林夏：“等等！”')).toBe('script');
    expect(detectWorkDefaultMode('场景：门外\n【脚步声】\n林夏：灯灭了。')).toBe('script');
    expect(detectWorkDefaultMode('屋内一片寂静。\n旁白：灯灭了。')).toBe('script');
    expect(detectWorkDefaultMode('门开了。\n林夏（低声）：等等！\n【黑场】')).toBe('script');
    expect(detectWorkDefaultMode('John: Wait.\n\n脚步声渐远。\n  林夏：等等！')).toBe('script');
  });

  it('创建页手选制作方式后，继续编辑原稿不会被自动建议覆盖', async () => {
    let form!: ReturnType<typeof useWorkCreate>;
    const app = createSSRApp({
      setup() {
        form = useWorkCreate();
        return () => null;
      },
    });
    await renderToString(app.use(createPinia()).use(createAppRouter()));
    form.handleText('林夏说：“别动。”');
    expect(form.mode.value).toBe('adapt');
    form.handleModeChange('script');
    form.handleText('林夏说：“别动。”\n门开了。');
    expect(form.mode.value).toBe('script');
    form.handleModeChange('faithful');
    form.handleText('旁白：门开了。\n林夏：别动。');
    expect(form.mode.value).toBe('faithful');
  });
});

describe('S7.1 有声剧检索与展示规则', () => {
  const sampleWorks: WorkbenchDramaSummary[] = [
    {
      id: 'w-1',
      title: 'Night Clock 停摆的钟',
      author: '幕声作者',
      synopsis: '旧宅雨夜钟声骤响，两位侦探追查真相',
      createdAtMs: 1_700_000_001_000,
      updatedAtMs: 1_700_000_005_000,
      episodes: [
        { id: 'ep-1', index: 1, title: '雨夜来电', durationText: '05:10', editedAtMs: 1_700_000_002_000 },
        { id: 'ep-8', index: 8, title: '旧信与雨夜', durationText: '07:00', editedAtMs: 1_700_000_005_000 },
      ],
    },
    {
      id: 'w-2',
      title: '夜雨茶馆',
      author: '林青',
      synopsis: '江南雨夜茶馆里的旧账与故人',
      createdAtMs: 1_700_000_002_000,
      updatedAtMs: 1_700_000_003_000,
      episodes: [],
    },
  ];

  it('支持作品名（忽略大小写和首尾空白）、简介与单集完整标题/集数连续检索，不检索作者', () => {
    expect(matchesWorkSearch(sampleWorks[0], '  night clock  ')).toBe(true);
    expect(matchesWorkSearch(sampleWorks[0], '侦探追查')).toBe(true);
    expect(matchesWorkSearch(sampleWorks[0], '第 8 集')).toBe(true);
    expect(matchesWorkSearch(sampleWorks[0], '第8集')).toBe(true);
    expect(matchesWorkSearch(sampleWorks[0], '8')).toBe(true);
    expect(matchesWorkSearch(sampleWorks[0], '旧信')).toBe(true);
    // 多集同时命中“雨夜”，按作品过滤只返回该作品一次
    expect(sampleWorks.filter((work) => matchesWorkSearch(work, '雨夜')).map((work) => work.id)).toEqual([
      'w-1',
      'w-2',
    ]);
    // PRD 3.1.2：不检索作者
    expect(matchesWorkSearch(sampleWorks[0], '幕声作者')).toBe(false);
    expect(matchesWorkSearch(sampleWorks[1], '林青')).toBe(false);
    expect(matchesWorkSearch(sampleWorks[1], '不存在的关键词')).toBe(false);
  });

  it('单集完整标题避免重复拼接集号', () => {
    expect(formatEpisodeFullTitle({ index: 1, title: '雨夜来电' })).toBe('第 1 集 · 雨夜来电');
    expect(formatEpisodeFullTitle({ index: 2, title: '第 2 集 · 钟摆' })).toBe('第 2 集 · 钟摆');
    expect(formatEpisodeFullTitle({ index: 3, title: '   ' })).toBe('第 3 集 · 未命名');
  });
});

describe('S7.1 作品增删改查与工作台实时联动', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    resetWorksService();
    resetWorkbenchService();
  });

  it('作品列表读取失败不伪装为空态，重试后恢复空库且保留全局资产统计', async () => {
    setupIsolatedServices({ failFetchWorksOnce: true, voiceCount: 3 });
    const store = useWorkbenchStore();
    await store.loadAll();

    expect(store.worksSection.status).toBe('error');
    expect(store.works).toEqual([]);
    expect(store.stats).toEqual({ dramaCount: 0, voiceCount: 3 });

    await store.loadWorks();
    expect(store.worksSection.status).toBe('ready');
    expect(store.works).toEqual([]);
    expect(store.recentWorkCards).toEqual([]);
  });

  it('创建空作品、同名作品隔离、只读浏览保序、编辑同步、删除失败回滚与删空保全局统计', async () => {
    const { setFailDeleteOnce } = setupIsolatedServices({ voiceCount: 2 });
    const store = useWorkbenchStore();
    await store.loadAll();

    expect(store.stats.dramaCount).toBe(0);
    expect(store.recentWorkCards).toEqual([]);

    // 1. 创建第一部空作品：独立旁白 + 零集 + 故事档案初态
    const w1 = await store.createWork({
      speechEngine: 'qwen',
      title: '停摆的钟',
      author: '幕声',
      synopsis: '第一部简介',
    });
    expect(w1.episodeCount).toBe(0);
    expect(w1.characterCount).toBe(1);
    expect(w1.characters[0]).toMatchObject({ id: 'narrator', name: '旁白', roleType: 'narrator', voiceId: null });
    expect(w1.bookRev).toBe(0);
    expect(w1.outlineMd).toBeNull();
    expect(w1.manuscriptCount).toBe(0);
    expect(store.stats.dramaCount).toBe(1);
    expect(store.recentWorkCards).toHaveLength(1);
    expect(store.recentWorkCards[0]).toMatchObject({
      id: w1.id,
      title: '停摆的钟',
      latestUnit: '暂无单集',
      quickLabel: '进入作品',
    });

    // 2. 再创建两部同名作品，确认首页仅展示最近两部且两部同名按 ID 区分
    await new Promise((resolve) => setTimeout(resolve, 10));
    const w2 = await store.createWork({ speechEngine: 'qwen', title: '夜雨茶馆', synopsis: '江南雨夜' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const w3 = await store.createWork({ speechEngine: 'qwen', title: '夜雨茶馆', synopsis: '北境驿站' });

    expect(w2.id).not.toBe(w3.id);
    expect(store.stats.dramaCount).toBe(3);
    expect(store.recentWorkCards.map((card) => card.id)).toEqual([w3.id, w2.id]);

    // 3. 单纯浏览最旧作品 w1，首页最近两部排序绝不改变
    const browsed = await store.getWorkDetail(w1.id);
    expect(browsed?.id).toBe(w1.id);
    expect(store.recentWorkCards.map((card) => card.id)).toEqual([w3.id, w2.id]);

    // 4. 编辑 w1 后，列表与首页同步更新且 w1 跃升至最近首位
    await new Promise((resolve) => setTimeout(resolve, 10));
    const edited = await store.updateWork({
      id: w1.id,
      title: '停摆的钟 · 修订',
      synopsis: '修订后的简介',
    });
    expect(edited.title).toBe('停摆的钟 · 修订');
    expect(store.recentWorkCards.map((card) => card.id)).toEqual([w1.id, w3.id]);
    expect(store.recentWorkCards[0].title).toBe('停摆的钟 · 修订');

    // 5. 模拟删除失败：原作品与计数完全保留
    setFailDeleteOnce(true);
    await expect(store.deleteWork(w3.id)).rejects.toThrow(/删除失败/);
    expect(store.stats.dramaCount).toBe(3);
    expect(store.works.some((item) => item.id === w3.id)).toBe(true);

    // 6. 重试删除同名作品 w3：另一部同名作品 w2 保留，首页补位为 [w1, w2]
    await store.deleteWork(w3.id);
    expect(store.stats.dramaCount).toBe(2);
    expect(store.works.some((item) => item.id === w2.id)).toBe(true);
    expect(store.works.some((item) => item.id === w3.id)).toBe(false);
    expect(store.recentWorkCards.map((card) => card.id)).toEqual([w1.id, w2.id]);

    // 7. 删除剩余作品回到空态，全局音色和素材数量不得清零
    await store.deleteWork(w2.id);
    await store.deleteWork(w1.id);
    expect(store.works).toEqual([]);
    expect(store.recentWorkCards).toEqual([]);
    expect(store.stats).toEqual({ dramaCount: 0, voiceCount: 2 });
  });
});

describe('S7.2 角色与音色绑定、旁白独立维护与删除音色联动', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    resetVoiceLibraryService();
    resetWorksService();
    resetWorkbenchService();
  });

  it('两部作品的旁白共用固定头像且资料/音色完全独立，角色增删改与音色删除跨页同步', async () => {
    const personalVoice: VoiceActorOption = {
      id: 'voice-personal-1',
      label: '清冷女声',
      provider: 'qwen',
      gender: 'female',
      ageGroup: 'young',
      source: 'design',
      style: '冷静克制',
      remoteVoiceId: 'remote-1',
      designMeta: {
        remoteVoiceId: 'remote-1',
        prompt: '冷静克制',
        previewText: '门外响了两下，屋里忽然安静下来。',
        previewDurationSec: 4,
        updatedAt: '刚刚',
      },
    };
    const { worksService } = setupIsolatedServices({ voiceCount: 1 });
    let catalogVoices: VoiceActorOption[] = [personalVoice];

    const collectBindings = async (): Promise<Record<string, VoiceBindingRef[]>> => {
      const bindings: Record<string, VoiceBindingRef[]> = {};
      const works = await worksService.list();
      for (const summary of works) {
        const detail = await worksService.get(summary.id);
        for (const role of detail?.characters ?? []) {
          if (!role.voiceId) continue;
          const bucket = bindings[role.voiceId] ?? [];
          bucket.push({
            dramaId: summary.id,
            dramaTitle: summary.title,
            characterId: role.id,
            characterName: role.name,
          });
          bindings[role.voiceId] = bucket;
        }
      }
      return bindings;
    };

    const voiceService: VoiceLibraryService = {
      async fetchCatalog() {
        return { voices: [...catalogVoices], bindings: await collectBindings() };
      },
      getPersonalVoiceCount() {
        return catalogVoices.length;
      },
      async loadNextPage() {
        return;
      },
      ensurePlayableAudioUrl() {
        return 'blob:test-preview';
      },
      async generateDesignTrial() {
        throw new Error('not used in unit test');
      },
      async createDesignedVoice() {
        throw new Error('not used in unit test');
      },
      async createClonedVoice() {
        throw new Error('not used in unit test');
      },
      async updateVoiceProfile() {
        return undefined;
      },
      async deletePersonalVoices(ids) {
        const idSet = new Set(ids);
        const bindings = await collectBindings();
        let detachedBindingCount = 0;
        for (const id of ids) {
          for (const ref of bindings[id] ?? []) {
            await worksService.bindCharacterVoice({
              workId: ref.dramaId,
              characterId: ref.characterId,
              voiceId: null,
            });
            detachedBindingCount += 1;
          }
        }
        catalogVoices = catalogVoices.filter((voice) => !idSet.has(voice.id));
        return { deletedIds: [...ids], detachedBindingCount };
      },
    };
    setVoiceLibraryService(voiceService);

    const workbenchStore = useWorkbenchStore();
    const voiceStore = useVoiceLibraryStore();
    await workbenchStore.loadAll();
    await voiceStore.loadCatalog();

    const workA = await workbenchStore.createWork({ speechEngine: 'qwen', title: '停摆的钟' });
    const workB = await workbenchStore.createWork({ speechEngine: 'qwen', title: '夜雨茶馆' });

    // 两部作品旁白共用固定头像
    expect(rolePortraits(workA.characters).get('narrator')).toBe(NARRATOR_AVATAR);
    expect(rolePortraits(workB.characters).get('narrator')).toBe(NARRATOR_AVATAR);

    // 禁止普通角色使用“旁白”
    await expect(workbenchStore.saveCharacter({ workId: workA.id, name: '旁白' })).rejects.toThrow(/旁白/);

    // 独立编辑作品 A 旁白并新增角色林夏
    const editedA = await workbenchStore.saveCharacter({
      workId: workA.id,
      id: 'narrator',
      name: '旧宅说书人',
      storyProfile: '低沉克制',
      aliases: ['说书人'],
    });
    expect(editedA.characters[0].name).toBe('旧宅说书人');
    const detailB = await workbenchStore.getWorkDetail(workB.id);
    expect(detailB?.characters[0].name).toBe('旁白');
    expect(detailB?.characters[0].storyProfile).toBe('');

    const withLin = await workbenchStore.saveCharacter({
      workId: workA.id,
      name: '林夏',
      roleType: 'lead',
      storyProfile: '冷静理性',
      aliases: ['夏夏'],
    });
    expect(withLin.characterCount).toBe(2);
    const lin = withLin.characters.find((item) => item.name === '林夏');
    expect(lin).toBeDefined();

    // 绑定个人音色到作品 A 林夏与作品 B 旁白，验证音色库绑定清单实时同步
    await workbenchStore.bindCharacterVoice({
      workId: workA.id,
      characterId: lin!.id,
      voiceId: personalVoice.id,
    });
    await workbenchStore.bindCharacterVoice({
      workId: workB.id,
      characterId: 'narrator',
      voiceId: personalVoice.id,
    });
    expect(voiceStore.getVoiceBindings(personalVoice.id)).toHaveLength(2);

    // 禁止删除旁白，可正常删除非旁白角色
    await expect(workbenchStore.deleteCharacter({ workId: workA.id, characterId: 'narrator' })).rejects.toThrow(/旁白/);

    // 在音色库删除已绑定音色：解绑两处角色、更新工作台音色总数、保留作品和角色
    const deleted = await voiceStore.deletePersonalVoices([personalVoice.id]);
    expect(deleted).toEqual({ deletedIds: [personalVoice.id], detachedBindingCount: 2 });
    expect(workbenchStore.stats.voiceCount).toBe(0);
    expect(workbenchStore.stats.dramaCount).toBe(2);

    const reloadedA = await workbenchStore.getWorkDetail(workA.id);
    const reloadedB = await workbenchStore.getWorkDetail(workB.id);
    expect(reloadedA?.characters.find((item) => item.id === lin!.id)?.voiceId).toBeNull();
    expect(reloadedB?.characters[0].voiceId).toBeNull();

    // 删除非旁白角色林夏后，角色数回落为 1
    const afterRemoveLin = await workbenchStore.deleteCharacter({
      workId: workA.id,
      characterId: lin!.id,
    });
    expect(afterRemoveLin.characterCount).toBe(1);
  });
});
