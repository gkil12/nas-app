/**
 * 为视觉验收起一台**真**的 NAS 服务端（不是 mock）。
 *
 * 目的：文件页 / 媒体页的排版、行高、图标色相只有喂进真实条目才看得出来。
 * 空数据只能验证「空态」，验证不了「一行 6 个字段排得对不对」。
 *
 * 它用的是客户端测试里那台 harness（临时目录 + 真 server/src/index.js），
 * 所以看到的列表就是真接口返回的形状，不是手写的假数据。
 *
 * 跑法（在 client 目录）：
 *   node --import ./test/register.mjs ../docs/ui-design/_shots/seed-nas.ts
 * 它会打印一行 JSON（baseUrl / token / disk），然后保持运行直到被 Ctrl+C。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { bootServer } from '../../../client/test/harness.ts';

const server = await bootServer();

// —— 造一批真实文件：四种类型都要有，否则筛选项和图标色相验不出来 ——
const tree: Record<string, string[]> = {
  '家庭/2026 旅行': ['IMG_4821.jpg', 'IMG_4822.HEIC', '海边日落.jpg'],
  '家庭/项目': ['项目合同.pdf', '家庭预算 2026.xlsx', '归档-2026Q2.zip', 'README'],
  '家庭/音乐': ['夜航.flac', '午夜电台.m4a', '江边散步.mp3', '试听.wav'],
  '家庭/视频': ['夜航城市灯光.mp4', '孩子生日 2026.MOV'],
};

/**
 * 一段真能解码的 WAV（30 秒 220Hz 正弦，8kHz / 16bit 单声道）。
 *
 * 长度取 30 秒而不是 2 秒：验收脚本要在「正在播」的时刻读进度，
 * 2 秒的样本在断言之前就结束了，界面上那一瞬和「已暂停」长得一样。
 *
 * 为什么不用假字节：播放这件事只有真解码才验得出来 —— 服务端返回 200、
 * 播放器显示「播放中」、进度条也在动，但如果没有一段能解的音频，
 * 这三件事可以同时为真而实际一声不出。WAV 的好处是不需要编码器：
 * 44 字节头 + PCM，纯手写，不引入任何依赖。
 */
function wav(seconds = 30, rate = 8000): Buffer {
  const n = seconds * rate;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    // 220Hz 正弦，振幅 1/4 —— 满幅会在某些设备上削顶成噪音
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 8192), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);          // PCM
  head.writeUInt16LE(1, 22);          // 单声道
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);   // 字节率
  head.writeUInt16LE(2, 32);          // 块对齐
  head.writeUInt16LE(16, 34);         // 位深
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const WAV = wav();

for (const [dir, names] of Object.entries(tree)) {
  const target = path.join(server.photoDisk, dir);
  await fs.mkdir(target, { recursive: true });
  for (const name of names) {
    // 内容不重要，大小与扩展名才是这一轮要验的东西
    if (name.endsWith('.wav')) await fs.writeFile(path.join(target, name), WAV);
    else await fs.writeFile(path.join(target, name), Buffer.alloc(1024 * 512, 7));
  }
}

process.stdout.write(`SEED ${JSON.stringify({ baseUrl: server.baseUrl, token: server.token, disk: server.photoDisk })}\n`);

// 保持运行；收到 SIGINT / SIGTERM 再收尾（临时目录要清，别堆垃圾）
const bye = async (): Promise<void> => {
  await server.stop();
  process.exit(0);
};
process.on('SIGINT', () => void bye());
process.on('SIGTERM', () => void bye());
setInterval(() => {}, 1 << 30);
