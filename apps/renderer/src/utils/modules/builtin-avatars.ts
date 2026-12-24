import agate from '@/assets/images/avatars/agate.webp';
import dusk from '@/assets/images/avatars/dusk.webp';
import ember from '@/assets/images/avatars/ember.webp';
import glacier from '@/assets/images/avatars/glacier.webp';
import iris from '@/assets/images/avatars/iris.webp';
import jade from '@/assets/images/avatars/jade.webp';
import petal from '@/assets/images/avatars/petal.webp';
import tide from '@/assets/images/avatars/tide.webp';

/**
 * 工作室概况按有声剧、素材与音色三类固定展示头像
 */
export const studioAvatars: Readonly<{ drama: string; assets: string; voice: string }> = {
  drama: jade,
  assets: agate,
  voice: glacier,
};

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
