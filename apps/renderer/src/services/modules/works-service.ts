import type {
  ApplyCastInput,
  BindCharacterVoiceInput,
  ConfirmBookPlanInput,
  ConfirmBookPlanResult,
  CreateEpisodeFromPlanInput,
  CreateEpisodeFromPlanResult,
  CreateWorkInput,
  DeleteCharacterInput,
  DraftCastCharacter,
  ImportBookInput,
  ImportBookResult,
  ResearchBookInput,
  ResearchBookResult,
  SaveCharacterInput,
  StoryAcceptInput,
  StoryDiscussInput,
  StoryDiscussResult,
  StoryStopInput,
  UpdateReadingPlanInput,
  UpdateWorkInput,
  WorkBookManuscript,
  WorkCharacterSummary,
  WorkDetail,
  WorksAPI,
  WorkStoryMessage,
  WorkSummary,
} from '@foleystage/shared';

import { desktopBridge } from './desktop';

/**
 * 清洗 Electron IPC 错误包装前缀，保留主进程返回的可读中文提示。
 */
export const extractWorkErrorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof Error) || !error.message.trim()) return fallback;
  const cleaned = error.message
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^(?:WorkError|SpeechError|Error):\s*/i, '')
    .trim();
  return cleaned || fallback;
};

const sanitizeCastList = (cast?: DraftCastCharacter[]): DraftCastCharacter[] | undefined => {
  if (!cast?.length) return undefined;
  return cast.map((role) => ({
    ...(role.id ? { id: String(role.id) } : {}),
    name: String(role.name),
    roleType: role.roleType,
    storyProfile: String(role.storyProfile ?? ''),
    ...(role.aliases?.length ? { aliases: Array.from(role.aliases, (item) => String(item)) } : {}),
    gender: role.gender ?? null,
    ageBand: role.ageBand ?? null,
    voiceId: role.voiceId ?? null,
    ...(role.evidence ? { evidence: String(role.evidence) } : {}),
  }));
};

