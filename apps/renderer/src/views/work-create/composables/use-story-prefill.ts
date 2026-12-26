import type { Ref } from 'vue';
import { formatStoryProfile } from '@foleystage/shared';
import { getWorksService } from '@/services';
import { useSettingsStore } from '@/stores';
import type { StoryDraft, StoryPrefillController } from '@/types';

/** 按段累计，全部成功后再交给作者核对。 */
export const useStoryPrefill = (
  props: Readonly<{ title: string; author: string; raw: string; synopsis: string; busy: boolean }>,
  draft: Ref<StoryDraft>
): StoryPrefillController => {
  const settings = useSettingsStore();
  const model = computed(() => settings.activeModel);
  const running = ref(0);
  const stopped = ref(false);
  const error = ref('');
  const reading = ref(false);
  const locked = computed(() => !!running.value || props.busy || reading.value);
  const previous = ref<StoryDraft>();
  const content = computed(() => formatStoryProfile(draft.value.profile, draft.value.reference));
  const source = computed(() => {
    const text = props.raw.trim();
    const context = [props.synopsis.trim(), content.value].filter(Boolean).join('\n\n');
    if (text && context.length <= 36000) return { text, outline: context };
    return { text: [context, text].filter(Boolean).join('\n\n'), outline: '' };
  });
  const parts = computed(() => {
    const chunks: string[] = [];
    const { text } = source.value;
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + 30000, text.length);
      if (end < text.length) {
        const boundary = text.lastIndexOf('\n', end - 1);
        if (boundary > start + 24000) end = boundary + 1;
        else if (/^[\uDC00-\uDFFF]$/.test(text[end])) end--;
      }
      chunks.push(text.slice(start, end));
      start = end;
    }
    return chunks;
  });
  const total = computed(() => parts.value.length);
  let revision = 0;
  const invalidate = () => {
    revision++;
    if (running.value) stopped.value = true;
  };
  watch(
    [() => props.raw, () => props.title, () => props.author, () => props.synopsis],
    ([raw], [previousRaw]) => {
      invalidate();
      error.value = '';
      if (raw !== previousRaw && content.value) {
        draft.value.review = '原稿有改动。已保留现有档案，请核对是否仍然适用。';
      }
    },
    { flush: 'sync' }
  );
  watch(
    () => draft.value.reference,
    () => {
      invalidate();
      if (draft.value.reference) {
        previous.value = undefined;
        draft.value.review = '';
      }
    },
    { flush: 'sync' }
  );
  onBeforeUnmount(invalidate);

  const handleImport = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || locked.value) return;
    const version = revision;
    reading.value = true;
    error.value = '';
    try {
      if (file.size > 800000 || !/[.](txt|md|markdown)$/i.test(file.name)) throw new Error();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).trim();
      if (version !== revision) return;
      if (!text || text.includes('\0')) throw new Error();
      if (content.value.length + text.length + (content.value ? 2 : 0) > 200000) {
        error.value = '故事档案合计不能超过 20 万字。';
        return;
      }
      draft.value.reference = [draft.value.reference, text].filter(Boolean).join('\n\n');
    } catch {
      if (version === revision) error.value = '请选择非空的 TXT 或 MD 文件，使用 UTF-8 编码，最多 20 万字。';
    } finally {
      reading.value = false;
    }
  };

  const handleOrganize = async () => {
    const active = model.value;
    if (locked.value || !active?.configured || !props.title.trim() || !total.value) return;
    const version = revision;
    const chunks = parts.value;
    let outline = source.value.outline;
    stopped.value = false;
    error.value = '';
    try {
      for (const [index, text] of chunks.entries()) {
        running.value = index + 1;
        const result = await getWorksService().researchBook({
          operationId: crypto.randomUUID(),
          title: props.title.trim(),
          author: props.author.trim() || '未署名',
          providerId: active.id,
          model: active.model,
          effort: active.effort ?? null,
          manuscript: { text, outline, part: index + 1, total: chunks.length },
        });
        if (stopped.value || version !== revision) return;
        if (!result.ok || !result.profile) {
          error.value = result.ok ? '未获得完整档案，原有内容已保留。' : result.message;
          return;
        }
        outline = result.outlineMd;
        if (index + 1 === chunks.length) {
          const before = draft.value;
          draft.value = { profile: result.profile, review: result.sourceNote, reference: '' };
          previous.value = before;
        }
      }
    } catch {
      if (!stopped.value && version === revision) error.value = '填写未完成，原有资料已保留。';
    } finally {
      running.value = 0;
    }
  };

  const handleRestore = () => {
    if (!previous.value || locked.value) return;
    draft.value = previous.value;
    previous.value = undefined;
    error.value = '';
  };

  return {
    model,
    running,
    stopped,
    error,
    locked,
    previous,
    content,
    total,
    handleImport,
    handleOrganize,
    handleRestore,
  };
};
