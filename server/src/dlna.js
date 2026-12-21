import crypto from 'node:crypto';
import dgram from 'node:dgram';

/**
 * 极简 DLNA/UPnP 发现（SSDP）辅助模块。
 *
 * 只提供两样：一段合法的 MediaServer 设备描述 XML，以及一个能回
 * M-SEARCH（ssdp:discover）的 UDP 应答器。真正的 HTTP 服务由主路由提供。
 * 不引入任何第三方依赖；lead 不调用 startDlnaDiscovery 也不会影响其它接口。
 */

export const DLNA_DEVICE_TYPE = 'urn:schemas-upnp-org:device:MediaServer:1';
export const SSDP_MULTICAST_ADDRESS = '239.255.255.250';
export const SSDP_PORT = 1900;

const escapeXml = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** 稳定设备 UUID（同一 deviceName 每次相同，电视就不会重复登记设备）。 */
export function deviceUuid(deviceName = 'NAS Media Server') {
  const h = crypto.createHash('sha1').update(`nas_app-dlna:${deviceName}`).digest('hex');
  return `uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * UPnP MediaServer 设备描述。baseUrl 形如 `http://192.168.1.10:8686`。
 * 第二参数可为 deviceName 字符串或 `{deviceName}`。
 */
export function buildDeviceDescription(baseUrl, opts = {}) {
  const deviceName = typeof opts === 'string' ? opts : opts?.deviceName || 'NAS Media Server';
  const base = escapeXml(String(baseUrl || '').replace(/\/+$/, ''));
  const udn = deviceUuid(deviceName);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<root xmlns="urn:schemas-upnp-org:device-1-0">\n' +
    '  <specVersion><major>1</major><minor>0</minor></specVersion>\n' +
    (base ? `  <URLBase>${base}</URLBase>\n` : '') +
    '  <device>\n' +
    `    <deviceType>${DLNA_DEVICE_TYPE}</deviceType>\n` +
    `    <friendlyName>${escapeXml(deviceName)}</friendlyName>\n` +
    '    <manufacturer>nas_app</manufacturer>\n' +
    '    <modelDescription>NAS DLNA media server</modelDescription>\n' +
    '    <modelName>nas_app DLNA</modelName>\n' +
    '    <modelNumber>1.0</modelNumber>\n' +
    `    <UDN>${udn}</UDN>\n` +
    '  </device>\n' +
    '</root>\n'
  );
}

/** 一条 SSDP 200 OK 应答；导出供测试断言。 */
export function buildSsdpResponse({ location, usn, deviceName = 'NAS Media Server' } = {}) {
  const udn = usn || deviceUuid(deviceName);
  return [
    'HTTP/1.1 200 OK',
    'CACHE-CONTROL: max-age=1800',
    `DATE: ${new Date().toUTCString()}`,
    'EXT:',
    location ? `LOCATION: ${location}` : '',
    'SERVER: Node.js UPnP/1.0 nas_app/1.0',
    `ST: ${DLNA_DEVICE_TYPE}`,
    `USN: ${udn}::${DLNA_DEVICE_TYPE}`,
    'CONTENT-LENGTH: 0',
    '',
    '',
  ]
    .filter((line, i) => line !== '' || i >= 8)
    .join('\r\n');
}

/**
 * 启动 SSDP 发现应答器。
 * @param {{deviceName?: string, location?: string, ssdpPort?: number, multicast?: string}} opts
 * @returns {{close: () => Promise<void>, port: number, socket: import('node:dgram').Socket}}
 */
export function startDlnaDiscovery(opts = {}) {
  const deviceName = opts.deviceName || 'NAS Media Server';
  const location = opts.location || 'http://127.0.0.1:8686/api/v1/dlna/description';
  const ssdpPort = Number.isInteger(opts.ssdpPort) ? opts.ssdpPort : SSDP_PORT;
  const multicast = opts.multicast || SSDP_MULTICAST_ADDRESS;
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  socket.on('message', (msg, rinfo) => {
    let text;
    try {
      text = msg.toString('utf8');
    } catch {
      return;
    }
    if (!/^M-SEARCH\s+\*\s+HTTP\/1\.1/i.test(text)) return;
    if (!/MAN\s*:\s*"ssdp:discover"/i.test(text)) return;
    const reply = buildSsdpResponse({ location, deviceName });
    try {
      socket.send(Buffer.from(reply, 'utf8'), rinfo.port, rinfo.address);
    } catch {
      /* 单个坏包不影响应答器 */
    }
  });
  // 没有 error 监听的话，端口被占用会直接变成未捕获异常把进程带走。
  socket.on('error', () => {});
  socket.bind(ssdpPort, () => {
    try {
      socket.addMembership(multicast);
    } catch {
      /* 没有组播路由的环境（如单机回环）仍可单播应答 */
    }
  });

  return {
    socket,
    port: ssdpPort,
    close: () => new Promise((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    }),
  };
}
