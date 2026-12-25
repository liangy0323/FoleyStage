import { z } from 'zod';

const count = z.int().nonnegative();

/**
 * 工具只能按页读取当前操作所属的作品。
 */
export const readSchema = z.strictObject({
  section: z.enum(['outline', 'cast']),
  page: count.max(255),
});
