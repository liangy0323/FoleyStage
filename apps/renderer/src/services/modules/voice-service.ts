import { DEFAULT_WORKSPACE_ROOT } from '@/constants';
import { createDemoVoiceWav } from '@/engine/audio-recorder';
import type {
  CharacterAgeGroup,
  CharacterGender,
  CreateClonedVoiceInput,
  CreateDesignedVoiceInput,
  UpdateVoiceProfileInput,
  VoiceActorOption,
  VoiceBindingRef,
  VoiceLibraryService,
  VoiceSource,
  VoiceTrialResult,
} from '@/types';
import { getAudioExtension } from '@/utils';

const TTS_PROVIDER = '百炼千问';

const cloneVoiceActor = (voice: VoiceActorOption): VoiceActorOption => ({
  ...voice,
  designMeta: voice.designMeta ? { ...voice.designMeta } : undefined,
  cloneMeta: voice.cloneMeta ? { ...voice.cloneMeta } : undefined,
});

const cloneBindingsMap = (source: Record<string, VoiceBindingRef[]>): Record<string, VoiceBindingRef[]> => {
  const result: Record<string, VoiceBindingRef[]> = {};
  for (const [voiceId, list] of Object.entries(source)) {
    result[voiceId] = list.map((item) => ({ ...item }));
  }
  return result;
};

const resolveVoiceFrequency = (gender: CharacterGender, ageGroup: CharacterAgeGroup, seed: string): number => {
  const base = gender === 'female' ? 236 : gender === 'neutral' ? 196 : 148;
  const ageShift = ageGroup === 'youth' ? 22 : ageGroup === 'young' ? 6 : ageGroup === 'middle' ? -10 : -22;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (Math.imul(hash, 31) + seed.charCodeAt(i)) >>> 0;
  }
  return base + ageShift + ((hash % 17) - 8);
};

const createLocalVoiceBlobUrl = (durationSec: number, freqHz: number): string => {
  const wavBuffer = createDemoVoiceWav(Math.max(2, Math.min(12, Math.round(durationSec))), 22050, freqHz);
  const blob = new Blob([wavBuffer], { type: 'audio/wav' });
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(blob);
  }
  return `mock-voice-audio://${Math.round(freqHz)}-${Math.round(durationSec)}`;
};

/**
 * 构造初始本地演示音色清单（涵盖我的音色、内置声音与音色克隆）
 */
