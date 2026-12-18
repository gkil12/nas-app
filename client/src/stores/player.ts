import { defineStore } from 'pinia';
import { ref } from 'vue';
import { useSessionStore } from './session';
import type { MediaTicket } from '../api/types';
import { createAudio, type AudioHandle } from '../platform/audio';
import { clearResume, loadResume, saveResume } from '../platform/storage';
import { canResume, makeResume } from '../shared/resume';

/**
 * 播放器状态（全局单例）。
 *
 * 为什么必须放在 store 而不是页内 ref：音频播放时用户随时会切标签页，
 * 而标签页是 `reLaunch` 切的 —— 页面组件会被销毁，页内状态连同播放器
 * 一起消失，就成了「后台有声音、界面上找不到任何控制」的鬼状态。
 * 播放器活在 store 里，页面只负责呈现。
 *
 * 分工（这条边界不清就会写出两套互相打架的播放状态）：
 *   - **音频**用 `uni.createInnerAudioContext()`，播放/进度全由这里驱动；
 *   - **视频**必须由 `<video>` 组件驱动（小程序/App 里没有别的办法），
 *     所以组件通过 `registerVideo()` 把 `play/pause/seek` 交进来，
 *     再把自己的时间进度 `reportTime()` 回来 —— 迷你条读到的仍是同一份真相。
 */

export type PlayKind = 'video' | 'audio';

export interface Playable {
  path: string;
  name: string;
  kind: PlayKind;
}

interface VideoCtl {
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
}

