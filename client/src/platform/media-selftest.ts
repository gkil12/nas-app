import type { NativeMediaBridge } from './native-media';
import type { MediaEntry } from '../shared/mediascan';

/** 用当前网格和备份实际使用的接口，不解码整张原图，不暴露本机路径。 */
export async function mediaSelfTest(
  entry: Pick<MediaEntry, 'id'>,
  bridge: Pick<NativeMediaBridge, 'assetSize' | 'readAsset'>,
  loadThumb: () => Promise<string>,
): Promise<string[]> {
  const lines: string[] = [];
  let url = '';
  try { url = await loadThumb(); } catch { /* 仍需单独验证原图，缓存和读取权限可能不同 */ }
  lines.push(url ? '缩略图地址可用（含缓存）' : '未取得缩略图地址');

  let size = 0;
  try { size = await bridge.assetSize(entry.id); } catch { /* 无法确认长度时不猜测读取范围 */ }
  if (!Number.isSafeInteger(size) || size <= 0) {
    lines.push('未取得原图大小，请检查照片权限或重新查找。');
    return lines;
  }
  const length = Math.min(size, 64);
  let bytes = 0;
  try { bytes = (await bridge.readAsset(entry.id, 0, length)).byteLength; } catch { /* 下方统一提示 */ }
  lines.push(`原图 ${size} 字节`);
  lines.push(bytes === length ? `原图开头读取成功（${length} 字节）` : '原图读取不完整，请检查照片权限或重新查找。');
  return lines;
}
