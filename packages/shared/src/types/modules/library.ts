/** 音色目录。业务页面不接收鉴权信息或整份生成请求。 */
export interface SavedVoice {
  previewOnly?: boolean;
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
export type VoiceProfileChange = {
  id: string;
  name?: string;
  gender?: SavedVoice['gender'];
  age?: SavedVoice['age'];
  style?: string;
  /** 未传时保持头像，null 恢复默认。 */
  avatar?: Uint8Array | null;
};

/** 火山平台公开目录，不包含凭据或可由页面指定的下载地址。 */
export interface ArkPreset {
  avatarUrl?: string;
  id: string;
  name: string;
  speaker: string;
  gender: 'male' | 'female';
  scene: string;
  language: string;
}

export interface LibraryAPI {
  updateVoice: (patch: VoiceProfileChange) => Promise<void>;
  deletePersonalVoices: (
    ids: readonly string[]
  ) => Promise<{ deletedIds: string[]; failures?: { id: string; message: string }[]; detachedBindingCount: number }>;
  voices: () => Promise<{
    items: SavedVoice[];
    presets: ArkPreset[];
    bindings: { voiceId: string; dramaId: string; dramaTitle: string; characterId: string; characterName: string }[];
  }>;
  stats: () => Promise<{ dramaCount: number; voiceCount: number }>;
  works: () => Promise<import('./works').WorkSummary[]>;
  activity: () => Promise<{ dateKey: string; dramaId: string; episodeId: string; kind: 'writing' | 'producing' }[]>;
}
