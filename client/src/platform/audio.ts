/**
 * 音频播放的跨端抽象。
 *
 * 为什么需要这一层：`uni.createInnerAudioContext()` 在**本项目的 H5 产物里根本不存在**
 * （build 出来的 bundle 里连这个名字都没有），调用它是运行时 TypeError。
 * 而 App / 小程序端没有 DOM，只能用它。两端能力恰好互补，所以在运行时探测：
 * 有 uni 的音频上下文就用它，否则退到 `new Audio()`。
 *
 * 不用 `#ifdef H5` 条件编译，是因为「哪端有哪个 API」这件事在编译期并不可靠 ——
 * 探测函数是否存在是同一件事的运行时版本，且单测里能直接跑。
 *
 * 统一成同一个 `AudioHandle`：store 只跟这个接口说话，不必知道底下是
 * DOM 元素还是 uni 的音频上下文。之前直接在 store 里调 uni API，
 * 结果就是「代码在、API 不在」—— 面板打开、显示播放中、时间永远 0。
 */

export type AudioEvent = 'time' | 'play' | 'pause' | 'ended' | 'error';

export interface AudioHandle {
  /** 换音源。会保留「当前是否在播」的语义由调用方决定，这里只赋值 */
  setSrc(url: string): void;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  destroy(): void;
  on(event: AudioEvent, cb: (detail?: unknown) => void): void;
  readonly time: number;
  readonly duration: number;
  readonly paused: boolean;
}

type UniAudio = {
  src: string;
  autoplay: boolean;
  currentTime: number;
  duration: number;
  paused: boolean;
  play(): void;
  pause(): void;
  stop(): void;
  seek(t: number): void;
  destroy(): void;
  onPlay(cb: () => void): void;
  onPause(cb: () => void): void;
  onStop(cb: () => void): void;
  onEnded(cb: () => void): void;
  onTimeUpdate(cb: () => void): void;
  onError(cb: (e?: unknown) => void): void;
};

function fromUni(create: () => UniAudio): AudioHandle {
  const a = create();
  return {
    setSrc: (url) => {
      a.src = url;
    },
    play: () => a.play(),
    pause: () => a.pause(),
    seek: (s) => a.seek(s),
    destroy: () => {
      try {
        a.stop();
        a.destroy();
      } catch {
        /* 已经销毁过就当成功 */
      }
    },
    on: (event, cb) => {
      if (event === 'time') a.onTimeUpdate(() => cb(a.currentTime));
      else if (event === 'play') a.onPlay(() => cb());
      else if (event === 'pause') a.onPause(() => cb());
      else if (event === 'ended') a.onEnded(() => cb());
      else a.onError((e) => cb(e));
    },
    get time() {
      return a.currentTime || 0;
    },
    get duration() {
      return a.duration || 0;
    },
    get paused() {
      return a.paused;
    },
  };
}

function fromDom(): AudioHandle | null {
  if (typeof document === 'undefined') return null;
  const el = document.createElement('audio');
  el.preload = 'metadata';
  // 标记并挂进 body：`<audio>` 没有可见盒模型，挂在哪儿都不影响布局，
  // 但**不挂上去就查不到**（`document.querySelector('audio')` 为 null），
  // 于是「到底有没有在放」在验收脚本和 DevTools 里都变成了不可观测的事。
  el.setAttribute('data-nas-player', 'audio');
  el.style.display = 'none';
  if (document.body) document.body.appendChild(el);
  const handlers = new Map<AudioEvent, Array<(d?: unknown) => void>>();
  const emit = (e: AudioEvent, d?: unknown): void => {
    for (const cb of handlers.get(e) ?? []) cb(d);
  };
  el.addEventListener('timeupdate', () => emit('time', el.currentTime));
  el.addEventListener('play', () => emit('play'));
  el.addEventListener('pause', () => emit('pause'));
  el.addEventListener('ended', () => emit('ended'));
  el.addEventListener('error', () => emit('error', el.error));
  return {
    setSrc: (url) => {
      el.src = url;
    },
    play: () => {
      // `play()` 返回 Promise；被自动播放策略拦下时 reject。
      // 不接住会变成一条未处理的 rejection，而这条拒绝正是「点了没声音」的原因，
      // 必须交给上层显示出来。
      const p = el.play() as unknown as Promise<void> | undefined;
      if (p && typeof p.catch === 'function') {
        p.catch((e: unknown) => emit('error', e));
      }
    },
    pause: () => el.pause(),
    seek: (s) => {
      el.currentTime = s;
    },
    destroy: () => {
      el.pause();
      el.removeAttribute('src');
      el.load();
      handlers.clear();
    },
    on: (event, cb) => {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
    },
    get time() {
      return el.currentTime || 0;
    },
    get duration() {
      return Number.isFinite(el.duration) ? el.duration : 0;
    },
    get paused() {
      return el.paused;
    },
  };
}

/** 可播就返回句柄，两端都没有这个能力就 null（调用方据此显示「这个设备放不了」） */
export function createAudio(): AudioHandle | null {
  const uni = (globalThis as { uni?: { createInnerAudioContext?: () => UniAudio } }).uni;
  if (uni && typeof uni.createInnerAudioContext === 'function') {
    return fromUni(() => uni.createInnerAudioContext!());
  }
  return fromDom();
}