export const usePlayerStore = defineStore('player', () => {
  const session = useSessionStore();

  const current = ref<Playable | null>(null);
  const src = ref('');
  const expanded = ref(false);
  const loading = ref(false);
  const error = ref('');
  const playing = ref(false);
  const position = ref(0);
  const duration = ref(0);
  const expiresAt = ref(0);

  let audio: AudioHandle | null = null;
  let video: VideoCtl | null = null;
  /** 重签次数。只在「链接过期」时用，且一场播放最多两次 —— 否则会变成死循环重试 */
  let resigns = 0;

  /**
   * 续听点的落盘节流。
   *
   * 音频的 `time` 事件一秒好几次，每次都写 localStorage 会让主线程掉帧；
   * 但只靠「暂停时写」又会丢掉「听到一半直接杀进程」这种最常见的退出方式
   * （手机上用户就是直接划掉 App）。5 秒一次 + 关键节点强制写，两头都顾上。
   */
  const RESUME_INTERVAL_MS = 5000;
  let resumeSavedAt = 0;

  function persistResume(force = false): void {
    if (!current.value) return;
    const now = Date.now();
    if (!force && now - resumeSavedAt < RESUME_INTERVAL_MS) return;
    resumeSavedAt = now;
    // 值得续就写，不值得（太短、到结尾、时长未知）就清 ——
    // 留着旧记录会把用户拽回上一次的位置，比没有更糟
    const point = makeResume(current.value, position.value, duration.value, now);
    if (point) saveResume(point);
    else clearResume();
  }

  /**
   * 音频句柄。**只在真正要放的时候建**，且由 platform 决定用哪个底层实现
   * （H5 的 uni 产物里没有 `createInnerAudioContext`，App 没有 DOM）。
   */
  function ensureAudio(): AudioHandle | null {
    if (audio) return audio;
    audio = createAudio();
    if (!audio) {
      error.value = '这台设备没有音频播放能力';
      return null;
    }
    // 句柄可能晚于音源创建（冷启动续听就是这个顺序：先有 src 与位置，
    // 用户按播放才建上下文）。赋值只写在 sign() 里的话，这里会拿到一个
    // 没有音源的播放器 —— `play()` 静默无效，界面显示播放中而时间不动。
    if (src.value) audio.setSrc(src.value);
    if (position.value > 0) audio.seek(position.value);
    audio.on('play', () => {
      playing.value = true;
    });
    audio.on('pause', () => {
      playing.value = false;
      persistResume(true);
    });
    audio.on('ended', () => {
      playing.value = false;
      // 不清零：播完时进度条应当停在末端（那是「听完了」的唯一可视证据）。
      // 归零会让「刚播完」和「还没开始」在界面上长得一模一样。
      if (audio?.duration) position.value = audio.duration;
      // 听到结尾 = 这一集结束了，续听点应当消失（makeResume 会返回 null）
      persistResume(true);
    });
    audio.on('time', () => {
      if (!audio) return;
      position.value = audio.time;
      if (audio.duration) duration.value = audio.duration;
      persistResume();
    });
    // 音频的错误拿不到状态码，只能按「大概率是直链过期」处理：
    // 重签一次；第二次还错就把原因摊到界面上，不要装作在缓冲。
    audio.on('error', () => {
      void refresh('播放中断');
    });
    return audio;
  }

  function registerVideo(ctl: VideoCtl | null): void {
    video = ctl;
  }

  /** 视频组件把真实进度报回来 —— 迷你条与全屏面板读同一份 */
  function reportTime(pos: number, dur: number): void {
    position.value = pos;
    if (dur > 0) duration.value = dur;
    persistResume();
  }

  function reportPlaying(on: boolean): void {
    playing.value = on;
    if (!on) persistResume(true);
  }

  async function sign(): Promise<MediaTicket | null> {
    const client = session.authClient;
    if (!client) {
      error.value = '还没有连上 NAS';
      return null;
    }
    const t = await client.mediaTicket(current.value!.path);
    src.value = t.url;
    expiresAt.value = t.expiresAt;
    // 音频的音源挂在这里、而不是各个调用点：`<audio>` 没被赋 src 时
    // `play()` 是**静默无效**的 —— 不报错、不触发任何事件，界面上表现为
    // 「面板打开了、显示播放中、时间不动」。这类「写了没生效」只能在
    // 一处赋值才能避免重复犯。
    if (current.value!.kind === 'audio') ensureAudio()?.setSrc(t.url);
    return t;
  }

  /**
   * 重签并接着播。
   * `why` 只用于失败时的说明文案 —— 「链接过期」和「网络断了」对用户是不同的
   * 处置（前者自动恢复，后者要查网络），不能都写成「播放失败」。
   */
  async function refresh(why = '链接已过期'): Promise<void> {
    if (!current.value) return;
    if (resigns >= 2) {
      error.value = `${why}。已重试两次，请返回后重新点开。`;
      return;
    }
    resigns += 1;
    const keepAt = position.value;
    const wasPlaying = playing.value;
    try {
      loading.value = true;
      const t = await sign();
      if (!t) return;
      error.value = '';
      // 视频的 src 由模板绑定，换 URL 后组件会重新触发 loadedmetadata；
      // 音频要自己把位置接回去，否则会从 0 重新开始 —— 听播客时这是灾难。
      if (current.value.kind === 'audio') {
        const a = ensureAudio();
        if (a) {
          a.setSrc(src.value);
          if (keepAt > 0) a.seek(keepAt);
          if (wasPlaying) a.play();
        }
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
    } finally {
      loading.value = false;
    }
  }

  let restoreTried = false;

  /**
   * 冷启动续听。
   *
   * 只恢复成一条**暂停**的迷你条，绝不自动播：用户可能是在会议室里打开 App，
   * 冷启动突然放声音是这个产品最不能被原谅的失败方式。
   *
   * 恢复前先探一次「文件还在不在」—— ticket 端点本身会 stat，404 就是删了。
   * 删了就悄悄丢掉续听点：留一条点播放没反应的迷你条，用户只会以为播放器坏了。
   */
  async function restore(): Promise<boolean> {
    if (restoreTried) return false;
    restoreTried = true;
    if (current.value) return false;
    const saved = loadResume();
    if (!saved) return false;
    if (!canResume(saved, Date.now())) {
      clearResume();
      return false;
    }
    current.value = { path: saved.path, name: saved.name, kind: saved.kind };
    position.value = saved.position;
    duration.value = saved.duration;
    expanded.value = false;
    playing.value = false;
    resumeSavedAt = Date.now();

    // 冷启动时连接可能还没就绪。最多等 6 秒：等不到就先留着（离线不代表文件没了），
    // 用户按播放时会走正常重签。
    for (let i = 0; i < 24 && !session.authClient; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (current.value?.path !== saved.path) return false; // 期间用户自己换了内容
    }
    const client = session.authClient;
    if (!client) return true;
    try {
      const t = await client.mediaTicket(saved.path);
      if (current.value?.path !== saved.path) return false;
      src.value = t.url;
      expiresAt.value = t.expiresAt;
      return true;
    } catch (e) {
      const err = e as { status?: number; code?: string };
      if (err?.status === 404 || err?.code === 'NOT_FOUND') {
        if (current.value?.path === saved.path) {
          current.value = null;
          position.value = 0;
          duration.value = 0;
          src.value = '';
          expiresAt.value = 0;
        }
        clearResume();
        return false;
      }
      // 网络问题（离线、超时）：位置本身还有效，迷你条留着
      return true;
    }
  }

  async function open(item: Playable, autoplay = true): Promise<void> {
    if (current.value?.path === item.path && src.value) {
      expanded.value = true;
      if (autoplay && !playing.value) toggle();
      return;
    }
    stop();
    current.value = item;
    expanded.value = true;
    position.value = 0;
    duration.value = 0;
    resigns = 0;
    try {
      loading.value = true;
      const t = await sign();
      if (t && autoplay) {
        if (item.kind === 'audio') ensureAudio()?.play();
        else video?.play();
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
    } finally {
      loading.value = false;
    }
  }

  function toggle(): void {
    if (!current.value) return;
    if (current.value.kind === 'audio') {
      const a = ensureAudio();
      if (!a) return;
      if (a.paused) a.play();
      else a.pause();
      return;
    }
    if (playing.value) video?.pause();
    else video?.play();
  }

  function seek(seconds: number): void {
    if (!current.value) return;
    const at = Math.max(0, Math.min(seconds, duration.value || seconds));
    position.value = at;
    if (current.value.kind === 'audio') ensureAudio()?.seek(at);
    else video?.seek(at);
    // 拖动是用户明确的意图，立刻落盘：拖完马上切走 App 也不该忘
    persistResume(true);
  }

  /**
   * 认输：把原因说清楚，并停掉自动重试。
   *
   * 与 `refresh()` 的分工是这次踩出来的：`<video>` 的 error 事件不带状态码，
   * 以前一律当成「直链过期」去重签 —— 于是一个**编码不支持**的文件会
   * 连签三次、界面还写着「播放中断」。「重试能解决」和「这个文件放不了」
   * 是两件完全不同的事，必须分开说。
   */
  function fail(message: string): void {
    error.value = message;
    resigns = 2;
  }

  /** 收起播放器，但不停播 —— 收成迷你条继续放 */
  function collapse(): void {
    expanded.value = false;
  }

  function expand(): void {
    if (current.value) expanded.value = true;
  }

  /** 真正停止：清掉音源并销毁上下文，别留在后台悄悄响亮 */
  function stop(): void {
    if (audio) {
      audio.destroy();
      audio = null;
    }
    playing.value = false;
    position.value = 0;
    duration.value = 0;
    src.value = '';
    error.value = '';
    resigns = 0;
  }

  function close(): void {
    stop();
    current.value = null;
    expanded.value = false;
    // 用户明确关掉播放器 = 不再续听。不在这里清的话，下次冷启动会冒出一条
    // 用户已经「关掉」的迷你条 —— 那看起来像没关成功。
    clearResume();
    resumeSavedAt = 0;
  }

  return {
    current, src, expanded, loading, error, playing, position, duration, expiresAt,
    open, toggle, seek, refresh, fail, collapse, expand, close, stop, restore,
    registerVideo, reportTime, reportPlaying,
  };
});
