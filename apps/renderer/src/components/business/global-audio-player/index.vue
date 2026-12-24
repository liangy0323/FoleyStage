<template>
  <teleport to="body">
    <transition name="player-slide">
      <aside
        v-if="currentTrack && !currentTrack.inline"
        class="global-audio-player"
        :class="{ 'global-audio-player--playing': isPlaying }"
        role="region"
        aria-label="全局音频试听播放器"
        @click.stop
      >
        <canvas ref="canvasRef" class="global-audio-player__visualizer" aria-hidden="true" />

        <div class="global-audio-player__content">
          <button
            type="button"
            class="audio-disc"
            :class="{ 'audio-disc--playing': isPlaying }"
            :aria-label="isPlaying ? '暂停播放' : '继续播放'"
            :title="isPlaying ? '暂停' : '播放'"
            @click="handleTogglePlay"
          >
            <img
              v-if="currentTrack.coverUrl && !hasCoverFailed"
              :src="currentTrack.coverUrl"
              alt=""
              class="audio-disc__img"
              draggable="false"
              @error="hasCoverFailed = true"
            />
            <svg v-else class="audio-disc__vinyl" viewBox="0 0 64 64" fill="none" aria-hidden="true">
              <circle cx="32" cy="32" r="31" fill="var(--bg-disc)" />
              <circle cx="32" cy="32" r="26" stroke="var(--disc-ring)" stroke-width="1" />
              <circle cx="32" cy="32" r="21" stroke="var(--disc-line)" stroke-width="1" />
              <circle cx="32" cy="32" r="16" stroke="var(--disc-groove)" stroke-width="1" />
              <path d="M12 22A22 22 0 0 1 25 11" stroke="var(--disc-shine)" stroke-width="2" stroke-linecap="round" />
              <path d="M52 42A22 22 0 0 1 39 53" stroke="var(--disc-edge)" stroke-width="2" stroke-linecap="round" />
              <circle
                cx="32"
                cy="32"
                r="10"
                fill="var(--bg-disc-center)"
                stroke="var(--border-disc-center)"
                stroke-width="1.4"
              />
              <circle cx="32" cy="32" r="3.4" fill="var(--color-primary)" />
            </svg>

            <span class="audio-disc__mask" aria-hidden="true">
              <base-icon :icon="isPlaying ? 'Pause' : 'Play'" :size="18" />
            </span>
          </button>

          <div class="audio-meta">
            <div class="audio-meta__head">
              <strong class="audio-meta__title" :title="currentTrack.title">{{ currentTrack.title }}</strong>
              <span class="audio-meta__time u-tabular">{{ formatTime(currentTime) }} / {{ formatTime(duration) }}</span>
            </div>

            <div
              ref="progressTrackRef"
              class="audio-progress"
              role="slider"
              tabindex="0"
              aria-label="播放进度"
              :aria-valuemin="0"
              :aria-valuemax="Math.round(duration)"
              :aria-valuenow="Math.round(currentTime)"
              @pointerdown="handleProgressPointerDown"
              @keydown="handleProgressKeydown"
            >
              <div class="audio-progress__rail">
                <div class="audio-progress__fill" :style="{ width: `${progressPercent}%` }" />
              </div>
              <span class="audio-progress__thumb" :style="{ left: `${progressPercent}%` }" />
            </div>

            <div v-if="currentTrack.subtitle || currentTrack.badge" class="audio-meta__sub">
              <span v-if="currentTrack.badge" class="audio-meta__badge">{{ currentTrack.badge }}</span>
              <span v-if="currentTrack.subtitle" class="audio-meta__desc" :title="currentTrack.subtitle">
                {{ currentTrack.subtitle }}
              </span>
            </div>
          </div>

          <div class="audio-actions">
            <base-button
              variant="icon"
              size="xs"
              :aria-label="isMuted ? '取消静音' : '静音'"
              :title="isMuted ? '取消静音' : '静音'"
              @click="handleToggleMute"
            >
              <base-icon :icon="isMuted ? 'VolumeX' : 'Volume2'" :size="14" aria-hidden="true" />
            </base-button>
            <base-button variant="icon" size="xs" aria-label="关闭播放器" title="关闭播放器" @click="handleClosePlayer">
              <base-icon icon="X" :size="15" aria-hidden="true" />
            </base-button>
          </div>
        </div>
      </aside>
    </transition>
  </teleport>
</template>

<script setup lang="ts">
import { useAudioPlayer } from '@/composables';
import { createSpectrumRenderer } from '@/engine/audio-spectrum';

const {
  currentTrack,
  isPlaying,
  currentTime,
  duration,
  isMuted,
  togglePlay: handleTogglePlay,
  seek,
  toggleMute: handleToggleMute,
  closePlayer: handleClosePlayer,
  readFrequencyData,
} = useAudioPlayer();

const canvasRef = useTemplateRef<HTMLCanvasElement>('canvasRef');
const progressTrackRef = useTemplateRef<HTMLDivElement>('progressTrackRef');
const hasCoverFailed = ref(false);

let isSeeking = false;

const progressPercent = computed<number>(() => {
  if (duration.value <= 0) return 0;
  return Math.min(100, Math.max(0, (currentTime.value / duration.value) * 100));
});

const formatTime = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

const seekByClientX = (clientX: number): void => {
  const track = progressTrackRef.value;
  if (!track || duration.value <= 0) return;
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  seek(ratio * duration.value);
};

const handleDocumentPointerMove = (event: PointerEvent): void => {
  if (!isSeeking) return;
  seekByClientX(event.clientX);
};

const handleDocumentPointerUp = (): void => {
  if (!isSeeking) return;
  isSeeking = false;
  window.removeEventListener('pointermove', handleDocumentPointerMove);
  window.removeEventListener('pointerup', handleDocumentPointerUp);
  window.removeEventListener('pointercancel', handleDocumentPointerUp);
};

const handleProgressPointerDown = (event: PointerEvent): void => {
  isSeeking = true;
  seekByClientX(event.clientX);
  window.addEventListener('pointermove', handleDocumentPointerMove);
  window.addEventListener('pointerup', handleDocumentPointerUp);
  window.addEventListener('pointercancel', handleDocumentPointerUp);
};

const handleProgressKeydown = (event: KeyboardEvent): void => {
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    seek(currentTime.value + 2);
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    seek(currentTime.value - 2);
  }
};

watch(
  () => currentTrack.value?.coverUrl,
  () => {
    hasCoverFailed.value = false;
  }
);

watch(
  [canvasRef, isPlaying, () => currentTrack.value?.id],
  ([canvas, playing, trackId], _, onCleanup) => {
    if (!canvas) return;
    if (!playing || !trackId) {
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const renderAt = createSpectrumRenderer(canvas, readFrequencyData);
    let frame = 0;
    const tick = (now: number): void => {
      renderAt(now / 1000);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    onCleanup(() => cancelAnimationFrame(frame));
  },
  { flush: 'post' }
);

onBeforeUnmount(() => {
  handleClosePlayer();
  handleDocumentPointerUp();
});
</script>

<style lang="scss" src="./index.scss" scoped></style>
