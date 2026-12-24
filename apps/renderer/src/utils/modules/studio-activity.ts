import type {
  ActivityCalendar,
  CreationActivityEvent,
  DailyActivity,
  RecentEpisodeNav,
  RecentWorkCard,
  WorkbenchDramaSummary,
  WorkbenchEpisodeSummary,
} from '@/types';

const editDateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const editFullDateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const compareIdsAsc = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * 计算作品用于排序的有效毫秒时间戳（优先完整更新时间，其次创建时间）
 */
export const workTimestamp = (work: WorkbenchDramaSummary): number => work.updatedAtMs || work.createdAtMs || 0;

/**
 * 解析作品当前应继续制作的单集：优先采用上次实际编辑且仍有效的单集，
 * 若该集已失效，则从已开始的单集中按编辑时间降序、同时间集号降序补位。
 */
export const resumeEpisode = (work: WorkbenchDramaSummary): WorkbenchEpisodeSummary | undefined => {
  if (work.lastEditedEpisodeId) {
    const matched = work.episodes.find((ep) => ep.id === work.lastEditedEpisodeId && !ep.planned);
    if (matched) return matched;
  }
  return [...work.episodes]
    .filter((ep) => !ep.planned)
    .sort((a, b) => (b.editedAtMs ?? 0) - (a.editedAtMs ?? 0) || b.index - a.index)[0];
};

/**
 * 对作品按标识去重后，按完整更新时间降序、同毫秒按作品 ID 升序取最多两部生成最近创作卡片。
 * 连续编辑同一作品多集只占一个位置，同名的不同作品各自保留。
 */
export const recentWorks = (works: readonly WorkbenchDramaSummary[]): RecentWorkCard[] => {
  const deduped = new Map<string, WorkbenchDramaSummary>();
  for (const work of works) {
    const existing = deduped.get(work.id);
    if (!existing || workTimestamp(work) >= workTimestamp(existing)) {
      deduped.set(work.id, work);
    }
  }

  return Array.from(deduped.values())
    .sort((a, b) => workTimestamp(b) - workTimestamp(a) || compareIdsAsc(a.id, b.id))
    .slice(0, 2)
    .map((work) => {
      const episode = resumeEpisode(work);
      const ts = workTimestamp(work);
      const route = { name: 'drama-detail', params: { dramaId: work.id } };
      return {
        id: work.id,
        title: work.title,
        coverUrl: work.coverUrl,
        updatedAt: ts ? editDateFormatter.format(ts) : '刚刚',
        updatedAtFull: ts ? editFullDateFormatter.format(ts) : '刚刚',
        latestUnit: episode?.title ?? (work.episodes.length ? `共 ${work.episodes.length} 集` : '暂无单集'),
        route,
        quickRoute: episode ? { name: 'episode', params: { dramaId: work.id, episodeId: episode.id } } : route,
        quickLabel: episode ? '继续制作' : '进入作品',
      };
    });
};

/**
 * 从同一作品数据源提取侧栏「最近编辑」单集列表：按单集维度展示，
 * 按单集编辑时间降序、同毫秒按作品 ID 与单集 ID 升序排列。
 */
export const buildRecentEpisodes = (works: readonly WorkbenchDramaSummary[], limit = 6): RecentEpisodeNav[] => {
  const deduped = new Map<string, RecentEpisodeNav>();

  for (const work of works) {
    for (const ep of work.episodes) {
      if (ep.planned) continue;
      const editedAtMs = ep.editedAtMs ?? (work.lastEditedEpisodeId === ep.id ? workTimestamp(work) : 0);
      if (editedAtMs <= 0) continue;
      const key = `${work.id}:${ep.id}`;
      const candidate: RecentEpisodeNav = {
        dramaId: work.id,
        dramaTitle: work.title,
        coverUrl: work.coverUrl,
        episodeId: ep.id,
        episodeIndex: ep.index,
        episodeTitle: ep.title,
        durationText: ep.durationText || '草稿',
        editedAtMs,
      };
      const prev = deduped.get(key);
      if (!prev || candidate.editedAtMs >= prev.editedAtMs) {
        deduped.set(key, candidate);
      }
    }
  }

  return Array.from(deduped.values())
    .sort(
      (a, b) =>
        b.editedAtMs - a.editedAtMs || compareIdsAsc(a.dramaId, b.dramaId) || compareIdsAsc(a.episodeId, b.episodeId)
    )
    .slice(0, limit);
};

/**
 * 使用本地年月日生成日期键（YYYY-MM-DD），避免 UTC 换算导致午夜跨日偏差
 */
export const localDateKey = (date: Date): string => {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

/**
 * 按本地日期、作品、单集与「编写剧本 / 制作有声剧」分别去重统计每日活动次数。
 * 同一天、同一作品的同一集在两类行为下各最多计一次，两项都完成计 2 次创作。
 */
export const aggregateDailyActivity = (events: readonly CreationActivityEvent[]): Record<string, DailyActivity> => {
  const buckets = new Map<string, { writing: Set<string>; producing: Set<string> }>();

  for (const event of events) {
    if (!event.dateKey || !event.dramaId || !event.episodeId) continue;
    let bucket = buckets.get(event.dateKey);
    if (!bucket) {
      bucket = { writing: new Set(), producing: new Set() };
      buckets.set(event.dateKey, bucket);
    }
    const unitKey = `${event.dramaId}:${event.episodeId}`;
    if (event.kind === 'writing') {
      bucket.writing.add(unitKey);
    } else {
      bucket.producing.add(unitKey);
    }
  }

  const result: Record<string, DailyActivity> = {};
  for (const [dateKey, bucket] of buckets) {
    result[dateKey] = {
      writing: bucket.writing.size,
      producing: bucket.producing.size,
    };
  }
  return result;
};

/**
 * 从截至指定本地日期的连续 365 天逐日汇总活动，返回周一对齐的网格、月份标注与活跃天数。
 * 不包含未来日期；单日颜色档位按合计 0、1、2、3、4 次及以上分五档。
 */
export const buildCalendar = (today: Date, activityFor: (date: Date) => DailyActivity): ActivityCalendar => {
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 364, 12);
  const offset = (cursor.getDay() + 6) % 7;
  const months: ActivityCalendar['months'] = [];

  const days = Array.from({ length: 365 }, (_, index) => {
    const row = (offset + index) % 7;
    const column = Math.floor((offset + index) / 7);
    const month = cursor.getMonth() + 1;
    if (index === 0 || cursor.getDate() === 1) {
      const previous = months.at(-1);
      if (previous && column - previous.column < 3) months.pop();
      if (column < 52) months.push({ column, label: `${month}月` });
    }

    const { writing, producing } = activityFor(cursor);
    const count = Math.max(0, writing) + Math.max(0, producing);
    const detail =
      [writing > 0 && `编写剧本 ${writing} 集`, producing > 0 && `制作有声剧 ${producing} 集`]
        .filter(Boolean)
        .join(' · ') || '暂无创作记录';

    const day = {
      key: localDateKey(cursor),
      date: `${cursor.getFullYear()}年${month}月${cursor.getDate()}日 · 周${'一二三四五六日'[row]}`,
      row,
      column,
      level: Math.min(count, 4),
      detail,
    };
    cursor.setDate(cursor.getDate() + 1);
    return day;
  });

  return {
    months,
    days,
    activeDays: days.filter((day) => day.level > 0).length,
  };
};
