/**
 * 「去备份」的落点判定（方案 7.1 第 1/2/4 行）。
 *
 * 副模式（家人）只能进「内容」页 —— 相册页与文件页里有来源开关、
 * 分类落点选择器、规则/模板/变量，那是管理员的东西。家人走进去看到的是
 * 一屏他从没见过的概念，而他只是想把这批照片存下去。
 *
 * 收成一个函数而不是各页各写一遍三元，理由是**改错的后果不对称**：
 * 这两个路径将来若要调整，漏改的那一页不会报错，只会在那个入口被点到时
 * 静默地把家人送进配置页 —— 而配置页是可写的，他会顺手改掉管理员的设置。
 *
 * 这个文件不 import 任何 uni API，所以内核测试可以直接跑它。
 */

export const CONTENT_PATH = '/pages/content/index';
export const ALBUM_PATH = '/pages/album/index';

/** 备份入口页：管理员 → 相册页；家人 → 内容页 */
export function backupEntryPath(isAdmin: boolean): string {
  return isAdmin ? ALBUM_PATH : CONTENT_PATH;
}