export const createInitialVoiceCatalog = (): VoiceActorOption[] => [
  {
    id: 'voice-design-innkeeper',
    label: '微哑带笑掌柜女声',
    provider: TTS_PROVIDER,
    gender: 'female',
    ageGroup: 'middle',
    style: '三十多岁江湖女掌柜，嗓音微哑温润，尾音带三分笑意与试探感',
    source: 'design',
    language: 'zh',
    designMeta: {
      remoteVoiceId: 'demo-design-20261218-rb04',
      prompt:
        '35岁中国女性，江湖客栈女掌柜，嗓音微哑温润有厚度，语速从容不急，尾音带三分笑意与若有似无的试探感，近场自然聊天质感，吐字清晰松弛。',
      previewText: '哟，二位大人还在忙活呢？外头雨越下越大，我顺手温了壶老酒……顺道打听一句，那具无名尸，可认出是谁了？',
      previewDurationSec: 8,
      linkedNovelId: 'drama-rainy',
      linkedNovelTitle: '雨夜刀声',
      linkedCharacterId: 'ch-rainy-innkeeper',
      linkedCharacterName: '老板娘',
      updatedAt: '昨天',
    },
  },
  {
    id: 'voice-design-sister',
    label: '冷静隐忍孤女声线',
    provider: TTS_PROVIDER,
    gender: 'female',
    ageGroup: 'young',
    style: '二十出头清冷克制女声，短句干脆，压低气声时有紧绷张力',
    source: 'design',
    language: 'zh',
    designMeta: {
      remoteVoiceId: 'demo-design-20261220-dk01',
      prompt:
        '22岁中国女性，外柔内狠的逃亡孤女，中低音区清亮克制，语速偏稳，短句落地干脆，收尾利落不拖音，贴近麦克风自然对白感。',
      previewText: '您上个月来吃过他的丧席，还问我？两文渡钱就在案上，劳烦老周早些开牌放行。',
      previewDurationSec: 6,
      linkedNovelId: 'drama-ferry',
      linkedNovelTitle: '渡口两文钱',
      linkedCharacterId: 'ch-ferry-sister',
      linkedCharacterName: '姐姐',
      updatedAt: '2 小时前',
    },
  },
  {
    id: 'voice-design-ferry-oldman',
    label: '油滑渡口老船头',
    provider: TTS_PROVIDER,
    gender: 'male',
    ageGroup: 'elder',
    style: '五十多岁江湖摆渡人，略带沙哑烟嗓，说话慢半拍爱留余地',
    source: 'design',
    language: 'zh',
    designMeta: {
      remoteVoiceId: 'demo-design-20261210-dk02',
      prompt:
        '55岁中国男性，守渡二十年的老船头，声音略带沙哑颗粒感，语气圆滑不紧不慢，习惯拉长句中气口试探对方，生活化自然口语感。',
      previewText: '活人两文，死人免钱。小姑娘，这雨越下越大……里头那个，多大了？',
      previewDurationSec: 6,
      linkedNovelId: 'drama-ferry',
      linkedNovelTitle: '渡口两文钱',
      linkedCharacterId: 'ch-ferry-oldman',
      linkedCharacterName: '老周',
      updatedAt: '8 天前',
    },
  },
  {
    id: 'voice-male-lead-cold',
    label: '清冷青年音 · 微哑',
    provider: TTS_PROVIDER,
    gender: 'male',
    ageGroup: 'young',
    style: '冷峻少言、带三分讽意与气息感',
    source: 'clone',
    language: 'zh',
    cloneMeta: {
      remoteVoiceId: 'demo-clone-m8k2p1-a4f9',
      sourceAudioName: 'shen_qingwu_dry.wav',
      sourceAudioPath: `${DEFAULT_WORKSPACE_ROOT}\\voices\\demo-clone-m8k2p1-a4f9\\source.wav`,
      sourceDurationSec: 28,
      sourceSizeBytes: 2_621_440,
      previewText: '这把刀上一次见血，还是三年前的洛阳雪夜。陆大人，你来得比我想的晚了半柱香。',
      previewDurationSec: 7,
      needVolumeNormalization: true,
      updatedAt: '2 天前',
    },
  },
  {
    id: 'voice-clone-scholar',
    label: '温润书生音 · 轻缓',
    provider: TTS_PROVIDER,
    gender: 'male',
    ageGroup: 'young',
    style: '书卷清朗、咬字柔和，适合古风文士或内心独白',
    source: 'clone',
    language: 'zh',
    cloneMeta: {
      remoteVoiceId: 'demo-clone-m9n4q7-c2e1',
      sourceAudioName: 'scholar_reading_35s.m4a',
      sourceAudioPath: `${DEFAULT_WORKSPACE_ROOT}\\voices\\demo-clone-m9n4q7-c2e1\\source.m4a`,
      sourceDurationSec: 35,
      sourceSizeBytes: 942_080,
      previewText: '长安雨后青石板微凉，檐下茶烟未散，故人已远行千里。',
      previewDurationSec: 6,
      needVolumeNormalization: true,
      updatedAt: '2 天前',
    },
  },
  {
    id: 'voice-clone-wanderer',
    label: '沙哑江湖老客',
    provider: TTS_PROVIDER,
    gender: 'male',
    ageGroup: 'elder',
    style: '烟嗓沧桑、节奏沉缓，适合客栈掌柜与隐世高人',
    source: 'clone',
    language: 'zh',
    cloneMeta: {
      remoteVoiceId: 'demo-clone-l7p3x9-9b04',
      sourceAudioName: 'old_innkeeper_sample.mp3',
      sourceAudioPath: `${DEFAULT_WORKSPACE_ROOT}\\voices\\demo-clone-l7p3x9-9b04\\source.mp3`,
      sourceDurationSec: 42,
      sourceSizeBytes: 1_363_148,
      previewText: '二位客官，雨这么大，温好的烧刀子再不喝，可就凉透了。',
      previewDurationSec: 6,
      needVolumeNormalization: false,
      updatedAt: '9 天前',
    },
  },
  {
    id: 'voice-narrator-deep',
    label: '许南川',
    provider: TTS_PROVIDER,
    gender: 'male',
    ageGroup: 'young',
    style: '语调沉稳，适合长篇叙事和故事旁白',
    source: 'preset',
    language: 'zh',
    voiceCategory: 'natural',
    remoteVoiceId: 'xunanchuan_v3.1',
  },
  {
    id: 'voice-female-lead-clear',
    label: '龙安欢',
    provider: TTS_PROVIDER,
    gender: 'female',
    ageGroup: 'young',
    style: '语气明快，适合活泼的日常对白',
    source: 'preset',
    language: 'zh',
    voiceCategory: 'natural',
    remoteVoiceId: 'longanhuan_v3.1',
  },
  {
    id: 'voice-female-soft',
    label: '龙安灵心',
    provider: TTS_PROVIDER,
    gender: 'female',
    ageGroup: 'young',
    style: '轻柔细腻，适合低声倾诉和情感独白',
    source: 'preset',
    language: 'zh',
    voiceCategory: 'natural',
    remoteVoiceId: 'longanlingxin_v3.1',
  },
  {
    id: 'voice-narrator-warm',
    label: '龙安风悦',
    provider: TTS_PROVIDER,
    gender: 'female',
    ageGroup: 'young',
    style: '吐字清晰，适合轻松交谈和生活化旁白',
    source: 'preset',
    language: 'zh',
    voiceCategory: 'natural',
    remoteVoiceId: 'longanfengyue_v3.1',
  },
];

