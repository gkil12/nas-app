/** 分享只传短期签名 URL；长期 NAS 凭据不进入系统分享或剪贴板。 */
export interface LinkShareOutcome {
  ok: boolean;
  via: 'system' | 'clipboard' | 'none';
  cancelled?: boolean;
  message: string;
}

interface LinkNavigator {
  share?: (data: { title: string; url: string }) => Promise<void>;
  clipboard?: { writeText?: (text: string) => Promise<void> };
}
interface LinkClipboard {
  setClipboardData?: (options: {
    data: string;
    showToast?: boolean;
    success: () => void;
    fail: (error: unknown) => void;
  }) => unknown;
}

const navigatorOf = (): LinkNavigator | undefined => (globalThis as { navigator?: LinkNavigator }).navigator;
const clipboardOf = (): LinkClipboard | undefined => (globalThis as { uni?: LinkClipboard }).uni;

function reason(error: unknown): string {
  if (error instanceof Error) return error.message;
  const value = error as { errMsg?: string } | null;
  return value?.errMsg || '请长按链接复制';
}

export function canShareLink(): boolean {
  return typeof navigatorOf()?.share === 'function';
}

/** 必须从用户点击直接调用。签名请求在上一步完成，避免丢失 Web Share 的点击授权。 */
export async function shareLink(title: string, url: string): Promise<LinkShareOutcome> {
  const nav = navigatorOf();
  if (!url || typeof nav?.share !== 'function') {
    return { ok: false, via: 'none', message: '这台设备没有系统分享能力，可以复制链接发送' };
  }
  try {
    await nav.share({ title, url });
    return { ok: true, via: 'system', message: '已交给系统分享' };
  } catch (error) {
    if ((error as { name?: string } | null)?.name === 'AbortError') {
      return { ok: false, via: 'none', cancelled: true, message: '已取消分享' };
    }
    return { ok: false, via: 'none', message: `分享未完成：${reason(error)}` };
  }
}

export async function copySharedLink(url: string): Promise<LinkShareOutcome> {
  if (!url) return { ok: false, via: 'none', message: '请先生成分享链接' };
  let failure: unknown;
  const nav = navigatorOf();
  if (typeof nav?.clipboard?.writeText === 'function') {
    try {
      await nav.clipboard.writeText(url);
      return { ok: true, via: 'clipboard', message: '链接已复制，可以发送给家人' };
    } catch (error) {
      failure = error;
    }
  }
  const api = clipboardOf();
  if (typeof api?.setClipboardData === 'function') {
    try {
      await new Promise<void>((resolve, reject) => {
        api.setClipboardData!({ data: url, showToast: false, success: resolve, fail: reject });
      });
      return { ok: true, via: 'clipboard', message: '链接已复制，可以发送给家人' };
    } catch (error) {
      failure = error;
    }
  }
  return { ok: false, via: 'none', message: `复制未完成：${reason(failure)}` };
}