const desktopWorksService: WorksAPI = {
  async list(): Promise<WorkSummary[]> {
    try {
      return await desktopBridge().works.list();
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '本地有声剧列表读取失败，请重试。'), { cause: error });
    }
  },
  async get(id: string): Promise<WorkDetail | null> {
    try {
      return await desktopBridge().works.get(id);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '作品资料读取失败，请重试。'), { cause: error });
    }
  },
  async create(input: CreateWorkInput): Promise<WorkDetail> {
    try {
      return await desktopBridge().works.create(input);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '创建作品失败，请检查信息后重试。'), { cause: error });
    }
  },
  async configureEngine(input) {
    return desktopBridge().works.configureEngine(input);
  },
  async update(input: UpdateWorkInput): Promise<WorkDetail> {
    try {
      return await desktopBridge().works.update(input);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '保存作品信息失败，请重试。'), { cause: error });
    }
  },
  async deleteEpisode(workId, episodeId) {
    await desktopBridge().works.deleteEpisode(workId, episodeId);
  },
  async delete(id: string): Promise<void> {
    try {
      await desktopBridge().works.delete(id);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '删除作品失败，原作品数据未变动，请重试。'), { cause: error });
    }
  },
  async saveCharacter(input: SaveCharacterInput): Promise<WorkDetail> {
    try {
      return await desktopBridge().works.saveCharacter(input);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '保存角色失败，请重试。'), { cause: error });
    }
  },
  async bindCharacterVoice(input: BindCharacterVoiceInput): Promise<WorkDetail> {
    try {
      return await desktopBridge().works.bindCharacterVoice(input);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '音色绑定失败，请重试。'), { cause: error });
    }
  },
  async deleteCharacter(input: DeleteCharacterInput): Promise<WorkDetail> {
    try {
      return await desktopBridge().works.deleteCharacter(input);
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '删除角色失败，原角色数据未变动，请重试。'), { cause: error });
    }
  },
  async applyCast(input: ApplyCastInput): Promise<WorkDetail> {
    try {
      return await desktopBridge().works.applyCast({
        workId: String(input.workId),
        cast: sanitizeCastList(input.cast) ?? [],
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '保存提取角色失败，原角色数据未变动，请重试。'), { cause: error });
    }
  },
  async importBook(input: ImportBookInput): Promise<ImportBookResult> {
    try {
      return await desktopBridge().works.importBook({
        ...(input.operationId ? { operationId: String(input.operationId) } : {}),
        ...(input.workId ? { workId: String(input.workId) } : {}),
        ...(input.work
          ? {
              work: {
                title: String(input.work.title),
                ...(input.work.author !== undefined ? { author: String(input.work.author) } : {}),
                ...(input.work.synopsis !== undefined ? { synopsis: String(input.work.synopsis) } : {}),
                speechEngine: input.work.speechEngine,
                ...(input.work.defaultMode ? { defaultMode: input.work.defaultMode } : {}),
                ...(input.work.cover !== undefined
                  ? { cover: input.work.cover ? new Uint8Array(input.work.cover) : null }
                  : {}),
                ...(input.work.outlineMd ? { outlineMd: String(input.work.outlineMd) } : {}),
              },
            }
          : {}),
        mode: input.mode,
        manuscriptText: String(input.manuscriptText),
        ...(input.fileName !== undefined ? { fileName: String(input.fileName) } : {}),
        action: input.action,
        parts: Array.from(input.parts, (p) => ({
          startOffset: Number(p.startOffset),
          endOffset: Number(p.endOffset),
          title: String(p.title),
          excluded: Boolean(p.excluded),
        })),
        ...(input.cast?.length ? { cast: sanitizeCastList(input.cast) } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '整本导入失败，请检查原稿与分集后重试。'), { cause: error });
    }
  },
  async getManuscripts(workId: string): Promise<WorkBookManuscript[]> {
    try {
      return await desktopBridge().works.getManuscripts(String(workId));
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '读取原稿目录失败，请重试。'), { cause: error });
    }
  },
  async confirmBookPlan(input: ConfirmBookPlanInput): Promise<ConfirmBookPlanResult> {
    try {
      return await desktopBridge().works.confirmBookPlan({
        ...(input.operationId ? { operationId: String(input.operationId) } : {}),
        workId: String(input.workId),
        manuscriptId: String(input.manuscriptId),
        parts: Array.from(input.parts, (p) => ({
          startOffset: Number(p.startOffset),
          endOffset: Number(p.endOffset),
          title: String(p.title),
          excluded: Boolean(p.excluded),
          ...(p.episodeId !== undefined ? { episodeId: p.episodeId } : {}),
        })),
        ...(input.cast?.length ? { cast: sanitizeCastList(input.cast) } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '确认分集失败，请刷新重试。'), { cause: error });
    }
  },
  async updateReadingPlan(input: UpdateReadingPlanInput): Promise<WorkBookManuscript> {
    try {
      return await desktopBridge().works.updateReadingPlan({
        workId: String(input.workId),
        manuscriptId: String(input.manuscriptId),
        parts: Array.from(input.parts, (p) => ({
          startOffset: Number(p.startOffset),
          endOffset: Number(p.endOffset),
          title: String(p.title),
          excluded: Boolean(p.excluded),
          ...(p.episodeId !== undefined ? { episodeId: p.episodeId } : {}),
        })),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '保存分集目录失败，原目录未变动。'), { cause: error });
    }
  },
  async createEpisodeFromPlan(input: CreateEpisodeFromPlanInput): Promise<CreateEpisodeFromPlanResult> {
    try {
      return await desktopBridge().works.createEpisodeFromPlan({
        ...(input.operationId ? { operationId: String(input.operationId) } : {}),
        workId: String(input.workId),
        manuscriptId: String(input.manuscriptId),
        startOffset: Number(input.startOffset),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '创建或打开分集失败，请重试。'), { cause: error });
    }
  },
  async researchBook(input: ResearchBookInput): Promise<ResearchBookResult> {
    try {
      return await desktopBridge().works.researchBook({
        ...(input.lookupOnly ? { lookupOnly: true } : {}),
        ...(input.manuscript ? { manuscript: { ...input.manuscript } } : {}),
        operationId: String(input.operationId),
        title: String(input.title),
        author: String(input.author),
        ...(input.providerId ? { providerId: String(input.providerId) } : {}),
        ...(input.model ? { model: String(input.model) } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '联网搜索作品资料失败，请重试。'), { cause: error });
    }
  },
  async storyHistory(workId: string): Promise<WorkStoryMessage[]> {
    try {
      return await desktopBridge().works.storyHistory(String(workId));
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '读取故事档案讨论记录失败。'), { cause: error });
    }
  },
  async storyDiscuss(input: StoryDiscussInput): Promise<StoryDiscussResult> {
    try {
      return await desktopBridge().works.storyDiscuss({
        operationId: String(input.operationId),
        workId: String(input.workId),
        baseBookRev: Number(input.baseBookRev),
        request: String(input.request),
        ...(input.currentDraftMd !== undefined ? { currentDraftMd: input.currentDraftMd } : {}),
        ...(input.providerId ? { providerId: String(input.providerId) } : {}),
        ...(input.model ? { model: String(input.model) } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '与 AI 编剧沟通失败，故事档案未变动。'), { cause: error });
    }
  },
  storyStop: (input: StoryStopInput) =>
    desktopBridge().works.storyStop({
      workId: String(input.workId),
      ...(input.operationId ? { operationId: String(input.operationId) } : {}),
    }),
  async storyAccept(input: StoryAcceptInput): Promise<WorkDetail> {
    try {
      return await desktopBridge().works.storyAccept({
        workId: String(input.workId),
        baseBookRev: Number(input.baseBookRev),
        outlineMd: String(input.outlineMd),
      });
    } catch (error) {
      throw new Error(extractWorkErrorMessage(error, '采纳故事档案调整失败，原档案未变动。'), { cause: error });
    }
  },
};