/**
 * 构造初始本地模拟角色绑定关系，用于验收音色详情跳转与删除解绑提示
 */
export const createInitialVoiceBindings = (): Record<string, VoiceBindingRef[]> => ({
  'voice-design-innkeeper': [
    { dramaId: 'drama-rainy', dramaTitle: '雨夜刀声', characterId: 'ch-rainy-innkeeper', characterName: '老板娘' },
    { dramaId: 'drama-clock', dramaTitle: '停摆的钟', characterId: 'ch-clock-keeper', characterName: '旧宅女管家' },
    { dramaId: 'drama-ferry', dramaTitle: '渡口两文钱', characterId: 'ch-ferry-tea', characterName: '茶摊妇人' },
    { dramaId: 'drama-clock', dramaTitle: '停摆的钟', characterId: 'ch-clock-guest', characterName: '匿名来电者' },
  ],
  'voice-design-sister': [
    { dramaId: 'drama-ferry', dramaTitle: '渡口两文钱', characterId: 'ch-ferry-sister', characterName: '姐姐' },
  ],
  'voice-design-ferry-oldman': [
    { dramaId: 'drama-ferry', dramaTitle: '渡口两文钱', characterId: 'ch-ferry-oldman', characterName: '老周' },
  ],
  'voice-male-lead-cold': [
    { dramaId: 'drama-rainy', dramaTitle: '雨夜刀声', characterId: 'ch-rainy-shen', characterName: '沈青梧' },
  ],
  'voice-clone-scholar': [
    { dramaId: 'drama-rainy', dramaTitle: '雨夜刀声', characterId: 'ch-rainy-lu', characterName: '陆昭' },
  ],
});

/**
 * 构造超过 50 条我的音色的分页验收数据集（含同名不同 ID 音色与多角色绑定）
 */
export const buildLargeVoiceCatalog = (extraDesignCount = 53): VoiceActorOption[] => {
  const base = createInitialVoiceCatalog();
  const genders: readonly CharacterGender[] = ['female', 'male', 'neutral'];
  const ages: readonly CharacterAgeGroup[] = ['youth', 'young', 'middle', 'elder'];
  const extras: VoiceActorOption[] = [];

  for (let i = 1; i <= extraDesignCount; i += 1) {
    const gender = genders[i % genders.length];
    const ageGroup = ages[i % ages.length];
    const indexLabel = String(i).padStart(2, '0');
    // 刻意包含一对同名不同 ID 音色以验证按 ID 精确区分删除
    const label = i <= 2 ? '同名测试声线' : `演示定制声线 ${indexLabel}`;
    extras.push({
      id: `voice-design-batch-${indexLabel}`,
      label,
      provider: TTS_PROVIDER,
      gender,
      ageGroup,
      style: `分页演示声线第 ${indexLabel} 号，自然口语对白与清晰吐字`,
      source: 'design',
      language: 'zh',
      designMeta: {
        remoteVoiceId: `demo-design-batch-${indexLabel}`,
        prompt: `分页演示音色描述 #${indexLabel}，贴近麦克风自然对白感，语句停顿清楚。`,
        previewText: `这是分页验收第 ${indexLabel} 条演示音色的试镜台词，用于检查 18 条分页和全选边界。`,
        previewDurationSec: 5,
        updatedAt: '演示批次',
      },
    });
  }

  return [...base.slice(0, 3), ...extras, ...base.slice(3)];
};

/**
 * 构造隔离的本地演示音色服务适配器，支持分页追加失败与重试验收
 */
