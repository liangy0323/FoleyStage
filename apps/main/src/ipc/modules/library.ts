import { nativeImage } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';
import type { LibraryAPI } from '@foleystage/shared';
import { SpeechError } from '@/infrastructure/audio';
import { handleRendererRequest } from '../renderer';

export const registerLibraryHandlers = (library: LibraryAPI): void => {
  const read = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch {
      throw new Error('本地资料读取失败，请重试。');
    }
  };
  const write = async <T>(fn: () => Promise<T>, fallback: string): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw new Error(error instanceof SpeechError ? error.message : fallback, { cause: error });
    }
  };
  handleRendererRequest(IPC_CHANNELS.LIBRARY_UPDATE_VOICE, (_win, patch: Parameters<LibraryAPI['updateVoice']>[0]) =>
    write(async () => {
      if (
        patch.avatar &&
        (!(patch.avatar instanceof Uint8Array) ||
          patch.avatar.length > 256 * 1024 ||
          nativeImage.createFromBuffer(Buffer.from(patch.avatar)).isEmpty())
      )
        throw new SpeechError('无法读取头像，请重新选择图片。');
      return library.updateVoice(patch);
    }, '保存音色资料失败，请检查名称和风格后重试。')
  );
  handleRendererRequest(IPC_CHANNELS.LIBRARY_VOICES, () => read(library.voices));
  handleRendererRequest(IPC_CHANNELS.LIBRARY_DELETE_VOICES, async (_win, ids: string[]) => {
    try {
      return await library.deletePersonalVoices(ids);
    } catch {
      throw new Error('音色删除失败，请刷新音色列表后重试。');
    }
  });
  handleRendererRequest(IPC_CHANNELS.LIBRARY_STATS, () => read(library.stats));
  handleRendererRequest(IPC_CHANNELS.LIBRARY_WORKS, () => read(library.works));
  handleRendererRequest(IPC_CHANNELS.LIBRARY_ACTIVITY, () => read(library.activity));
};
