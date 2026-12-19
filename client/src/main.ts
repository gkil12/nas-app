import { createSSRApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { installAbortControllerPolyfill } from './shared/abort';
import { installDiagHooks } from './shared/diag';
import { mountBootSplash } from './platform/bootSplash';
import './styles/boot-splash.css';

/**
 * 启动期的两件事，刻意放在 `createApp()` **之外**。
 *
 * 模块顶层的副作用在 app-service.js 求值时就跑了，早于任何页面 / store 的代码；
 * 放进 createApp 里虽然也只早一点点，但一旦将来有人把 createApp 改成异步，
 * 这两件事就会莫名其妙地变成「有时候没生效」。
 */

// ① 全局异常钩子：越早挂越好。它抓的正是「框架自己都没接住」的那类异常 ——
//    而本轮上传卡死的真凶（App 端没有 AbortController）恰好就属于这一类。
installDiagHooks();

// ② 全局补一个 AbortController。
//    内核自己已经改用 createAborter() 了，但 App 端还有第三方代码会直接 new 它；
//    缺了就是「某个功能静默失灵」，而且报错点在我们看不到的库里。
//    已有原生实现时不会覆盖（H5 端行为不变）。
installAbortControllerPolyfill();

// ③ 启动动画：在这里挂，比 `onLaunch` 还早一档。
//    它等的是「启动序列跑完」这道门，而不是某个页面挂载完 —— 冷启动可能落在
//    任意路由上，挂在页面里的遮罩盖不住全部。等门、兜底、离场都在 bootSplash 里。
mountBootSplash();

// uni-app Vue3 的统一入口约定：必须导出 createApp 工厂，而不是直接 mount。
// H5 / App / 小程序三端都由各自的运行时来调用它。
export function createApp() {
  const app = createSSRApp(App);
  app.use(createPinia());
  return { app };
}
