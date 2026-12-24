<template>
  <section class="cover-picker" aria-labelledby="cover-heading">
    <div class="cover-picker__head">
      <h2 id="cover-heading">剧目封面</h2>
      <input ref="fileInput" type="file" hidden accept="image/jpeg,image/png,image/webp" @change="handleFileChange" />
      <base-button
        variant="secondary"
        size="sm"
        :disabled="props.disabled"
        :loading="props.loading"
        @click="fileInput?.click()"
      >
        <base-icon v-if="!props.loading" icon="Upload" :size="14" aria-hidden="true" />
        {{ props.src.startsWith('blob:') ? '更换本地图片' : '选择本地图片' }}
      </base-button>
    </div>

    <div class="cover-picker__gallery">
      <base-poster class="cover-picker__preview" :src="props.src" alt="剧目封面预览">
        <span class="cover-picker__source">
          <base-icon icon="Headphones" :size="13" aria-hidden="true" />
          有声剧
        </span>
        <div class="cover-picker__caption" aria-hidden="true">
          <strong>{{ props.title.trim() || '未命名有声剧' }}</strong>
          <span v-if="props.author.trim()">{{ props.author.trim() }} 著</span>
        </div>
      </base-poster>

      <div class="cover-picker__presets">
        <span id="preset-label">预设套图</span>
        <div
          class="cover-picker__options"
          role="radiogroup"
          aria-labelledby="preset-label"
          @keydown="handleOptionNavigation"
        >
          <button
            v-for="(cover, index) in COVER_PRESETS"
            :key="cover.src"
            type="button"
            role="radio"
            class="cover-picker__option"
            :disabled="props.disabled"
            :title="cover.name"
            :aria-label="cover.name"
            :aria-checked="props.src === cover.src"
            :tabindex="index === focusIndex ? 0 : -1"
            @click="emits('select', cover.src)"
          >
            <img :src="cover.src" alt="" draggable="false" />
            <span v-if="props.src === cover.src" class="cover-picker__check">
              <base-icon icon="Check" :size="11" :stroke-width="3" aria-hidden="true" />
            </span>
          </button>
        </div>
      </div>
    </div>

    <div class="cover-picker__head">
      <p class="cover-picker__hint">支持 JPG、PNG、WebP，建议使用 1∶1 方图。</p>
      <base-button v-if="props.canReset" size="xs" variant="ghost" :disabled="props.disabled" @click="emits('reset')">
        <base-icon icon="RotateCcw" :size="13" aria-hidden="true" />
        恢复默认
      </base-button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { COVER_PRESETS, handleOptionNavigation } from '@/utils';

/**
 * 作品封面选择器入参（预览随表单实时变化，不提前落盘）
 */
interface Props {
  /**
   * 当前展示的封面地址（自定义封面或默认预设封面）
   */
  src: string;

  /**
   * 作品名称
   */
  title: string;

  /**
   * 原作者署名
   */
  author: string;

  /**
   * 本地图片是否正在解码校验
   */
  loading: boolean;

  /**
   * 当前封面是否可恢复为默认状态
   */
  canReset: boolean;

  /**
   * 表单提交期间禁用封面变更
   */
  disabled?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  disabled: false,
});

/**
 * 封面选择与上传事件
 */
interface Emits {
  /**
   * 选用内置水彩套图
   */
  select: [src: string];

  /**
   * 选择本地图片交给外层校验并解码
   */
  upload: [file: File];

  /**
   * 恢复默认封面
   */
  reset: [];
}

const emits = defineEmits<Emits>();

const fileInput = useTemplateRef<HTMLInputElement>('fileInput');

const focusIndex = computed<number>(() =>
  Math.max(
    0,
    COVER_PRESETS.findIndex((item) => item.src === props.src)
  )
);

const handleFileChange = (event: Event): void => {
  if (!(event.target instanceof HTMLInputElement)) return;
  const file = event.target.files?.[0];
  event.target.value = '';
  if (file) emits('upload', file);
};
</script>

<style lang="scss" src="./index.scss" scoped></style>
