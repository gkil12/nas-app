import { defineConfig } from 'vite';
import uni from '@dcloudio/vite-plugin-uni';

// 端口避开常用占用（3001/3002 常被后端和 Docker 占），strictPort 关掉以便自动换端口
export default defineConfig({
  plugins: [uni()],
  css: {
    preprocessorOptions: {
      // 组件库（@wot-ui/ui）是 SCSS 写的，编译时会刷 12 条 legacy-js-api 弃用警告。
      // 静音的是「警告」，不是「行为」：uni-app 自己仍在用旧 API，改 api:'modern-compiler'
      // 会把 uni-app 的样式预处理一起换掉，风险比噪音大。
      scss: { silenceDeprecations: ['legacy-js-api'] },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: false,
  },
  build: {
    // 传输内核里没有需要兼容到 ES5 的语法，锁到 es2018 即可
    target: 'es2018',
    chunkSizeWarningLimit: 1200,
  },
});
