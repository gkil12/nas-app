import { config } from './config.js';
import { engine } from './engine.js';
import { photosNative } from './photos-native.js';

/**
 * 照片层后端选择：**配了 ENGINE_URL 用引擎，没配就用自研层**。
 *
 * 为什么是「二选一」而不是「引擎优先、自研兜底」：
 * 用户 2026-12-09 明确不要第二个容器，所以自研层是**默认形态**；
 * 而 `ENGINE_URL` 一旦配了，说明管理员确实部署并想要 PiGallery2（它的检索、
 * 时间线、人脸那套我们没打算重写）。两条路都实现同一份路由契约
 * （`routes/photos.js`），客户端一行不用改 —— 与 `engine.js` 里的翻译层同一个理由。
 *
 * 选在这里而不是在路由里 `if`：路由只该关心 HTTP，不该关心「今天用的是哪套实现」。
 */
export const photos = config.engine ? engine : photosNative;

/** 是否是引擎模式。`/photos/engine` 对账、`/photos/search` 这类引擎专属能力靠它如实降级 */
export const usingEngine = () => Boolean(config.engine);

/** 给 App 看的接入状态。两套实现都答「configured:true」，`mode` 说明是哪一套 */
export const photoInfo = () => photos.info();