export const createDemoVoiceLibraryService = (options?: {
  voices?: VoiceActorOption[];
  bindings?: Record<string, VoiceBindingRef[]>;
  failOnceCatalog?: boolean;
  failOnceAppend?: boolean;
  alwaysFailAppend?: boolean;
  trialDelayMs?: number;
}): VoiceLibraryService => {
  let catalog = (options?.voices ?? createInitialVoiceCatalog()).map(cloneVoiceActor);
  const bindingsMap = cloneBindingsMap(options?.bindings ?? createInitialVoiceBindings());
  const generatedAudioUrls = new Map<string, string>();
  let shouldFailCatalogOnce = Boolean(options?.failOnceCatalog);
  let shouldFailAppendOnce = Boolean(options?.failOnceAppend);
  const alwaysFailAppend = Boolean(options?.alwaysFailAppend);
  const trialDelayMs = options?.trialDelayMs ?? 180;
  let seq = 1;

  const delay = async (ms: number): Promise<void> => {
    if (ms > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, ms));
    }
  };

  const getPersonalVoiceCount = (): number => catalog.filter((item) => item.source !== 'preset').length;

  const ensurePlayableAudioUrl = (voice: VoiceActorOption): string => {
    const existing = voice.designMeta?.previewAudioUrl ?? voice.cloneMeta?.previewAudioUrl ?? voice.previewAudioUrl;
    if (existing) return existing;

    const cached = generatedAudioUrls.get(voice.id);
    if (cached) return cached;

    const durationSec = voice.designMeta?.previewDurationSec ?? voice.cloneMeta?.previewDurationSec ?? 5;
    const url = createLocalVoiceBlobUrl(durationSec, resolveVoiceFrequency(voice.gender, voice.ageGroup, voice.id));
    generatedAudioUrls.set(voice.id, url);
    return url;
  };

  return {
    async fetchCatalog() {
      if (shouldFailCatalogOnce) {
        shouldFailCatalogOnce = false;
        throw new Error('暂时无法读取音色库（模拟首次读取失败，点击重试可恢复）');
      }
      return {
        voices: catalog.map(cloneVoiceActor),
        bindings: cloneBindingsMap(bindingsMap),
      };
    },

    async loadNextPage(_source: VoiceSource, _nextOffset: number): Promise<void> {
      if (alwaysFailAppend) {
        throw new Error('加载更多音色失败，请检查本地数据后重试');
      }
      if (shouldFailAppendOnce) {
        shouldFailAppendOnce = false;
        throw new Error('加载更多音色失败（模拟首次追加失败，点击重试可恢复）');
      }
    },

    getPersonalVoiceCount,

    async generateDesignTrial(input): Promise<VoiceTrialResult> {
      await delay(trialDelayMs);
      const token = `${Date.now().toString(36)}-${seq++}`;
      const remoteVoiceId = `demo-design-${token}`;
      const durationSec = Math.max(4, Math.min(14, Math.ceil([...input.previewText.trim()].length / 5)));
      const freq = resolveVoiceFrequency(input.gender, input.ageGroup, `${input.prompt}|${input.previewText}`);
      const previewAudioUrl = createLocalVoiceBlobUrl(durationSec, freq);
      return {
        remoteVoiceId,
        previewAudioUrl,
        previewDurationSec: durationSec,
        fingerprint: `${input.prompt.trim()}\u0000${input.previewText.trim()}`,
      };
    },

    ensurePlayableAudioUrl,

    async createDesignedVoice(input: CreateDesignedVoiceInput): Promise<VoiceActorOption> {
      const id = `voice-design-${Date.now()}-${seq++}`;
      const remoteVoiceId = input.remoteVoiceId || `demo-design-${Date.now().toString(36)}-${seq}`;
      const durationSec =
        input.previewDurationSec ?? Math.max(4, Math.min(14, Math.ceil([...input.previewText.trim()].length / 5)));
      const previewAudioUrl =
        input.previewAudioUrl ??
        createLocalVoiceBlobUrl(durationSec, resolveVoiceFrequency(input.gender, input.ageGroup, input.prompt));

      const created: VoiceActorOption = {
        id,
        label: input.label.trim(),
        provider: TTS_PROVIDER,
        gender: input.gender,
        ageGroup: input.ageGroup,
        style: input.prompt.trim().slice(0, 48),
        source: 'design',
        language: 'zh',
        designMeta: {
          remoteVoiceId,
          prompt: input.prompt.trim(),
          previewText: input.previewText.trim(),
          previewDurationSec: durationSec,
          previewAudioUrl,
          linkedNovelId: input.linkedNovelId,
          linkedNovelTitle: input.linkedNovelTitle,
          linkedCharacterId: input.linkedCharacterId,
          linkedCharacterName: input.linkedCharacterName,
          updatedAt: '刚刚',
        },
      };

      catalog.unshift(created);
      if (input.linkedNovelId && input.linkedCharacterId && input.linkedCharacterName) {
        bindingsMap[created.id] = [
          {
            dramaId: input.linkedNovelId,
            dramaTitle: input.linkedNovelTitle || '未命名作品',
            characterId: input.linkedCharacterId,
            characterName: input.linkedCharacterName,
          },
        ];
      }
      return cloneVoiceActor(created);
    },

    async createClonedVoice(input: CreateClonedVoiceInput): Promise<VoiceActorOption> {
      const id = `voice-clone-${Date.now()}-${seq++}`;
      const ext = getAudioExtension(input.sourceAudioName) || 'wav';
      const previewAudioUrl =
        input.previewAudioUrl ??
        createLocalVoiceBlobUrl(
          input.previewDurationSec,
          resolveVoiceFrequency(input.gender, input.ageGroup, input.label)
        );

      const created: VoiceActorOption = {
        id,
        label: input.label.trim(),
        provider: TTS_PROVIDER,
        gender: input.gender,
        ageGroup: input.ageGroup,
        style: input.style.trim() || input.sourceAudioName,
        source: 'clone',
        language: 'zh',
        cloneMeta: {
          remoteVoiceId: input.remoteVoiceId,
          sourceAudioName: input.sourceAudioName,
          sourceAudioPath: `${DEFAULT_WORKSPACE_ROOT}\\voices\\${input.remoteVoiceId}\\source.${ext}`,
          sourceDurationSec: input.sourceDurationSec,
          sourceSizeBytes: input.sourceSizeBytes,
          previewText: input.previewText.trim(),
          previewDurationSec: input.previewDurationSec,
          previewAudioUrl,
          needVolumeNormalization: input.needVolumeNormalization,
          updatedAt: '刚刚',
        },
      };

      catalog.unshift(created);
      return cloneVoiceActor(created);
    },

    async updateVoiceProfile(id: string, patch: UpdateVoiceProfileInput): Promise<VoiceActorOption | undefined> {
      const target = catalog.find((item) => item.id === id && item.source !== 'preset');
      if (!target) return undefined;

      if (patch.label !== undefined && patch.label.trim()) {
        target.label = patch.label.trim();
      }
      if (patch.gender !== undefined) {
        target.gender = patch.gender;
      }
      if (patch.ageGroup !== undefined) {
        target.ageGroup = patch.ageGroup;
      }
      if (patch.style !== undefined) {
        target.style = patch.style.trim();
      }
      if ('coverUrl' in patch) {
        const meta = target.designMeta ?? target.cloneMeta;
        if (meta) {
          meta.coverUrl = patch.coverUrl;
          meta.updatedAt = '刚刚';
        }
      }
      return cloneVoiceActor(target);
    },

    async deletePersonalVoices(ids: readonly string[]): Promise<{
      deletedIds: string[];
      detachedBindingCount: number;
    }> {
      const requested = new Set(ids);
      const deletedIds: string[] = [];
      let detachedBindingCount = 0;

      catalog = catalog.filter((item) => {
        if (!requested.has(item.id) || item.source === 'preset') return true;
        deletedIds.push(item.id);
        const bound = bindingsMap[item.id];
        if (bound) {
          detachedBindingCount += bound.length;
          delete bindingsMap[item.id];
        }
        const cached = generatedAudioUrls.get(item.id);
        if (cached?.startsWith('blob:')) {
          URL.revokeObjectURL(cached);
        }
        generatedAudioUrls.delete(item.id);
        return false;
      });

      return { deletedIds, detachedBindingCount };
    },
  };
};

let activeVoiceLibraryService: VoiceLibraryService = createDemoVoiceLibraryService();

/**
 * 读取当前音色库数据服务适配器
 */
export const getVoiceLibraryService = (): VoiceLibraryService => activeVoiceLibraryService;

/**
 * 替换音色库数据服务适配器（供主进程服务接入、单元测试或开发场景切换使用）
 */
export const setVoiceLibraryService = (service: VoiceLibraryService): void => {
  activeVoiceLibraryService = service;
};

/**
 * 恢复默认本地演示音色服务适配器
 */
export const resetVoiceLibraryService = (): void => {
  activeVoiceLibraryService = createDemoVoiceLibraryService();
};
