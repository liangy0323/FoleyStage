<template>
  <main class="listener">
    <div class="listener__wave" aria-hidden="true">
      <sidebar-flow :paused="!playing" />
    </div>
    <header class="listener__bar">
      <span>FoleyStage</span>
      <button aria-label="最小化" @click="bridge.minimize"><minus-icon :size="16" /></button>
      <button aria-label="关闭" @click="bridge.close"><close-icon :size="17" /></button>
    </header>
    <section class="listener__title">
      <img v-if="cover" :src="cover" alt="" draggable="false" />
      <div>
        <strong>{{ track?.title || '听成片' }}</strong>
        <p>{{ track?.episode || '正在打开本地母带…' }}</p>
      </div>
    </section>
    <div ref="lyrics" class="listener__lines">
      <button
        v-for="(line, i) in track?.lines"
        :key="i"
        class="listener__line"
        type="button"
        :class="{ 'is-active': index === i }"
        :aria-current="index === i ? 'true' : undefined"
        :disabled="loading || !duration"
        @click="handleSeek(line.startMs / 1000)"
      >
        {{ line.text }}
      </button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <div class="listener__progress">
      <input
        class="listener__seek"
        type="range"
        aria-label="播放进度"
        :aria-valuetext="elapsedLabel + ' / ' + durationLabel"
        min="0"
        :max="duration"
        step="0.1"
        :value="elapsed"
        :disabled="loading || !duration"
        :style="{ '--played': (duration ? (elapsed / duration) * 100 : 0) + '%' }"
        @input="handleSeek(($event.target as HTMLInputElement).valueAsNumber)"
      />
      <div class="listener__times">
        <span>{{ elapsedLabel }}</span>
        <span>{{ durationLabel }}</span>
      </div>
    </div>
    <footer class="listener__controls">
      <button aria-label="选集" aria-haspopup="dialog" :disabled="loading || !track" @click="handleOpenEpisodes">
        <list-music :size="23" />
      </button>
      <button aria-label="上一集" :disabled="loading || !previous" @click="load(previous?.index)">
        <skip-back :size="23" fill="currentColor" />
      </button>
      <button
        class="listener__toggle"
        :aria-label="playing ? '暂停' : '播放'"
        :disabled="loading || !track"
        @click="handleToggle"
      >
        <component :is="playing ? Pause : Play" :size="30" fill="currentColor" />
      </button>
      <button aria-label="下一集" :disabled="loading || !next" @click="load(next?.index)">
        <skip-forward :size="23" fill="currentColor" />
      </button>
      <span class="listener__count" v-if="track">共 {{ track.episodes.length }} 集</span>
    </footer>
    <dialog ref="queue" class="episode-sheet" aria-label="本剧集数" @click.self="queue?.close()">
      <section class="episode-sheet__panel">
        <header class="episode-sheet__bar">
          <strong tabindex="-1" autofocus>选集</strong>
          <button aria-label="关闭选集" @click="queue?.close()"><close-icon :size="18" /></button>
        </header>
        <div class="episode-sheet__list">
          <button
            v-for="item in track?.episodes"
            :key="item.index"
            class="episode-sheet__item"
            :aria-current="item.index === track?.episodeIndex ? 'true' : undefined"
            :disabled="!item.playable"
            :title="item.playable ? undefined : '尚无可播放的成片'"
            @click="handleSelectEpisode(item.index)"
          >
            第 {{ item.index }} 集
            <audio-lines v-if="item.index === track?.episodeIndex" :size="17" />
          </button>
        </div>
      </section>
    </dialog>
    <audio
      ref="audio"
      @durationchange="sync"
      @timeupdate="sync"
      @seeked="sync"
      @play="playing = true"
      @pause="playing = false"
      @ended="playing = false"
    />
  </main>
</template>

