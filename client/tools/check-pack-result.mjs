import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function checkPackResult(output, exitCode = 0) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
  if (exitCode !== 0) return { ok: false, reason: `HBuilderX CLI 退出码 ${exitCode}` };
  if (/你今天已打包很多次|云打包.*额度|打包次数.*上限/.test(text)) {
    return { ok: false, reason: '今日云打包额度已用尽，未生成新版 APK。' };
  }
  if (/已被取消|打包失败|打包错误/.test(text)) {
    return { ok: false, reason: '云打包失败或被取消，请检查完整日志。' };
  }
  const downloadUrl = text.match(/https?:\/\/[^\s\x1b<>"']+\/build\/download\/[^\s\x1b<>"']+/)?.[0];
  if (!downloadUrl) return { ok: false, reason: '未收到 APK 下载链接，无法确认打包完成；请检查完整日志。' };
  return { ok: true, downloadUrl };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkPackResult(readFileSync(process.argv[2], 'utf8'), Number(process.argv[3] || 0));
  if (result.ok) console.log(`APK 下载链接：${result.downloadUrl}`);
  else { console.error(result.reason); process.exitCode = 1; }
}
