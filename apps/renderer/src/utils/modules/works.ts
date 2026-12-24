import type { WorkbenchDramaSummary, WorkbenchEpisodeSummary } from '@/types';

const COVER_EDGE_PX = 256;

const workShortTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const workFullTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/**
 * 将本地上传或内置预设封面居中裁切为 1:1 方形 PNG 字节数组，交由主进程校验并落盘受管目录。
 */
export const encodeSquareCoverPng = async (sourceUrl: string): Promise<Uint8Array> => {
  const image = new Image();
  image.src = sourceUrl;
  await image.decode();

  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (!width || !height) {
    throw new Error('无法读取封面图片尺寸，请重新选择图片。');
  }

  const canvas = document.createElement('canvas');
  canvas.width = COVER_EDGE_PX;
  canvas.height = COVER_EDGE_PX;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法处理封面图片，请重试。');
  }

  const edge = Math.min(width, height);
  ctx.drawImage(image, (width - edge) / 2, (height - edge) / 2, edge, edge, 0, 0, COVER_EDGE_PX, COVER_EDGE_PX);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) {
    throw new Error('封面图片编码失败，请重新选择图片。');
  }
  return new Uint8Array(await blob.arrayBuffer());
};

/**
 * 格式化作品编辑时间，区分界面展示短格式与悬停完整时间。
 */
export const formatWorkTime = (timestampMs: number): { short: string; full: string } => {
  if (!timestampMs || timestampMs <= 0) {
    return { short: '刚刚', full: '刚刚' };
  }
  return {
    short: workShortTimeFormatter.format(timestampMs),
    full: workFullTimeFormatter.format(timestampMs),
  };
};

/**
 * 将单集总时长（秒）格式化为可读的中文时长文案。
 */
export const formatDramaDuration = (totalSeconds: number): string => {
  if (!totalSeconds || totalSeconds <= 0) return '';
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const remMinutes = minutes % 60;
    return remMinutes > 0 ? `${hours} 小时 ${remMinutes} 分钟` : `${hours} 小时`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  }
  return `${seconds} 秒`;
};

/**
 * 组合单集的完整展示名称（用于列表展示与按完整集标题检索）。
 */
export const formatEpisodeFullTitle = (episode: Pick<WorkbenchEpisodeSummary, 'index' | 'title'>): string => {
  const trimmed = episode.title.trim();
  if (!trimmed) return `第 ${episode.index} 集 · 未命名`;
  if (/^第\s*\d+\s*集/.test(trimmed)) return trimmed;
  return `第 ${episode.index} 集 · ${trimmed}`;
};

/**
 * 严格遵循 PRD 3.1.2 的有声剧列表检索规则：
 * 去除首尾空白、忽略英文大小写，在作品名、作品简介与任一有效集完整标题（含集号与集数）中连续匹配；
 * 不检索作者、角色、原稿全文或未确认目录。
 */
export const matchesWorkSearch = (work: WorkbenchDramaSummary, rawQuery: string): boolean => {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;

  if (work.title.toLowerCase().includes(query)) return true;
  if ((work.synopsis ?? '').toLowerCase().includes(query)) return true;

  return work.episodes.some((episode) => {
    const full = formatEpisodeFullTitle(episode).toLowerCase();
    const compact = `第${episode.index}集`;
    return (
      full.includes(query) ||
      episode.title.toLowerCase().includes(query) ||
      compact.includes(query) ||
      String(episode.index) === query
    );
  });
};
