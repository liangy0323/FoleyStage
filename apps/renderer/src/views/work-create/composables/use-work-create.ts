import { toast, useCoverImage } from '@/composables';
import { extractWorkErrorMessage, getWorksService } from '@/services';
import { useWorkbenchStore } from '@/stores';
import { formatStoryProfile } from '@foleystage/shared';
import type { BookPlanPart, DraftCastCharacter, SpeechEngine, WorkDefaultMode, WorkDetail } from '@foleystage/shared';
import type { ParsedManuscript, StoryDraft, WorkCreateController, WorkCreateEntry } from '@/types';
import {
  COVER_PRESETS,
  detectWorkDefaultMode,
  encodeSquareCoverPng,
  extractSuggestedWorkTitle,
  readManuscript,
  suggestedEpisodeTitle,
  toBookPlanParts,
} from '@/utils';

const createOperationId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
};

/**
 * 新建有声剧与作品内「新增单集」统一组合逻辑：
 * - 新建作品：支持空作品创建、联网查书采用首版档案、单集制作及整本导入（确认分集 / 暂时跳过 / 仅做首段 / 角色选声）；
 * - 新增单集（带 dramaId）：在已有作品下创建下一集，首集走可选角色与音色，续集直接沿用既有阵容。
 */
export const useWorkCreate = (): WorkCreateController => {
  const route = useRoute();
  const router = useRouter();
  const workbenchStore = useWorkbenchStore();
  const { loadCover, isCoverLoading, cancelCover } = useCoverImage();

  const existingWork = ref<WorkDetail | null>(null);
  const isLoadingWork = ref(false);
  const reviewingCast = ref(false);
  const reviewingBook = ref(false);
  const bookParts = ref<BookPlanPart[]>([]);
  const storyDraft = ref<StoryDraft>({
    profile: { summary: '', tone: '', people: [], notes: '' },
    reference: '',
    review: '',
  });
  const adoptedOutlineMd = computed(() => {
    if (existingWork.value) return '';
    return (
      formatStoryProfile(storyDraft.value.profile, storyDraft.value.reference) ||
      '故事背景与人物关系暂未设定，按当前原稿核对，不推断未知信息。'
    );
  });
  const storyConfirmed = ref(false);

  const dramaId = computed<string>(() => (typeof route.params.dramaId === 'string' ? route.params.dramaId.trim() : ''));
  const entry = computed<WorkCreateEntry>(() => {
    if (dramaId.value) return '';
    if (route.query.scope === 'book') return '整本导入';
    if (route.query.scope === 'single') return '单集制作';
    return '';
  });

  const title = ref('');
  const episodeTitle = ref('');
  const author = ref('');
  const synopsis = ref('');
  const raw = ref('');
  const fileName = ref('');
  const suggestedTitle = ref('');
  const speechEngine = ref<SpeechEngine | null>(null);
  const mode = ref<WorkDefaultMode>('adapt');
  const split = ref(false);
  const editingSplit = ref(false);
  const editingMode = ref(false);

  const cover = ref('');
  const defaultCover = COVER_PRESETS[0].src;
  const isReadingFile = ref(false);
  const isSubmitting = ref(false);
  const errorMessage = ref('');
  let pendingOperationId = '';
  let workLoadSeq = 0;

  const hasText = computed<boolean>(() => raw.value.trim().length > 0);
  const parsed = computed<ParsedManuscript>(() => readManuscript(raw.value));
  const single = computed<boolean>(() => (existingWork.value ? hasText.value : hasText.value && !split.value));

  watch(
    [raw, title, author, adoptedOutlineMd, synopsis, dramaId],
    () => {
      storyConfirmed.value = false;
    },
    { flush: 'sync' }
  );
  const canCreateEmpty = computed<boolean>(
    () =>
      !existingWork.value &&
      storyConfirmed.value &&
      !!speechEngine.value &&
      !hasText.value &&
      !isReadingFile.value &&
      !isSubmitting.value &&
      !isCoverLoading.value &&
      title.value.trim().length > 0
  );

  const canSubmitSingle = computed<boolean>(() => {
    if (isReadingFile.value || isSubmitting.value || isCoverLoading.value || isLoadingWork.value) return false;
    if (!hasText.value) return false;
    if (existingWork.value) return true;
    return storyConfirmed.value && !!speechEngine.value && single.value && title.value.trim().length > 0;
  });

  const canOpenBookReview = computed<boolean>(
    () =>
      !existingWork.value &&
      storyConfirmed.value &&
      !!speechEngine.value &&
      hasText.value &&
      split.value &&
      !isReadingFile.value &&
      !isSubmitting.value &&
      !isCoverLoading.value &&
      title.value.trim().length > 0
  );

  const revokeLocalBlob = (): void => {
    if (cover.value.startsWith('blob:')) {
      URL.revokeObjectURL(cover.value);
    }
  };

  watch(
    dramaId,
    async (id) => {
      const seq = ++workLoadSeq;
      speechEngine.value = null;
      reviewingCast.value = false;
      reviewingBook.value = false;
      bookParts.value = [];
      errorMessage.value = '';
      pendingOperationId = '';
      if (!id) {
        existingWork.value = null;
        isLoadingWork.value = false;
        return;
      }
      isLoadingWork.value = true;
      try {
        const detail = await workbenchStore.getWorkDetail(id);
        if (seq !== workLoadSeq) return;
        existingWork.value = detail;
        if (detail) {
          mode.value = detail.defaultMode;
        }
      } catch (error) {
        if (seq !== workLoadSeq) return;
        existingWork.value = null;
        errorMessage.value = extractWorkErrorMessage(error, '读取作品信息失败，请返回重试。');
      } finally {
        if (seq === workLoadSeq) isLoadingWork.value = false;
      }
    },
    { immediate: true }
  );

  watch([title, episodeTitle, author, synopsis, cover, mode, speechEngine, raw, adoptedOutlineMd], () => {
    pendingOperationId = '';
    if (errorMessage.value) errorMessage.value = '';
  });

  watch(entry, (nextEntry) => {
    if (existingWork.value || !hasText.value || editingSplit.value) return;
    split.value = nextEntry ? nextEntry === '整本导入' : parsed.value.parts.length > 1;
  });

  const handleText = (text: string, name = ''): void => {
    raw.value = text;
    bookParts.value = [];
    if (name || !text.trim()) {
      fileName.value = name;
    }
    if (!text.trim()) {
      if (!existingWork.value && title.value === suggestedTitle.value) title.value = '';
      suggestedTitle.value = '';
      editingSplit.value = false;
      split.value = false;
      editingMode.value = false;
      mode.value = existingWork.value?.defaultMode ?? 'adapt';
      return;
    }
    if (!editingMode.value) {
      mode.value = detectWorkDefaultMode(text);
    }
    if (existingWork.value) {
      if (!title.value.trim()) {
        const firstHeading = parsed.value.parts[0]?.title;
        if (firstHeading && firstHeading !== '未命名') {
          title.value = suggestedEpisodeTitle(firstHeading);
        }
      }
      return;
    }
    if (!editingSplit.value) {
      split.value = entry.value ? entry.value === '整本导入' : parsed.value.parts.length > 1;
    }
    if (!title.value.trim() || title.value === suggestedTitle.value) {
      const autoTitle = extractSuggestedWorkTitle(text, fileName.value);
      title.value = autoTitle;
      suggestedTitle.value = autoTitle;
    }
  };

  const handleScopeChange = (scope: 'single' | 'book'): void => {
    split.value = scope === 'book';
    editingSplit.value = true;
  };

  const handleModeChange = (nextMode: WorkDefaultMode): void => {
    mode.value = nextMode;
    editingMode.value = true;
  };

  const handleFile = async (picked?: File): Promise<void> => {
    if (!picked || isReadingFile.value || isSubmitting.value) return;
    if (!/\.(txt|md|markdown)$/i.test(picked.name)) {
      toast.info('请选择 TXT 或 Markdown 文件');
      return;
    }

    isReadingFile.value = true;
    const reportImport = import.meta.env.DEV ? window.electronAPI?.reportImport : undefined;
    const start = performance.now();
    let readMs = 0,
      decodeMs = 0,
      chapterCount = 0;
    let ok = false;
    try {
      // 分块异步读取，避免一次解码几十 MB 阻塞输入；跨块的 UTF-8 字符交给同一解码器。
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const chunks: string[] = [];
      const size = 2 * 1024 * 1024;
      for (let offset = 0; offset < picked.size; offset += size) {
        const readStart = performance.now();
        const bytes = await picked.slice(offset, offset + size).arrayBuffer();
        readMs += performance.now() - readStart;
        chunks.push(decoder.decode(bytes, { stream: true }));
      }
      chunks.push(decoder.decode());
      const body = chunks.join('');
      if (!body.trim()) {
        throw new Error('empty');
      }
      decodeMs = performance.now() - start - readMs;
      handleText(body, picked.name);
      if (reportImport) chapterCount = parsed.value.parts.length;
      ok = true;
    } catch {
      toast.error('没有读到正文，请使用 UTF-8 编码的 TXT 或 Markdown 文件');
    } finally {
      isReadingFile.value = false;
      if (reportImport) {
        const operationId = createOperationId();
        if (ok) {
          await nextTick();
          // 首次提交复用读入编号；编辑后依旧按原规则重新生成提交编号。
          pendingOperationId = operationId;
        }
        void reportImport({
          operationId,
          bytes: picked.size,
          mode: single.value ? 'single' : 'book',
          ok,
          readMs: Math.round(readMs),
          decodeMs: Math.round(decodeMs),
          parseMs: Math.round(performance.now() - start - readMs - decodeMs),
          chapterCount,
        }).catch(() => undefined);
      }
    }
  };

  const handleCover = (url = ''): void => {
    cancelCover();
    revokeLocalBlob();
    cover.value = url;
  };

  const handleUploadCover = async (image: File): Promise<void> => {
    const blobUrl = await loadCover(image);
    if (!blobUrl) return;
    handleCover(blobUrl);
  };

  const handleCancel = (): void => {
    if (isSubmitting.value) return;
    if (reviewingCast.value) {
      reviewingCast.value = false;
      return;
    }
    if (reviewingBook.value) {
      reviewingBook.value = false;
      return;
    }
    if (existingWork.value) {
      void router.push({ name: 'drama-detail', params: { dramaId: existingWork.value.id } });
    } else {
      void router.push({ name: 'dramas' });
    }
  };

  const handleCreateEmpty = async (): Promise<void> => {
    if (!canCreateEmpty.value || !speechEngine.value) return;
    const trimmedTitle = title.value.trim();
    if (!trimmedTitle) {
      errorMessage.value = '请填写作品名称。';
      return;
    }

    isSubmitting.value = true;
    errorMessage.value = '';
    try {
      const coverBytes = cover.value ? await encodeSquareCoverPng(cover.value) : null;
      if (!pendingOperationId) {
        pendingOperationId = createOperationId();
      }
      const created = await workbenchStore.createWork({
        operationId: pendingOperationId,
        title: trimmedTitle,
        author: author.value.trim(),
        synopsis: synopsis.value.trim(),
        speechEngine: speechEngine.value,
        defaultMode: mode.value,
        cover: coverBytes,
        ...(adoptedOutlineMd.value ? { outlineMd: adoptedOutlineMd.value } : {}),
      });
      pendingOperationId = '';
      revokeLocalBlob();
      cover.value = '';
      toast.success(`已创建《${created.title}》`);
      await router.replace({ name: 'drama-detail', params: { dramaId: created.id } });
    } catch (error) {
      errorMessage.value = extractWorkErrorMessage(error, '创建作品失败，请检查作品信息与工作目录后重试。');
    } finally {
      isSubmitting.value = false;
    }
  };

  const handleOpenCastReview = (): void => {
    if (!canSubmitSingle.value) return;
    reviewingCast.value = true;
  };

  const handleOpenBookReview = (): void => {
    if (!canOpenBookReview.value) return;
    if (bookParts.value.length === 0) {
      bookParts.value = toBookPlanParts(parsed.value);
    }
    reviewingBook.value = true;
  };

  const handleImportBook = async (
    action: 'skip' | 'first' | 'confirm',
    cast?: DraftCastCharacter[],
    opening?: string
  ): Promise<void> => {
    if (!storyConfirmed.value || isSubmitting.value || !hasText.value || !speechEngine.value) return;
    const trimmedWorkTitle = title.value.trim();
    if (!trimmedWorkTitle) {
      errorMessage.value = '请填写作品名称。';
      return;
    }

    const partsToSubmit = bookParts.value.length > 0 ? bookParts.value : toBookPlanParts(parsed.value);
    isSubmitting.value = true;
    errorMessage.value = '';
    try {
      const coverBytes = cover.value ? await encodeSquareCoverPng(cover.value) : null;
      if (!pendingOperationId) {
        pendingOperationId = createOperationId();
      }
      const res = await getWorksService().importBook({
        operationId: pendingOperationId,
        work: {
          title: trimmedWorkTitle,
          author: author.value.trim(),
          synopsis: synopsis.value.trim(),
          speechEngine: speechEngine.value,
          defaultMode: mode.value,
          cover: coverBytes,
          outlineMd: adoptedOutlineMd.value || opening || undefined,
        },
        mode: mode.value,
        manuscriptText: raw.value,
        fileName: fileName.value,
        action,
        parts: partsToSubmit.map((p) => ({
          startOffset: p.startOffset,
          endOffset: p.endOffset,
          title: p.title,
          excluded: p.excluded,
        })),
        ...(cast?.length ? { cast } : {}),
      });

      pendingOperationId = '';
      // 保持当前提交状态直到路由切换，避免已建集时又显示可编辑的创建表单。
      revokeLocalBlob();
      cover.value = '';
      await workbenchStore.syncAfterEpisodeChange(true, true);

      if (action === 'first' && res.firstEpisodeId) {
        await router.replace({
          name: 'episode',
          params: { dramaId: res.workId, episodeId: res.firstEpisodeId },
        });
        return;
      }

      toast.success(
        action === 'skip'
          ? `已保存《${trimmedWorkTitle}》完整原稿与分集草案，可随时继续确认`
          : `已创建《${trimmedWorkTitle}》并预建 ${res.createdEpisodeIds.length} 集`
      );
      await router.replace({ name: 'drama-detail', params: { dramaId: res.workId } });
    } catch (error) {
      errorMessage.value = extractWorkErrorMessage(error, '整本导入失败，请检查分集范围与磁盘权限后重试。');
      toast.error(errorMessage.value);
    } finally {
      isSubmitting.value = false;
    }
  };

  const handleCreateSingleEpisode = async (cast?: DraftCastCharacter[]): Promise<void> => {
    if (!canSubmitSingle.value) return;

    isSubmitting.value = true;
    errorMessage.value = '';
    try {
      if (!pendingOperationId) {
        pendingOperationId = createOperationId();
      }

      if (existingWork.value) {
        const created = await workbenchStore.createSingleEpisode({
          operationId: pendingOperationId,
          workId: existingWork.value.id,
          episodeTitle: title.value.trim(),
          mode: mode.value,
          manuscriptText: raw.value,
          fileName: fileName.value,
          cast: cast?.length ? cast : undefined,
        });
        pendingOperationId = '';
        reviewingCast.value = false;
        await router.replace({
          name: 'episode',
          params: { dramaId: created.workId, episodeId: created.episodeId },
        });
        return;
      }

      if (!speechEngine.value || !storyConfirmed.value) return;
      const trimmedWorkTitle = title.value.trim();
      if (!trimmedWorkTitle) {
        errorMessage.value = '请填写作品名称。';
        return;
      }
      const coverBytes = cover.value ? await encodeSquareCoverPng(cover.value) : null;
      const defaultEpTitle =
        episodeTitle.value.trim() ||
        (parsed.value.parts[0]?.title && parsed.value.parts[0].title !== '未命名'
          ? suggestedEpisodeTitle(parsed.value.parts[0].title)
          : trimmedWorkTitle);

      const created = await workbenchStore.createSingleEpisode({
        operationId: pendingOperationId,
        work: {
          title: trimmedWorkTitle,
          author: author.value.trim(),
          synopsis: synopsis.value.trim(),
          speechEngine: speechEngine.value,
          defaultMode: mode.value,
          cover: coverBytes,
          ...(adoptedOutlineMd.value ? { outlineMd: adoptedOutlineMd.value } : {}),
        },
        episodeTitle: defaultEpTitle,
        mode: mode.value,
        manuscriptText: raw.value,
        fileName: fileName.value,
        cast: cast?.length ? cast : undefined,
      });

      pendingOperationId = '';
      reviewingCast.value = false;
      revokeLocalBlob();
      cover.value = '';
      await router.replace({
        name: 'episode',
        params: { dramaId: created.workId, episodeId: created.episodeId },
      });
    } catch (error) {
      errorMessage.value = extractWorkErrorMessage(error, '保存单集原稿失败，请检查内容与工作目录后重试。');
      toast.error(errorMessage.value);
    } finally {
      isSubmitting.value = false;
    }
  };

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      cancelCover();
      revokeLocalBlob();
    });
  }

  return {
    existingWork,
    isLoadingWork,
    reviewingCast,
    reviewingBook,
    bookParts,
    adoptedOutlineMd,
    storyDraft,
    storyConfirmed,
    entry,
    title,
    episodeTitle,
    author,
    synopsis,
    raw,
    fileName,
    mode,
    speechEngine,
    split,
    parsed,
    hasText,
    single,
    cover,
    defaultCover,
    isCoverLoading,
    isReadingFile,
    isSubmitting,
    canCreateEmpty,
    canSubmitSingle,
    canOpenBookReview,
    errorMessage,
    handleText,
    handleScopeChange,
    handleModeChange,
    handleFile,
    handleCover,
    handleUploadCover,
    handleCancel,
    handleCreateEmpty,
    handleOpenCastReview,
    handleCreateSingleEpisode,
    handleOpenBookReview,
    handleImportBook,
  };
};