<script setup lang="ts">
import {
  Minus as MinusIcon,
  X as CloseIcon,
  AudioLines,
  ListMusic,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from '@lucide/vue';
import type { PlayerBridge, PlayerTrack } from '@foleystage/shared';
import SidebarFlow from '@/layouts/components/app-sidebar/sidebar-flow.vue';
import { projectAvatar } from '@/utils/modules/builtin-avatars';
import { formatAudioDuration } from '@/utils/modules/voice-clone';
const bridge = (window as unknown as Window & { foleyPlayer: PlayerBridge }).foleyPlayer;
const track = shallowRef<Omit<PlayerTrack, 'audio'>>();
const cover = computed(() => track.value && (track.value.cover || projectAvatar(track.value.workId)));
const queue = ref<HTMLDialogElement>();
const previous = computed(() => {
  const current = track.value;
  return current?.episodes.filter((item) => item.playable && item.index < current.episodeIndex).at(-1);
});
const next = computed(() => {
  const current = track.value;
  return current?.episodes.find((item) => item.playable && item.index > current.episodeIndex);
});
const loading = ref(false);
const error = ref('');
const playing = ref(false);
const elapsed = ref(0);
const duration = ref(0);
const elapsedLabel = computed(() => formatAudioDuration(Math.floor(elapsed.value)));
const durationLabel = computed(() => formatAudioDuration(Math.floor(duration.value)));
const index = ref(-1);
const audio = ref<HTMLAudioElement>();
const lyrics = ref<HTMLElement>();
let url = '';

function sync() {
  const player = audio.value;
  if (!player) return;
  duration.value = Number.isFinite(player.duration) ? player.duration : 0;
  elapsed.value = Math.min(player.currentTime, duration.value);
  const ms = Math.round(elapsed.value * 1000);
  let pos = (track.value?.lines.length ?? 0) - 1;
  while (pos >= 0 && track.value!.lines[pos].startMs > ms) pos--;
  if (pos === index.value) return;
  index.value = pos;
  lyrics.value?.children[pos]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function handleSeek(seconds: number) {
  if (!audio.value || loading.value || !duration.value || !Number.isFinite(seconds)) return;
  audio.value.currentTime = Math.max(0, Math.min(seconds, duration.value));
  sync();
}
async function handleToggle() {
  if (!audio.value || !track.value) return;
  error.value = '';
  if (!audio.value.paused) return audio.value.pause();
  try {
    await audio.value.play();
  } catch {
    error.value = '无法播放，请检查成片文件。';
  }
}
function handleOpenEpisodes() {
  queue.value?.showModal();
  queue.value?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'center' });
}

function handleSelectEpisode(episodeIndex: number) {
  queue.value?.close();
  if (episodeIndex !== track.value?.episodeIndex) void load(episodeIndex);
}

async function load(episodeIndex?: number) {
  if (loading.value || !audio.value) return;
  loading.value = true;
  error.value = '';
  audio.value.pause();
  try {
    const { audio: bytes, ...meta } = await bridge.load(episodeIndex);
    if (!audio.value) return;
    URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }));
    track.value = meta;
    index.value = -1;
    elapsed.value = 0;
    duration.value = 0;
    audio.value.src = url;
    await nextTick();
    if (lyrics.value) lyrics.value.scrollTop = 0;
    await handleToggle();
  } catch {
    error.value = '无法打开成片，请检查录音或重新打开播放器。';
  } finally {
    loading.value = false;
  }
}
const disconnectList = bridge.onListChanged?.((list) => {
  if (track.value) track.value = { ...track.value, ...list };
});
onMounted(() => load());
onBeforeUnmount(() => {
  disconnectList?.();
  audio.value?.pause();
  URL.revokeObjectURL(url);
});
</script>