const cloneCharacter = (character: WorkCharacterSummary): WorkCharacterSummary => ({
  ...character,
  aliases: [...character.aliases],
});

const cloneWorkDetail = (detail: WorkDetail): WorkDetail => ({
  ...detail,
  episodes: detail.episodes.map((ep) => ({ ...ep })),
  characters: detail.characters.map(cloneCharacter),
});

const toSummary = (detail: WorkDetail): WorkSummary => ({
  id: detail.id,
  title: detail.title,
  author: detail.author,
  synopsis: detail.synopsis,
  origin: detail.origin,
  speechEngine: detail.speechEngine,
  speechEngineLocked: detail.speechEngineLocked,
  defaultMode: detail.defaultMode,
  coverUrl: detail.coverUrl,
  hasCustomCover: detail.hasCustomCover,
  createdAtMs: detail.createdAtMs,
  updatedAtMs: detail.updatedAtMs,
  bookRev: detail.bookRev,
  characterCount: detail.characters.length,
  episodeCount: detail.episodes.length,
  hasPendingManuscript: detail.hasPendingManuscript,
  lastEditedEpisodeId: detail.lastEditedEpisodeId,
  episodes: detail.episodes.map((ep) => ({ ...ep })),
});

/**
 * 仅供单元测试注入的内存作品服务，完整镜像主进程事务语义（含角色管理、旁白隔离、音色绑定与错误回滚）。
 */
