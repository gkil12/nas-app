import { defineConfig } from 'vite';
import uni from '@dcloudio/vite-plugin-uni';

// 端口避开常用占用（3001/3002 常被后端和 Docker 占），strictPort 关掉以便自动换端口
export default defineConfig({
  plugins: [uni()],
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
