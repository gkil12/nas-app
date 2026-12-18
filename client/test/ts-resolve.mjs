/**
 * 让 Node 能解析「无扩展名的相对导入」。
 *
 * 应用代码里写的是 `import { x } from './human'`（Vite 与 uni-app 都这么用），
 * 但 Node 的 ESM 解析器要求写全扩展名。这个钩子在解析失败时依次补
 * .ts / /index.ts 再试一次，从而让**同一份源码**既能在 Vite 里构建，
 * 又能被 Node 直接加载来做验收测试。
 *
 * 代价是启动稍微慢一点，收益是整个传输内核不需要任何构建步骤就能被测到。
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const EXTENSIONS = ['.ts', '/index.ts', '.mjs', '/index.mjs', '.js', '/index.js'];

export async function resolve(specifier, context, nextResolve) {
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    return nextResolve(specifier, context);
  }

  // 先按原样试。写成 ./x.ts 或 ./x.js 的情况直接命中
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;

    // 只在「文件确实存在但没写扩展名」时才补全，避免把真正的模块找不到掩盖掉
    const parent = context.parentURL ? fileURLToPath(context.parentURL) : null;
    if (parent) {
      for (const ext of EXTENSIONS) {
        const candidate = new URL(specifier + ext, `file://${parent.replace(/\\/g, '/')}`);
        if (existsSync(candidate)) return nextResolve(specifier + ext, context);
      }
    }

    for (const ext of EXTENSIONS) {
      try {
        return await nextResolve(specifier + ext, context);
      } catch {
        // 继续试下一个
      }
    }
    throw err;
  }
}