export const createDemoWorksService = (options?: {
  initialWorks?: WorkDetail[];
  resolveVoice?: (voiceId: string) => { name: string; source: 'design' | 'preset' | 'clone' } | null;
  failListOnce?: boolean;
  failCreateOnce?: boolean;
  failUpdateOnce?: boolean;
  failDeleteOnce?: boolean;
}): WorksAPI => {
  const store = new Map<string, WorkDetail>();
  for (const item of options?.initialWorks ?? []) {
    store.set(item.id, cloneWorkDetail(item));
  }
  const operationIds = new Map<string, string>();

  let failListOnce = options?.failListOnce ?? false;
  let failCreateOnce = options?.failCreateOnce ?? false;
  let failUpdateOnce = options?.failUpdateOnce ?? false;
  let failDeleteOnce = options?.failDeleteOnce ?? false;
  let seq = 1;

  const sortedList = (): WorkSummary[] =>
    Array.from(store.values())
      .map(toSummary)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return {
    async list(): Promise<WorkSummary[]> {
      if (failListOnce) {
        failListOnce = false;
        throw new Error('模拟读取有声剧列表失败，请点击重试。');
      }
      return sortedList();
    },

    async get(id: string): Promise<WorkDetail | null> {
      const found = store.get(id);
      return found ? cloneWorkDetail(found) : null;
    },

    async create(input: CreateWorkInput): Promise<WorkDetail> {
      if (failCreateOnce) {
        failCreateOnce = false;
        throw new Error('模拟数据库写入失败，本次创建已回滚。');
      }
      const title = input.title.trim();
      if (!title) throw new Error('作品名称不能为空。');
      if (input.operationId && operationIds.has(input.operationId)) {
        const existingId = operationIds.get(input.operationId)!;
        const existing = store.get(existingId);
        if (existing) return cloneWorkDetail(existing);
      }

      if (!input.speechEngine) throw new Error('请选择配音引擎。');
      const id = `work-test-${seq++}`;
      const now = Date.now() + seq;
      const hasCover = Boolean(input.cover && input.cover.byteLength > 0);
      const detail: WorkDetail = {
        id,
        title,
        author: input.author?.trim() ?? '',
        synopsis: input.synopsis?.trim() ?? '',
        origin: 'imported',
        speechEngine: input.speechEngine,
        speechEngineLocked: false,
        defaultMode: input.defaultMode ?? 'adapt',
        coverUrl: hasCover ? `data:image/png;base64,demo-cover-${id}` : undefined,
        hasCustomCover: hasCover,
        createdAtMs: now,
        updatedAtMs: now,
        bookRev: 0,
        outlineMd: null,
        characterCount: 1,
        episodeCount: 0,
        hasPendingManuscript: false,
        episodes: [],
        characters: [
          {
            id: 'narrator',
            name: '旁白',
            roleType: 'narrator',
            storyProfile: '',
            aliases: [],
            gender: null,
            ageBand: null,
            hasCustomAvatar: false,
            voiceId: null,
            voiceName: null,
            voiceSource: null,
          },
        ],
        totalDurationSec: 0,
        manuscriptCount: 0,
      };
      store.set(id, detail);
      if (input.operationId) operationIds.set(input.operationId, id);
      return cloneWorkDetail(detail);
    },

    async configureEngine(input) {
      const work = store.get(input.workId);
      if (!work) throw new Error('作品已不存在。');
      if (input.action === 'change' && (work.speechEngineLocked || work.speechEngine !== input.from))
        throw new Error('作品已锁定或变更。');
      const updated: WorkDetail = {
        ...cloneWorkDetail(work),
        ...(input.action === 'copy' ? { id: 'work-test-' + seq++, title: work.title + ' · 副本' } : {}),
        speechEngine: input.engine,
        speechEngineLocked: false,
        characters: work.characters.map((role) => ({ ...role, voiceId: null, voiceName: null, voiceSource: null })),
        updatedAtMs: Date.now(),
      };
      store.set(updated.id, updated);
      return cloneWorkDetail(updated);
    },

    async update(input: UpdateWorkInput): Promise<WorkDetail> {
      if (failUpdateOnce) {
        failUpdateOnce = false;
        throw new Error('模拟保存失败，原作品数据未变动。');
      }
      const existing = store.get(input.id);
      if (!existing) throw new Error('未找到该作品，可能已被删除。');
      const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
      if (!nextTitle) throw new Error('作品名称不能为空。');
      const nextAuthor = input.author !== undefined ? input.author.trim() : existing.author;
      const nextSynopsis = input.synopsis !== undefined ? input.synopsis.trim() : existing.synopsis;
      let nextCoverUrl = existing.coverUrl;
      let nextHasCustomCover = existing.hasCustomCover;
      if (input.cover === null) {
        nextCoverUrl = undefined;
        nextHasCustomCover = false;
      } else if (input.cover && input.cover.byteLength > 0) {
        nextCoverUrl = `data:image/png;base64,demo-cover-updated-${seq++}`;
        nextHasCustomCover = true;
      }

      const changed =
        nextTitle !== existing.title ||
        nextAuthor !== existing.author ||
        nextSynopsis !== existing.synopsis ||
        nextCoverUrl !== existing.coverUrl ||
        nextHasCustomCover !== existing.hasCustomCover;

      const updated: WorkDetail = {
        ...existing,
        title: nextTitle,
        author: nextAuthor,
        synopsis: nextSynopsis,
        coverUrl: nextCoverUrl,
        hasCustomCover: nextHasCustomCover,
        updatedAtMs: changed ? Math.max(Date.now(), existing.updatedAtMs + 1) : existing.updatedAtMs,
      };
      store.set(input.id, updated);
      return cloneWorkDetail(updated);
    },

    async deleteEpisode(workId, episodeId) {
      const work = store.get(workId);
      const target = work?.episodes.find((ep) => ep.id === episodeId);
      if (!work || !target || target.pendingReceipt) throw new Error('当前剧集不可删除。');
      const episodes = work.episodes
        .filter((ep) => ep.id !== episodeId)
        .map((ep) => (ep.index > target.index ? { ...ep, index: ep.index - 1 } : ep));
      store.set(workId, {
        ...work,
        episodes,
        episodeCount: episodes.length,
        totalDurationSec: episodes.reduce((n, ep) => n + ep.durationMs, 0) / 1000,
      });
    },

    async delete(id: string): Promise<void> {
      if (failDeleteOnce) {
        failDeleteOnce = false;
        throw new Error('模拟删除失败，原作品与关联数据已保留。');
      }
      if (!store.delete(id)) {
        throw new Error('未找到要删除的作品，可能已被移除。');
      }
    },

    async saveCharacter(input: SaveCharacterInput): Promise<WorkDetail> {
      const work = store.get(input.workId);
      if (!work) throw new Error('未找到所属作品，可能已被删除。');
      const name = input.name.trim();
      if (!name) throw new Error('角色姓名不能为空。');
      const aliases = [...new Set((input.aliases ?? []).map((item) => item.trim()).filter(Boolean))];
      const isNarrator = input.id === 'narrator';
      if (!isNarrator && (name === '旁白' || aliases.includes('旁白'))) {
        throw new Error('「旁白」是全剧自带的角色，请换一个姓名或别称。');
      }

      const nextCharacters = work.characters.map(cloneCharacter);
      if (input.id) {
        const idx = nextCharacters.findIndex((item) => item.id === input.id);
        if (idx < 0) throw new Error('未找到该角色，可能已被删除。');
        const current = nextCharacters[idx];
        const nextAvatarUrl = isNarrator
          ? undefined
          : input.avatar === null
            ? undefined
            : input.avatar
              ? `data:image/png;base64,demo-avatar-${seq++}`
              : current.avatarUrl;
        nextCharacters[idx] = {
          ...current,
          name,
          roleType: current.roleType === 'narrator' ? 'narrator' : (input.roleType ?? current.roleType),
          storyProfile: input.storyProfile !== undefined ? input.storyProfile.trim() : current.storyProfile,
          aliases: input.aliases !== undefined ? aliases : current.aliases,
          gender: input.gender !== undefined ? input.gender : current.gender,
          ageBand: input.ageBand !== undefined ? input.ageBand : current.ageBand,
          avatarUrl: nextAvatarUrl,
          hasCustomAvatar: Boolean(nextAvatarUrl),
        };
      } else {
        const avatarUrl = input.avatar ? `data:image/png;base64,demo-avatar-${seq++}` : undefined;
        nextCharacters.push({
          id: `char-test-${seq++}`,
          name,
          roleType: input.roleType ?? 'unspecified',
          storyProfile: input.storyProfile?.trim() ?? '',
          aliases,
          gender: input.gender ?? null,
          ageBand: input.ageBand ?? null,
          avatarUrl,
          hasCustomAvatar: Boolean(avatarUrl),
          voiceId: null,
          voiceName: null,
          voiceSource: null,
        });
      }

      const updated: WorkDetail = {
        ...work,
        characters: nextCharacters,
        characterCount: nextCharacters.length,
        updatedAtMs: Math.max(Date.now(), work.updatedAtMs + 1),
      };
      store.set(work.id, updated);
      return cloneWorkDetail(updated);
    },

    async bindCharacterVoice(input: BindCharacterVoiceInput): Promise<WorkDetail> {
      const work = store.get(input.workId);
      if (!work) throw new Error('未找到所属作品，可能已被删除。');
      const nextCharacters = work.characters.map(cloneCharacter);
      const target = nextCharacters.find((item) => item.id === input.characterId);
      if (!target) throw new Error('未找到目标角色，请刷新后重试。');

      if (input.voiceId === null) {
        target.voiceId = null;
        target.voiceName = null;
        target.voiceSource = null;
      } else {
        const resolved = options?.resolveVoice?.(input.voiceId) ?? { name: input.voiceId, source: 'design' as const };
        if (!resolved) throw new Error('所选音色不存在或已移除，请重新选择。');
        target.voiceId = input.voiceId;
        target.voiceName = resolved.name;
        target.voiceSource = resolved.source;
      }

      const updated: WorkDetail = {
        ...work,
        characters: nextCharacters,
        updatedAtMs: Math.max(Date.now(), work.updatedAtMs + 1),
      };
      store.set(work.id, updated);
      return cloneWorkDetail(updated);
    },

    async deleteCharacter(input: DeleteCharacterInput): Promise<WorkDetail> {
      if (input.characterId === 'narrator') {
        throw new Error('请保留作品旁白，旁白不可删除。');
      }
      const work = store.get(input.workId);
      if (!work) throw new Error('未找到所属作品，可能已被删除。');
      const nextCharacters = work.characters.filter((item) => item.id !== input.characterId);
      if (nextCharacters.length === work.characters.length) {
        throw new Error('未找到要删除的角色，可能已被移除。');
      }
      const updated: WorkDetail = {
        ...work,
        characters: nextCharacters,
        characterCount: nextCharacters.length,
        updatedAtMs: Math.max(Date.now(), work.updatedAtMs + 1),
      };
      store.set(work.id, updated);
      return cloneWorkDetail(updated);
    },

    async applyCast(input: ApplyCastInput): Promise<WorkDetail> {
      const work = store.get(input.workId);
      if (!work) throw new Error('未找到所属作品。');
      return cloneWorkDetail(work);
    },

    async importBook(): Promise<ImportBookResult> {
      throw new Error('demo service does not implement importBook');
    },

    async getManuscripts(): Promise<WorkBookManuscript[]> {
      return [];
    },

    async confirmBookPlan(): Promise<ConfirmBookPlanResult> {
      throw new Error('demo service does not implement confirmBookPlan');
    },

    async updateReadingPlan(): Promise<WorkBookManuscript> {
      throw new Error('demo service does not implement updateReadingPlan');
    },

    async createEpisodeFromPlan(): Promise<CreateEpisodeFromPlanResult> {
      throw new Error('demo service does not implement createEpisodeFromPlan');
    },

    async researchBook(): Promise<ResearchBookResult> {
      return { ok: false, code: 'CONFIG', message: '测试服务未配置模型' };
    },

    async storyHistory(): Promise<WorkStoryMessage[]> {
      return [];
    },

    async storyDiscuss(): Promise<StoryDiscussResult> {
      return {
        state: 'failed',
        code: 'CONFIG',
        message: '测试服务未配置模型',
        usage: { knownTokens: 0, missing: 0, calls: 0, tools: 0 },
      };
    },

    async storyStop(): Promise<boolean> {
      return false;
    },

    async storyAccept(input: StoryAcceptInput): Promise<WorkDetail> {
      const work = store.get(input.workId);
      if (!work) throw new Error('未找到所属作品。');
      const updated: WorkDetail = {
        ...work,
        outlineMd: input.outlineMd,
        bookRev: work.bookRev + 1,
        updatedAtMs: Math.max(Date.now(), work.updatedAtMs + 1),
      };
      store.set(work.id, updated);
      return cloneWorkDetail(updated);
    },
  };
};

let activeWorksService: WorksAPI = desktopWorksService;

/**
 * 读取当前作品服务适配器（桌面端默认直连正式主进程 IPC）
 */
export const getWorksService = (): WorksAPI => activeWorksService;

/**
 * 替换作品服务适配器（仅用于单元测试）
 */
export const setWorksService = (service: WorksAPI): void => {
  activeWorksService = service;
};

/**
 * 恢复默认正式桌面端作品服务适配器
 */
export const resetWorksService = (): void => {
  activeWorksService = desktopWorksService;
};
