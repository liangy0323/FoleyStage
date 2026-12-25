import { createRequire } from 'node:module';
import path from 'node:path';

// Electron 的子进程不能直接执行 asar 内的二进制。
export const ffmpegBinary = (): string => {
  const binary: string = createRequire(__filename)('@ffmpeg-installer/ffmpeg').path;
  return binary.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
};