<style lang="scss" scoped>
.listener {
  position: relative;
  isolation: isolate;
  height: 100dvh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  color: #fff;
  background:
    radial-gradient(ellipse 110% 42% at 0 0, var(--color-primary-glow), transparent 85%),
    radial-gradient(ellipse 86% 36% at 100% 14%, var(--color-primary-soft), transparent),
    radial-gradient(ellipse 95% 38% at 82% 106%, var(--color-primary-soft-hover), transparent),
    linear-gradient(155deg, #103334, #0b1d21 43%, #0b191e 65%, #103432);

  &__wave {
    position: absolute;
    display: flex;
    bottom: -54px;
    width: 100%;
    height: 224px;
    opacity: 0.6;
    pointer-events: none;
    mask-image: linear-gradient(to right, black, #0003 44%, #0003 56%, black);
    z-index: -1;
  }

  &__bar button,
  &__controls button {
    -webkit-app-region: no-drag;
    display: grid;
    place-items: center;
    background: transparent;
    color: inherit;
    border-radius: 50%;
    width: 38px;
    height: 38px;
    cursor: pointer;

    &:enabled:hover {
      background: #ffffff21;
    }

    &:disabled {
      opacity: 0.3;
      cursor: default;
    }
  }

  &__bar {
    -webkit-app-region: drag;
    display: flex;
    align-items: center;
    padding: 10px 10px 0 24px;
    font-weight: 600;
    color: #ffffffb8;

    span {
      margin-right: auto;
    }
  }

  &__title {
    -webkit-app-region: drag;
    display: flex;
    align-items: center;
    padding: 22px 26px;
    gap: 14px;

    img {
      flex: none;
      width: 56px;
      height: 56px;
      object-fit: cover;
      border-radius: 10px;
      box-shadow: 0 4px 16px #0003;
    }

    div {
      min-width: 0;
    }

    strong,
    p {
      display: block;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    strong {
      font-size: 17px;
    }

    p {
      color: #ffffffa6;
      margin-top: 5px;
    }
  }

  &__lines {
    min-height: 0;
    flex: 1;
    padding: 0 28px;
    overflow: auto;
    mask-image: linear-gradient(transparent, black 16%, black 84%, transparent);
    scrollbar-width: none;
    font-size: 18px;
    font-weight: 400;
    line-height: 1.9;
  }

  &__line {
    display: block;
    width: 100%;
    padding: 0;
    margin-bottom: 18px;
    border: 0;
    background: transparent;
    color: #ffffff75;
    font: inherit;
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
    transition: color 0.2s;

    &:first-child {
      margin-top: 28vh;
    }

    &:last-child {
      margin-bottom: 28vh;
    }

    &:enabled:hover:not(.is-active),
    &:focus-visible:not(.is-active) {
      color: #ffffffda;
    }

    &.is-active {
      color: #b4fff1;
    }
  }

  &__progress {
    padding: 10px 28px 0;
  }

  &__seek {
    -webkit-app-region: no-drag;
    display: block;
    appearance: none;
    width: 100%;
    height: 24px;
    margin: 0;
    background: transparent;
    cursor: pointer;

    &::-webkit-slider-runnable-track {
      height: 4px;
      border-radius: 4px;
      background: linear-gradient(to right, #b4fff1 var(--played), #ffffff35 var(--played));
    }

    &::-webkit-slider-thumb {
      appearance: none;
      width: 12px;
      height: 12px;
      margin-top: -4px;
      border-radius: 50%;
      background: #edfffc;
      box-shadow: 0 1px 5px #0004;
      transition: transform 0.15s;
    }

    &:enabled:hover::-webkit-slider-thumb,
    &:focus-visible::-webkit-slider-thumb {
      transform: scale(1.2);
    }

    &:disabled {
      opacity: 0.45;
      cursor: default;
    }
  }

  &__times {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: #ffffffad;
  }

  &__controls {
    display: grid;
    grid-template-columns: 1fr 1fr 80px 1fr 1fr;
    place-items: center;
    padding: 12px 14px 30px;

    .listener__toggle {
      width: 72px;
      height: 72px;
      background: #ffffff24;
      border: 1px solid #ffffff30;
      box-shadow: 0 6px 22px #00141224;

      &:enabled:hover {
        background: #ffffff36;
      }
    }
  }

  &__count {
    color: #ffffffb8;
    font-variant-numeric: tabular-nums;
    font-size: 12px;
  }
}

.episode-sheet {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  padding: 0;
  margin: 0;
  border: 0;
  color: #fff;
  background: transparent;
  -webkit-app-region: no-drag;

  &::backdrop {
    background: #030e1280;
  }

  &__panel {
    position: absolute;
    bottom: 0;
    width: 100%;
    max-height: 68dvh;
    display: flex;
    flex-direction: column;
    background: linear-gradient(160deg, #183637, #101f23 80%);
    border-radius: 20px 20px 0 0;
    border-top: 1px solid #ffffff21;
    box-shadow: 0 -8px 36px #00141544;
    padding: 10px 16px 18px;

    &::before {
      content: '';
      flex: none;
      width: 34px;
      height: 4px;
      border-radius: 2px;
      margin: 0 auto;
      background: #ffffff4a;
    }

    @media (prefers-reduced-motion: no-preference) {
      animation: sheet-in 220ms cubic-bezier(0.22, 1, 0.36, 1);
    }
  }

  &__bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 0 10px 10px;
    font-size: 16px;

    strong:focus {
      outline: none;
    }

    button {
      display: grid;
      place-items: center;
      width: 32px;
      height: 32px;
      border-radius: 50%;
      color: #ffffffb8;
      background: transparent;
      cursor: pointer;

      &:hover {
        background: #ffffff14;
      }
    }
  }

  &__list {
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
  }

  &__item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 0 12px;
    height: 46px;
    font-size: 15px;
    color: #ffffffdc;
    background: transparent;
    border-radius: 9px;
    cursor: pointer;

    &:enabled:hover:not([aria-current='true']) {
      background: #ffffff0d;
    }

    &[aria-current='true'] {
      color: var(--color-primary);
      background: var(--color-primary-soft);
    }

    &:disabled {
      opacity: 0.36;
      cursor: default;
    }
  }
}

@keyframes sheet-in {
  from {
    transform: translateY(100%);
  }
}
</style>
