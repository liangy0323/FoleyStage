import agate from '@/assets/images/avatars/agate.webp';
import dusk from '@/assets/images/avatars/dusk.webp';
import ember from '@/assets/images/avatars/ember.webp';
import glacier from '@/assets/images/avatars/glacier.webp';
import iris from '@/assets/images/avatars/iris.webp';
import jade from '@/assets/images/avatars/jade.webp';
import narrator from '@/assets/images/avatars/narrator.webp';
import petal from '@/assets/images/avatars/petal.webp';
import tide from '@/assets/images/avatars/tide.webp';

/**
 * 全剧旁白角色共用的青绿色声波粒子麦克风固定头像
 */
export const NARRATOR_AVATAR: string = narrator;

/**
 * 工作室概况按有声剧、素材与音色三类固定展示头像
 */
export const studioAvatars: Readonly<{ drama: string; assets: string; voice: string }> = {
  drama: jade,
  assets: agate,
  voice: glacier,
};

/**
 * 新建有声剧提供的 8 张内置水彩预设封面
 */
export const COVER_PRESETS: readonly { readonly name: string; readonly src: string }[] = [
  { name: '潮汐', src: tide },
  { name: '松烟', src: jade },
  { name: '冰川', src: glacier },
  { name: '鸢尾', src: iris },
  { name: '云霞', src: agate },
  { name: '花笺', src: petal },
  { name: '赤焰', src: ember },
  { name: '暮色', src: dusk },
] as const;

const avatars = [glacier, dusk, tide, agate, ember, petal, jade, iris] as const;

/**
 * 从内置水彩头像中随机选取一张作为通用缺省封面
 */
export const randomBuiltinAvatar = (): string => avatars[Math.floor(Math.random() * avatars.length)];

/**
 * 将作品标识稳定映射到内置头像，改名、排序或刷新后保持一致
 */
export const projectAvatar = (projectId: string): string => {
  let hash = 0;
  for (const char of projectId) {
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  }
  return avatars[hash % avatars.length];
};

/**
 * 解析作品角色列表的展示头像：
 * 旁白固定共用专属粒子麦克风头像；其余角色优先使用自定义头像，缺省在同一阵容中错开内置水彩头像。
 */
export const rolePortraits = (
  roles: readonly { id: string; name: string; roleType: string; avatarUrl?: string }[]
): Map<string, string> => {
  const portraits = new Map<string, string>();
  const used = new Set<string>();
  for (const role of roles) {
    if (role.roleType === 'narrator') {
      portraits.set(role.id, narrator);
      continue;
    }
    if (used.size === avatars.length) used.clear();
    const preferred = projectAvatar(role.name || role.id);
    const fallback = used.has(preferred) ? (avatars.find((src) => !used.has(src)) ?? preferred) : preferred;
    used.add(fallback);
    portraits.set(role.id, role.avatarUrl || fallback);
  }
  return portraits;
};
