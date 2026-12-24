import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { createPinia, setActivePinia } from 'pinia';

import { createDemoWorkbenchService, resetWorkbenchService, setWorkbenchService } from '@/services';
import { useWorkbenchStore } from '@/stores';
import type { CreationActivityEvent, WorkbenchDramaSummary } from '@/types';
import { aggregateDailyActivity, buildCalendar, buildRecentEpisodes, localDateKey, recentWorks } from '@/utils';

describe('工作台最近创作排序、去重与续作判定', () => {
  it('按作品去重、完整更新时间降序、同毫秒按作品 ID 升序，且最多返回两部', () => {
    const works: WorkbenchDramaSummary[] = [
      {
        id: 'drama-b',
        title: '同名作品',
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_005_000,
        lastEditedEpisodeId: 'ep-b1',
        episodes: [
          { id: 'ep-b1', index: 1, title: '第 1 集 · 开端', durationText: '05:00', editedAtMs: 1_700_000_005_000 },
        ],
      },
      {
        id: 'drama-a',
        title: '同名作品',
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_005_000,
        lastEditedEpisodeId: 'ep-a2',
        episodes: [
          { id: 'ep-a1', index: 1, title: '第 1 集 · 初遇', durationText: '04:00', editedAtMs: 1_700_000_003_000 },
          { id: 'ep-a2', index: 2, title: '第 2 集 · 追查', durationText: '06:30', editedAtMs: 1_700_000_005_000 },
        ],
      },
      // 同一作品重复条目应按作品 ID 去重，只占一个位置
      {
        id: 'drama-a',
        title: '同名作品',
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_004_000,
        episodes: [],
      },
      {
        id: 'drama-c',
        title: '更早的作品',
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_001_000,
        episodes: [],
      },
    ];

    const cards = recentWorks(works);
    expect(cards).toHaveLength(2);
    expect(cards.map((item) => item.id)).toEqual(['drama-a', 'drama-b']);
    expect(cards[0].quickLabel).toBe('继续制作');
    expect(cards[0].latestUnit).toBe('第 2 集 · 追查');
    expect(cards[0].quickRoute).toEqual({ name: 'episode', params: { dramaId: 'drama-a', episodeId: 'ep-a2' } });
  });

  it('无作品返回空数组，单部无单集作品显示进入作品与暂无单集，失效续作集自动回退有效集', () => {
    expect(recentWorks([])).toEqual([]);

    const singleEmpty: WorkbenchDramaSummary[] = [
      {
        id: 'drama-empty',
        title: '空白新剧',
        createdAtMs: 1_700_000_001_000,
        updatedAtMs: 1_700_000_002_000,
        episodes: [],
      },
    ];
    const singleCards = recentWorks(singleEmpty);
    expect(singleCards).toHaveLength(1);
    expect(singleCards[0].latestUnit).toBe('暂无单集');
    expect(singleCards[0].quickLabel).toBe('进入作品');
    expect(singleCards[0].quickRoute).toEqual({ name: 'drama-detail', params: { dramaId: 'drama-empty' } });

    const fallbackWork: WorkbenchDramaSummary[] = [
      {
        id: 'drama-fallback',
        title: '续作回退',
        createdAtMs: 1_700_000_001_000,
        updatedAtMs: 1_700_000_009_000,
        lastEditedEpisodeId: 'ep-removed',
        episodes: [
          { id: 'ep-1', index: 1, title: '第 1 集 · 有效集', durationText: '03:20', editedAtMs: 1_700_000_006_000 },
          { id: 'ep-2', index: 2, title: '第 2 集 · 未开始预建', durationText: '', planned: true },
        ],
      },
    ];
    const fallbackCards = recentWorks(fallbackWork);
    expect(fallbackCards[0].latestUnit).toBe('第 1 集 · 有效集');
    expect(fallbackCards[0].quickLabel).toBe('继续制作');
  });

  it('侧栏最近编辑按单集展示，与工作台按作品去重共享同一数据源', () => {
    const works: WorkbenchDramaSummary[] = [
      {
        id: 'drama-clock',
        title: '停摆的钟',
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_009_000,
        lastEditedEpisodeId: 'ep-2',
        episodes: [
          { id: 'ep-1', index: 1, title: '第 1 集 · 雨声', durationText: '06:00', editedAtMs: 1_700_000_005_000 },
          { id: 'ep-2', index: 2, title: '第 2 集 · 钟摆', durationText: '08:10', editedAtMs: 1_700_000_009_000 },
          { id: 'ep-3', index: 3, title: '第 3 集 · 预建', durationText: '', planned: true },
        ],
      },
    ];

    expect(recentWorks(works)).toHaveLength(1);
    const sidebarList = buildRecentEpisodes(works);
    expect(sidebarList).toHaveLength(2);
    expect(sidebarList.map((item) => item.episodeId)).toEqual(['ep-2', 'ep-1']);
  });
});

