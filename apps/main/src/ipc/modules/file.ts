import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { dialog, shell } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';
import type {
  FileDialogFilter,
  FilePickDirectoryResult,
  FilePickOpenOptions,
  FilePickOpenResult,
  FilePickSaveResult,
} from '@foleystage/shared';

import { handleRendererRequest } from '../renderer';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');

/**
 * 扩展名不接受路径、点号和通配表达式，仅单独的星号代表所有文件。
 */
const parseFilter = (value: unknown): FileDialogFilter => {
  if (!isRecord(value) || !isText(value.name) || !Array.isArray(value.extensions) || !value.extensions.length) {
    throw new Error('文件过滤器需要名称和扩展名列表。');
  }
  const extensions = Array.from(value.extensions, (extension: unknown) => {
    if (!isText(extension) || (extension !== '*' && !/^[\p{L}\p{N}_+-]+$/u.test(extension))) {
      throw new Error('文件扩展名格式无效。');
    }
    return extension;
  });
  return { name: value.name, extensions };
};

/**
 * 仅提取当前对话框允许的字段，原生窗口属性始终由主进程指定。
 */
const parseOptions = (value: unknown = {}, kind: 'open' | 'directory' | 'save'): FilePickOpenOptions => {
  if (!isRecord(value)) throw new Error('文件对话框参数无效。');
  const options: FilePickOpenOptions = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue;
    if (key === 'title' && isText(field)) options.title = field;
    else if (key === 'defaultPath' && isText(field)) options.defaultPath = field;
    else if (key === 'filters' && kind !== 'directory' && Array.isArray(field)) {
      options.filters = Array.from(field, parseFilter);
    } else if (key === 'multiSelections' && kind === 'open' && typeof field === 'boolean') {
      options.multiSelections = field;
    } else {
      throw new Error('文件对话框选项无效。');
    }
  }
  return options;
};

/**
 * 所有对话框绑定受信任的主窗口。取消不视为异常，选择保存位置不会创建文件。
 */
export const registerFileHandlers = (): void => {
  handleRendererRequest(IPC_CHANNELS.FILE_PICK_OPEN, async (win, input: unknown): Promise<FilePickOpenResult> => {
    const { multiSelections, ...options } = parseOptions(input, 'open');
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      ...options,
      properties: multiSelections ? ['openFile', 'multiSelections'] : ['openFile'],
    });
    return { canceled, filePaths };
  });

  handleRendererRequest(
    IPC_CHANNELS.FILE_PICK_DIRECTORY,
    async (win, input: unknown): Promise<FilePickDirectoryResult> => {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        ...parseOptions(input, 'directory'),
        properties: ['openDirectory', 'createDirectory'],
      });
      return canceled ? { canceled } : { canceled, directoryPath: filePaths[0] };
    }
  );

  handleRendererRequest(IPC_CHANNELS.FILE_PICK_SAVE, async (win, input: unknown): Promise<FilePickSaveResult> => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, parseOptions(input, 'save'));
    return canceled ? { canceled } : { canceled, filePath };
  });

  handleRendererRequest(IPC_CHANNELS.FILE_REVEAL_IN_FOLDER, async (_win, filePath: unknown): Promise<boolean> => {
    if (!isText(filePath) || !isAbsolute(filePath)) return false;
    try {
      if (!(await stat(filePath)).isFile()) return false;
      shell.showItemInFolder(filePath);
      return true;
    } catch {
      return false;
    }
  });
};
