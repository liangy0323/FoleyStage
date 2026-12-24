import type { CoverImageController } from '@/types';

import { toast } from './use-toast';

/**
 * 校验本地图片并等待解码，只交付最近一次选择的有效 ObjectURL。
 * 成功时调用方接管临时地址，取消、失败或组件卸载时在此释放。
 */
export const useCoverImage = (): CoverImageController => {
  const isCoverLoading = ref(false);
  let pendingUrl: string | undefined;

  const cancelCover = (): void => {
    if (pendingUrl) {
      URL.revokeObjectURL(pendingUrl);
    }
    pendingUrl = undefined;
    isCoverLoading.value = false;
  };

  const loadCover = async (file: File): Promise<string | undefined> => {
    cancelCover();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('请选择 JPG、PNG 或 WebP 图片');
      return undefined;
    }
    isCoverLoading.value = true;
    let url: string | undefined;
    try {
      url = URL.createObjectURL(file);
      pendingUrl = url;
      const image = new Image();
      image.src = url;
      await image.decode();
      if (pendingUrl !== url) return undefined;
      pendingUrl = undefined;
      return url;
    } catch {
      if (pendingUrl === url) {
        cancelCover();
        toast.error('无法读取这张图片，请重新选择');
      }
      return undefined;
    } finally {
      if (!pendingUrl) {
        isCoverLoading.value = false;
      }
    }
  };

  onBeforeUnmount(cancelCover);

  return {
    isCoverLoading,
    loadCover,
    cancelCover,
  };
};
