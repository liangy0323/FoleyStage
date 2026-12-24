/** 音色目录。业务页面不接收鉴权信息或整份生成请求。 */
export interface SavedVoice {
  id: string;
  name: string;
  remoteId: string;
  model: string;
  workspaceId: string;
  gender: 'male' | 'female' | 'neutral';
  age: 'youth' | 'young' | 'middle' | 'elder';
  style: string;
  avatarUrl?: string;
  previewText: string;
  durationMs: number;
  createdAt: number;
  prompt: string;
  clone: { fileName: string; relativePath: string; durationMs: number; size: number; normalized: boolean } | null;
}
export interface LibraryItem {
  id: string;
  kind: 'sfx' | 'bgm';
  source: 'builtin' | 'local' | 'qwen';
  name: string;
  groupName: string;
  keywords: string[];
  sceneHint: string;
  description: string;
  objectName: string;
  actionName: string;
  loop: boolean;
  durationMs: number;
  fileName: string;
  format: string;
  sizeLabel: string;
  addedAt: number;
  hasAudio: boolean;
  wave: number[];
}
export type VoiceProfileChange = {
  id: string;
  name?: string;
  gender?: SavedVoice['gender'];
  age?: SavedVoice['age'];
  style?: string;
  /** 未传时保持头像，null 恢复默认。 */
  avatar?: Uint8Array | null;
};
export interface LocalAssetInput {
  kind: LibraryItem['kind'];
  name: string;
  groupName: string;
  keywords: string[];
  sceneHint: string;
  loop: boolean;
  fileName: string;
  audio: Uint8Array;
}

export interface LibraryAPI {
  updateVoice: (patch: VoiceProfileChange) => Promise<void>;
  importAsset: (input: LocalAssetInput) => Promise<LibraryItem>;
  removeAssets: (kind: LibraryItem['kind'], ids: readonly string[]) => Promise<string[]>;
  packStatus: () => Promise<boolean>;
  deletePersonalVoices: (ids: readonly string[]) => Promise<{ deletedIds: string[]; detachedBindingCount: number }>;
  audio: (id: string) => Promise<Uint8Array>;
  voices: () => Promise<{
    items: SavedVoice[];
    bindings: { voiceId: string; dramaId: string; dramaTitle: string; characterId: string; characterName: string }[];
  }>;
  assets: () => Promise<LibraryItem[]>;
  stats: () => Promise<{ dramaCount: number; voiceCount: number; sfxCount: number; bgmCount: number }>;
  works: () => Promise<
    {
      id: string;
      title: string;
      createdAtMs: number;
      updatedAtMs: number;
      lastEditedEpisodeId?: string;
      episodes: {
        id: string;
        title: string;
        index: number;
        editedAtMs?: number;
        planned: boolean;
        durationText: string;
      }[];
    }[]
  >;
  activity: () => Promise<{ dateKey: string; dramaId: string; episodeId: string; kind: 'writing' | 'producing' }[]>;
}
