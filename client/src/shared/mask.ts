/**
 * 展示层的敏感信息脱敏。
 *
 * 连接配置里的地址属于「可识别信息」：截图发到群里、或被旁人从肩膀后瞄一眼，
 * 内网 IP + 端口就把家庭网络拓扑泄出去了。所以「我的」页默认只显示打码后的地址，
 * 用户点「显示」再还原成明文。
 *
 * 规则刻意做得保守，只遮「可定位到具体设备」的部分：
 *   - IPv4 保留前两段、后两段打码：`192.168.88.189` → `192.168.*.*`
 *   - 端口**保留**：端口是功能性的（区分内外网、判断走没走反代），不是隐私
 *   - 域名保留首标签首字符 + 主域名后两段：`nas.example.com` → `n***.example.com`
 *
 * 本文件是纯函数，不 import 任何 uni API，可以在 Node 里直接测。
 */

export function maskUrl(url: string): string {
  const s = String(url ?? '').trim();
  if (!s) return '';

  // 去掉协议（http:// https:// 等），再截到路径前
  const noProto = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const hostPort = noProto.split(/[/?#]/)[0];
  if (!hostPort) return s;

  // 拆出 host 与端口（端口只认纯数字，避免把 IPv6 的 `::` 误判成端口）
  let host = hostPort;
  let port = '';
  const idx = hostPort.lastIndexOf(':');
  if (idx > 0 && hostPort.indexOf(']') < 0) {
    const maybePort = hostPort.slice(idx + 1);
    if (/^\d+$/.test(maybePort)) {
      host = hostPort.slice(0, idx);
      port = maybePort;
    }
  }

  const withPort = (maskedHost: string): string => (port ? `${maskedHost}:${port}` : maskedHost);

  // IPv4：只留前两段
  const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (ip) {
    return withPort(`${ip[1]}.${ip[2]}.*.*`);
  }

  // 域名
  const labels = host.split('.').filter(Boolean);
  if (labels.length === 2) {
    const first = labels[0];
    const head = first.length > 2 ? `${first.slice(0, 1)}***` : `${first.slice(0, 1)}*`;
    return withPort(`${head}.${labels[1]}`);
  }
  if (labels.length >= 3) {
    const head = `${labels[0].slice(0, 1)}***`;
    return withPort(`${head}.${labels.slice(-2).join('.')}`);
  }

  // 单标签主机名（mDNS 这类）：只留首字符
  const head = host.length > 2 ? `${host.slice(0, 1)}***` : `${host.slice(0, 1)}*`;
  return withPort(head);
}