describe('创作足迹热力图去重计数与日历边界', () => {
  it('同日同作品同集的编写剧本与制作有声剧各最多计一次，两项完成计两次创作一个活跃日', () => {
    const today = new Date(2026, 11, 24, 15, 0, 0);
    const todayKey = localDateKey(today);
    const yesterday = new Date(2026, 11, 23, 15, 0, 0);
    const yesterdayKey = localDateKey(yesterday);

    const events: CreationActivityEvent[] = [
      // 同日同集重复编写 3 次 -> 只计 1 次编写
      { dateKey: todayKey, dramaId: 'd1', episodeId: 'e1', kind: 'writing' },
      { dateKey: todayKey, dramaId: 'd1', episodeId: 'e1', kind: 'writing' },
      { dateKey: todayKey, dramaId: 'd1', episodeId: 'e1', kind: 'writing' },
      // 同日同集重复制作 2 次 -> 只计 1 次制作
      { dateKey: todayKey, dramaId: 'd1', episodeId: 'e1', kind: 'producing' },
      { dateKey: todayKey, dramaId: 'd1', episodeId: 'e1', kind: 'producing' },
      // 昨日多集高强度创作（5 次）-> 档位封顶 4
      { dateKey: yesterdayKey, dramaId: 'd1', episodeId: 'e1', kind: 'writing' },
      { dateKey: yesterdayKey, dramaId: 'd1', episodeId: 'e1', kind: 'producing' },
      { dateKey: yesterdayKey, dramaId: 'd1', episodeId: 'e2', kind: 'writing' },
      { dateKey: yesterdayKey, dramaId: 'd2', episodeId: 'e1', kind: 'writing' },
      { dateKey: yesterdayKey, dramaId: 'd2', episodeId: 'e1', kind: 'producing' },
    ];

    const map = aggregateDailyActivity(events);
    expect(map[todayKey]).toEqual({ writing: 1, producing: 1 });
    expect(map[yesterdayKey]).toEqual({ writing: 3, producing: 2 });

    const cal = buildCalendar(today, (date) => map[localDateKey(date)] ?? { writing: 0, producing: 0 });
    expect(cal.days).toHaveLength(365);
    expect(cal.activeDays).toBe(2);

    const lastDay = cal.days.at(-1)!;
    expect(lastDay.key).toBe(todayKey);
    expect(lastDay.level).toBe(2);
    expect(lastDay.detail).toBe('编写剧本 1 集 · 制作有声剧 1 集');

    const prevDay = cal.days.at(-2)!;
    expect(prevDay.key).toBe(yesterdayKey);
    expect(prevDay.level).toBe(4);
    expect(prevDay.detail).toBe('编写剧本 3 集 · 制作有声剧 2 集');

    // 无活动日期为 0 档且文案为“暂无创作记录”
    expect(cal.days[0].level).toBe(0);
    expect(cal.days[0].detail).toBe('暂无创作记录');
  });

  it('跨日与零活动边界：全年无活动时活跃天数为 0 且不含未来日期', () => {
    const newYearEve = new Date(2026, 11, 31, 23, 59, 0);
    const cal = buildCalendar(newYearEve, () => ({ writing: 0, producing: 0 }));
    expect(cal.days).toHaveLength(365);
    expect(cal.activeDays).toBe(0);
    expect(cal.days[0].key).toBe('2026-01-01');
    expect(cal.days.at(-1)?.key).toBe('2026-12-31');
  });
});

describe('工作台 Store 独立加载与失败重试', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    resetWorkbenchService();
  });

  it('单一区块读取失败不伪装为空库且不影响其他区块，重试后恢复正常', async () => {
    setWorkbenchService(
      createDemoWorkbenchService({
        works: [],
        stats: { dramaCount: 0, bgmCount: 4, sfxCount: 9, voiceCount: 2 },
        activity: { events: [], isDemoData: false },
        failOnceSections: ['works', 'activity'],
      })
    );

    const store = useWorkbenchStore();
    await store.loadAll();

    expect(store.worksSection.status).toBe('error');
    expect(store.activitySection.status).toBe('error');
    // 资产统计独立成功，覆盖“无作品仍有素材和音色”场景
    expect(store.statsSection.status).toBe('ready');
    expect(store.stats).toEqual({ dramaCount: 0, bgmCount: 4, sfxCount: 9, voiceCount: 2 });

    await store.loadWorks();
    await store.loadActivity();
    expect(store.worksSection.status).toBe('ready');
    expect(store.activitySection.status).toBe('ready');
  });
});
