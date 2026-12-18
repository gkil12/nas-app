export interface MainTab {
  key: 'index' | 'media' | 'files' | 'guest-inbox' | 'content' | 'me';
  label: string;
  icon: string;
  url: string;
}

const ADMIN_TABS: MainTab[] = [
  { key: 'index', label: '概览', icon: 'home', url: '/pages/index/index' },
  { key: 'media', label: '相册', icon: 'media', url: '/pages/nas-gallery/index' },
  { key: 'files', label: '文件', icon: 'files', url: '/pages/nas-files/index' },
  { key: 'guest-inbox', label: '收件', icon: 'guest-inbox', url: '/pages/guest-inbox/index' },
  { key: 'me', label: '我的', icon: 'me', url: '/pages/me/index' },
];

/**
 * 成员这套是「两个世界」的写法：
 *   本机 —— 手机上的照片（选要备份的）
 *   传输 —— 备份队列与进度
 *   云相册 —— NAS 上的相册（只读浏览，不占本机空间）
 *   设置 —— 账号、目的地、偏好
 *
 * 「云相册」这一项是**成员也要有**的：以前只有管理员能看到 NAS 相册，
 * 而家里用平板的人最想干的事恰恰是「翻翻家里都存了什么」。
 * 页面本身早就按 `session.memberBase` 区分过根目录，权限上不用再改。
 */
const MEMBER_TABS: MainTab[] = [
  { key: 'content', label: '本机', icon: 'content', url: '/pages/content/index' },
  { key: 'index', label: '传输', icon: 'index', url: '/pages/index/index' },
  { key: 'media', label: '云相册', icon: 'media', url: '/pages/nas-gallery/index' },
  { key: 'me', label: '设置', icon: 'me', url: '/pages/me/index' },
];

export function mainTabs(isAdmin: boolean): MainTab[] {
  return (isAdmin ? ADMIN_TABS : MEMBER_TABS).map((tab) => ({ ...tab }));
}
