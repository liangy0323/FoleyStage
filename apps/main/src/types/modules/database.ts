/**
 * 业务库的一次工作室概况查询，统计单位与工作台各入口一致。
 */
export interface StudioCounts {
  /**
   * 已保存的作品数，含尚未添加单集的作品。
   */
  dramaCount: number;
  /**
   * 仍在个人音色库中的设计和克隆音色数。
   */
  voiceCount: number;
  /**
   * 素材目录中未移除的音效条数。
   */
  sfxCount: number;
  /**
   * 素材目录中未移除的背景音乐首数。
   */
  bgmCount: number;
}

/**
 * 随应用内置的基础音效与背景音乐清单条目。
 */
export interface BuiltinCatalogFile {
  id: string;
  name: string;
  keywords: string[];
  loop: boolean;
  durationSec: number;
  relPath: string;
  fileName: string;
  format: string;
  bytes: number;
  sizeLabel: string;
  wave: number[];
}

export interface BuiltinSfxCatalogEntry extends BuiltinCatalogFile {
  category: string;
  object: string;
  action: string;
}

export interface BuiltinBgmCatalogEntry extends BuiltinCatalogFile {
  mood: string;
  sceneHint: string;
}

export type BuiltinCatalogEntry = BuiltinSfxCatalogEntry | BuiltinBgmCatalogEntry;
