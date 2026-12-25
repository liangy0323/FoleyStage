<template>
  <div
    :id="props.speakerMenu"
    ref="speaker"
    popover="auto"
    class="line-editor line-editor--speaker"
    role="dialog"
    aria-label="选择说话人"
    :class="{ 'line-editor--end': alignEnd }"
    @beforetoggle="resetSearch"
    @keydown.down="move($event, 1)"
    @keydown.up="move($event, -1)"
  >
    <div class="line-editor__search">
      <base-icon icon="Search" :size="15" aria-hidden="true" />
      <input
        v-model="query"
        type="text"
        autofocus
        aria-label="搜索或新建角色"
        placeholder="搜索角色，或输入新角色名"
        @keydown.enter="submitSearch"
      />
    </div>
    <div v-if="matches.length" class="line-editor__list">
      <button
        v-for="role in matches"
        :key="role.id"
        type="button"
        class="line-editor__option"
        :aria-pressed="props.selected === role.id"
        @click="assign(role.id)"
      >
        <img
          :src="props.portraits.get(role.id)"
          :class="{ 'line-editor__narrator': role.roleType === 'narrator' }"
          alt=""
        />
        <span class="line-editor__name">
          {{ role.name }}{{ role.roleType === 'narrator' && role.name !== '旁白' ? ' · 旁白' : '' }}
        </span>
        <small v-if="role.voiceName">{{ role.voiceName }}</small>
        <base-icon v-if="props.selected === role.id" icon="Check" :size="14" aria-hidden="true" />
      </button>
    </div>
    <button v-if="canAdd" type="button" class="line-editor__create" @click="add">
      <base-icon icon="UserPlus" :size="15" aria-hidden="true" />
      <span>新建「{{ query.trim() }}」并使用</span>
    </button>
  </div>

  <form
    :id="props.guideMenu"
    ref="guide"
    popover="auto"
    role="dialog"
    aria-label="补充演播指导"
    class="line-editor line-editor--guide"
    @submit.prevent="save"
    @beforetoggle="resetDirection"
  >
    <header>
      <base-icon icon="AudioLines" :size="15" aria-hidden="true" />演播指导<small>第 {{ props.index + 1 }} 句</small>
    </header>
    <textarea
      v-model="direction"
      rows="3"
      maxlength="1000"
      autofocus
      aria-label="补充演播指导"
      placeholder="说说这句的语气、重音或停顿…"
      @keydown.enter.exact="submitDirection"
    />
    <small v-if="props.hint">{{ props.hint }}</small>
    <footer>
      <base-button variant="ghost" size="xs" @click="guide?.hidePopover()">取消</base-button>
      <base-button variant="primary" type="submit" size="xs" :disabled="!direction.trim()">确认指导</base-button>
    </footer>
  </form>
</template>

<script setup lang="ts">
import type { WorkCharacterSummary } from '@foleystage/shared';

interface Props {
  speakerMenu: string;
  guideMenu: string;
  roles: WorkCharacterSummary[];
  portraits: Map<string, string>;
  selected?: string | null;
  index: number;
  delivery?: string | null;
  hint?: string;
}

const props = withDefaults(defineProps<Props>(), {
  selected: null,
  delivery: '',
  hint: undefined,
});

interface Emits {
  assign: [characterId: string];
  add: [name: string];
  delivery: [direction: string];
}

const emits = defineEmits<Emits>();

const speaker = useTemplateRef<HTMLElement>('speaker');
const guide = useTemplateRef<HTMLFormElement>('guide');
const alignEnd = ref(false);
const query = ref('');
const direction = ref('');

const matches = computed<WorkCharacterSummary[]>(() => {
  const search = query.value.trim().toLowerCase();
  if (!search) return props.roles;
  return props.roles.filter(
    (role) =>
      role.name.toLowerCase().includes(search) ||
      role.aliases.some((alias) => alias.toLowerCase().includes(search)) ||
      (role.roleType === 'narrator' && '旁白'.includes(search))
  );
});

const canAdd = computed<boolean>(() => {
  const trimmed = query.value.trim();
  if (!trimmed || trimmed === '旁白') return false;
  return !props.roles.some((role) => role.name === trimmed || role.aliases.includes(trimmed));
});

const resetSearch = (event: ToggleEvent): void => {
  if (event.newState !== 'open') return;
  query.value = '';
  const sourceEl = (event as ToggleEvent & { source?: HTMLElement | null }).source;
  alignEnd.value = sourceEl?.getAttribute('data-align') === 'end';
};

const resetDirection = (event: ToggleEvent): void => {
  if (event.newState === 'open') {
    void nextTick(() => {
      direction.value = props.delivery ?? '';
    });
  }
};

const assign = (id: string): void => {
  speaker.value?.hidePopover();
  if (props.selected !== id) emits('assign', id);
};

const add = (): void => {
  if (!canAdd.value) return;
  speaker.value?.hidePopover();
  emits('add', query.value.trim());
};

const move = (event: KeyboardEvent, step: number): void => {
  if (event.isComposing || !speaker.value) return;
  event.preventDefault();
  const items = Array.from(speaker.value.querySelectorAll<HTMLElement>('input, button'));
  const idx = items.indexOf(event.target as HTMLElement);
  items[(idx + step + items.length) % items.length]?.focus();
};

const submitSearch = (event: KeyboardEvent): void => {
  if (event.isComposing || !query.value.trim()) return;
  event.preventDefault();
  if (matches.value.length === 1) assign(matches.value[0].id);
  else if (matches.value.length === 0 && canAdd.value) add();
};

const save = (): void => {
  if (!direction.value.trim()) return;
  guide.value?.hidePopover();
  emits('delivery', direction.value.trim());
};

const submitDirection = (event: KeyboardEvent): void => {
  if (event.isComposing) return;
  event.preventDefault();
  save();
};
</script>

<style lang="scss" src="./line-editors.scss" scoped></style>
