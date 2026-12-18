import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';
import {
  GuestInboxClient,
  guestShareOrigin,
  type GuestCollection,
  type GuestCollectionDraft,
  type GuestCollectionChanges,
  type GuestStorageSummary,
  type GuestUpload,
} from '../api/guestInbox';
import { useConnectionStore } from './connection';
import { useSettingsStore } from './settings';
import { useSessionStore } from './session';
import { clearLegacyGuestInboxSession } from '../platform/storage';
import { startupGate } from '../core/ready';

export const useGuestInboxStore = defineStore('guestInbox', () => {
  const connection = useConnectionStore();
  const settings = useSettingsStore();
  const admin = useSessionStore();
  clearLegacyGuestInboxSession();
  const collections = ref<GuestCollection[]>([]);
  const filesByCollection = ref<Record<string, GuestUpload[]>>({});
  const storage = ref<GuestStorageSummary | null>(null);
  const loading = ref(false);
  const error = ref('');
  const profileKey = computed(() => settings.profile?.lanUrl || '');
  const adminToken = computed(() => admin.session?.token || '');
  const isAdmin = computed(() => admin.isAdmin);
  const baseUrl = computed(() => admin.adminClient?.baseUrl || '');
  const publicBaseUrl = computed(() => guestShareOrigin({
    isH5: !settings.isApp,
    browserOrigin: typeof window !== 'undefined' ? window.location.origin : '',
    wanUrl: settings.profile?.wanUrl,
    lastGoodUrl: settings.profile?.lastGoodUrl,
    lanUrl: settings.profile?.lanUrl,
  }));
  let requestVersion = 0;

  function clearLocal(): void {
    requestVersion++;
    collections.value = [];
    filesByCollection.value = {};
    storage.value = null;
    error.value = '';
  }

  watch([profileKey, adminToken], clearLocal, { flush: 'sync' });

  const client = computed(() => {
    if (!adminToken.value || !baseUrl.value) return null;
    return new GuestInboxClient({
      baseUrl: baseUrl.value,
      http: connection.httpAdapter(),
      token: adminToken.value,
    });
  });

  function requireClient(): GuestInboxClient {
    if (!isAdmin.value || !client.value) throw new Error('请先在「我的」中切换管理员');
    return client.value;
  }

  async function handleUnauthorized(version: number, error: unknown): Promise<void> {
    if (version === requestVersion && (error as { status?: number })?.status === 401) {
      clearLocal();
      await admin.lock({ revoke: false });
    }
  }

  async function authorized<T>(action: (api: GuestInboxClient) => Promise<T>): Promise<T> {
    const api = requireClient();
    const version = requestVersion;
    try {
      const result = await action(api);
      if (version !== requestVersion) throw new Error('管理员会话或 NAS 连接已切换，请重新打开收件管理');
      return result;
    } catch (e) {
      await handleUnauthorized(version, e);
      throw e;
    }
  }

  async function load(): Promise<void> {
    // 冷启动先等启动序列（见 `core/ready.ts`）。不等的话 `requireClient()` 会在那一刻
    // 抛出「请先在「我的」中切换管理员」，而这句话会落到 `error` 上并留在界面上 ——
    // 收件管理页一进来就顶着一条错的提示，直到用户手动切页回来才消失。
    await startupGate.wait();

    const version = requestVersion;
    loading.value = true;
    error.value = '';
    try {
      const api = requireClient();
      const [nextCollections, nextStorage] = await Promise.all([api.listCollections(), api.storage()]);
      if (version !== requestVersion) return;
      collections.value = nextCollections;
      storage.value = nextStorage;
    } catch (e) {
      await handleUnauthorized(version, e);
      if (version === requestVersion) error.value = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      if (version === requestVersion) loading.value = false;
    }
  }

  async function create(draft: GuestCollectionDraft): Promise<GuestCollection> {
    const created = await authorized(api => api.createCollection(draft));
    collections.value = [created, ...collections.value];
    return created;
  }

  async function update(id: string, changes: GuestCollectionChanges): Promise<GuestCollection> {
    const updated = await authorized(api => api.updateCollection(id, changes));
    collections.value = collections.value.map((item) => item.id === id ? updated : item);
    return updated;
  }

  async function loadFiles(id: string): Promise<GuestUpload[]> {
    const files = await authorized(api => api.listFiles(id));
    filesByCollection.value = { ...filesByCollection.value, [id]: files };
    return files;
  }

  async function archive(id: string, storagePath: string): Promise<number> {
    const result = await authorized(api => api.archive(id, storagePath));
    collections.value = collections.value.map((item) => item.id === id ? result.collection : item);
    return result.moved;
  }

  async function revokeSessions(id: string): Promise<number> {
    return (await authorized(api => api.revokeSessions(id))).revokedCount;
  }

  return {
    collections,
    filesByCollection,
    storage,
    loading,
    error,
    baseUrl,
    publicBaseUrl,
    isAdmin,
    load,
    create,
    update,
    loadFiles,
    archive,
    revokeSessions,
  };
});
