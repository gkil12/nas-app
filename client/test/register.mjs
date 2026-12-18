import { register } from 'node:module';

// 注册扩展名解析钩子。放在单独文件里是 Node 的要求：
// --import 指定的模块需要先完成求值，register() 才能生效。
register('./ts-resolve.mjs', import.meta.url);
