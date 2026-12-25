import { withTaskStatus } from '@/core/task-status';
import { nativeImage, utilityProcess } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';
import type {
  ApplyCastInput,
  BindCharacterVoiceInput,
  ConfirmBookPlanInput,
  CreateEpisodeFromPlanInput,
  CreateWorkInput,
  DeleteCharacterInput,
  ImportBookInput,
  ResearchBookInput,
  SaveCharacterInput,
  StoryAcceptInput,
  StoryDiscussInput,
  StoryStopInput,
  UpdateReadingPlanInput,
  UpdateWorkInput,
} from '@foleystage/shared';

import { getDatabase } from '@/core/database';
import { createWorksService, WorkError } from '@/core/works';
import type { WorksServiceOptions } from '@/types';
import { getAgentWorkerPath } from '@/utils';

import { handleRendererRequest } from '../renderer';

const IMAGE_MAX_BYTES = 512 * 1024;

const verifyImageBuffer = (bytes: Uint8Array | null | undefined, label: string): void => {
  if (bytes === undefined || bytes === null) return;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > IMAGE_MAX_BYTES) {
    throw new WorkError(`${label}无效或超出 512 KB 限制，请重新选择图片。`);
  }
  const buf = Buffer.from(bytes);
  const isWebp = buf.length >= 16 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  if (!isWebp && nativeImage.createFromBuffer(buf).isEmpty()) {
    throw new WorkError(`无法读取${label}，请重新选择 JPG、PNG 或 WebP 图片。`);
  }
};

/**
 * 注册作品列表、详情读取、创建空作品、编辑资料、永久删除及作品内角色与音色绑定的 IPC 通道。
 */
export const registerWorksHandlers = (options?: WorksServiceOptions): void => {
  const works = createWorksService(getDatabase(), {
    ...options,
    verifyImage: (bytes) => verifyImageBuffer(bytes, '封面图片'),
    launchWorker:
      options?.launchWorker ??
      (() =>
        utilityProcess.fork(getAgentWorkerPath(), [], {
          serviceName: 'FoleyStage AI',
          stdio: 'ignore',
        })),
  });

  const runRead = async <T>(fn: () => Promise<T>, fallback: string): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw new Error(error instanceof WorkError ? error.message : fallback, { cause: error });
    }
  };

  const runWrite = async <T>(fn: () => Promise<T>, fallback: string): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw new Error(error instanceof WorkError ? error.message : fallback, { cause: error });
    }
  };

  handleRendererRequest(IPC_CHANNELS.WORKS_LIST, () => runRead(() => works.list(), '本地有声剧列表读取失败，请重试。'));

  handleRendererRequest(IPC_CHANNELS.WORKS_GET, (_win, id: string) =>
    runRead(() => works.get(id), '作品资料读取失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_CREATE, (_win, input: CreateWorkInput) =>
    runWrite(async () => {
      verifyImageBuffer(input?.cover, '封面图片');
      return works.create(input);
    }, '创建作品失败，请检查作品信息与工作目录后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_UPDATE, (_win, input: UpdateWorkInput) =>
    runWrite(async () => {
      verifyImageBuffer(input?.cover, '封面图片');
      return works.update(input);
    }, '保存作品信息失败，请检查输入与工作目录后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_DELETE, (_win, id: string) =>
    runWrite(() => works.delete(id), '删除作品失败，原作品数据未变动，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_SAVE_CHARACTER, (_win, input: SaveCharacterInput) =>
    runWrite(async () => {
      verifyImageBuffer(input?.avatar, '角色头像');
      return works.saveCharacter(input);
    }, '保存角色失败，请检查输入与工作目录后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_BIND_CHARACTER_VOICE, (_win, input: BindCharacterVoiceInput) =>
    runWrite(() => works.bindCharacterVoice(input), '音色绑定失败，请刷新后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_DELETE_CHARACTER, (_win, input: DeleteCharacterInput) =>
    runWrite(() => works.deleteCharacter(input), '删除角色失败，原角色数据未变动，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_APPLY_CAST, (_win, input: ApplyCastInput) =>
    runWrite(() => works.applyCast(input), '保存提取角色失败，原角色数据未变动，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_IMPORT_BOOK, (_win, input: ImportBookInput) =>
    runWrite(async () => {
      verifyImageBuffer(input?.work?.cover, '封面图片');
      return works.importBook(input);
    }, '整本导入失败，请检查原稿与目录后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_GET_MANUSCRIPTS, (_win, workId: string) =>
    runRead(() => works.getManuscripts(workId), '读取整本原稿目录失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_CONFIRM_BOOK_PLAN, (_win, input: ConfirmBookPlanInput) =>
    runWrite(() => works.confirmBookPlan(input), '确认分集失败，请刷新后重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_UPDATE_READING_PLAN, (_win, input: UpdateReadingPlanInput) =>
    runWrite(() => works.updateReadingPlan(input), '保存分集切分失败，原分集目录未变动。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_CREATE_EPISODE_FROM_PLAN, (_win, input: CreateEpisodeFromPlanInput) =>
    runWrite(() => works.createEpisodeFromPlan(input), '创建或打开分集失败，请重试。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_RESEARCH_BOOK, (_win, input: ResearchBookInput) =>
    withTaskStatus(_win,input?.operationId,()=>works.researchBook(input))
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_STORY_HISTORY, (_win, workId: string) =>
    runRead(() => works.storyHistory(workId), '读取故事档案讨论记录失败。')
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_STORY_DISCUSS, (_win, input: StoryDiscussInput) =>
    withTaskStatus(_win,input?.operationId,()=>works.storyDiscuss(input))
  );

  handleRendererRequest(IPC_CHANNELS.WORKS_STORY_STOP, (_win, input: StoryStopInput) => works.storyStop(input));

  handleRendererRequest(IPC_CHANNELS.WORKS_STORY_ACCEPT, (_win, input: StoryAcceptInput) =>
    runWrite(() => works.storyAccept(input), '采纳故事档案调整失败，原档案未变动。')
  );
};
