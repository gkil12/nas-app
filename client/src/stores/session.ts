import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';
import { NasClient } from '../api/client';
import { NasError } from '../api/errors';
import { useConnectionStore } from './connection';
import { useSettingsStore } from './settings';
import {
  clearFamilyConfigCache,
  clearSession,
  loadFamilyConfigCache,
  loadSession,
  saveFamilyConfigCache,
  saveSession,
  type StoredSession,
} from '../platform/storage';
import {
  DEFAULT_FAMILY_CONFIG,
  NO_CACHE,
  buildInitialConfig,
  deriveTargets,
  mergeFamilyConfig,
  missingDirs,
  needsRefresh,
  normalizeRelDirInput,
  resolvePolicy,
  resolveSources,
  storageReadyOf,
  type DirEntry,
  type FamilyConfig,
  type FamilyPolicy,
  type FamilySources,
  type SkippedTarget,
} from '../shared/familyConfig';
import type { FamilyInfoResponse } from '../api/types';
import type { TargetMap } from '../shared/plan';

/**
 * 主副模式与「配置上移」（docs/MODE-REFACTOR-PLAN.md 二章 / 三章）。
 *
 * 这个 store 只做三件事，边界刻意收得很紧：
 *   ① **谁是当前身份** —— 副模式（设备令牌）还是主模式（管理员会话令牌）。
 *   ② **家庭配置的唯一真相在服务端** —— 本地只留一份缓存，用于断网时不变砖。
 *   ③ **把相对落点派生成绝对落点**并交给 `settings` store，让传输链路无感。
 *
 * ## 为什么主模式用「会话令牌」而不是主令牌
 *
 * 主令牌是**最终逃生通道**（设备令牌全吊销了、唯一那台手机丢了，还靠它进来重签发）。
 * 它落进任何本地存储，等于把逃生通道交给任何一个翻得到那个文件的人。
 * 会话令牌能单独吊销、12 小时自动过期，风险面小一个量级。
 *
 * ## 为什么会话令牌可以落盘（这是一个有意的权衡）
 *
 * 反对的理由很清楚：设备被拿到 = 12 小时内能进主模式。支持的理由更实际：
 *   - 管理员就是这台手机的主人，家庭场景里没有第二个人拿得到它；
 *   - 每次冷启动都要重输密码，会让「进去改一下配置」比不改还累 ——
 *     那用户就会选择不改，而**不改**的代价是家人一直在用错的落点备份；
 *   - 随时可以收回：主模式点「退出管理员」、服务端吊销该会话、或等它过期。
 *
 * 所以它落盘了，但**每次使用前都验一次到期时间**（本地先判，省掉一个注定 401 的请求）。
 */
export const useSessionStore = defineStore('session', () => {
  const connection = useConnectionStore();
  const settings = useSettingsStore();

  // ─────────── 身份 ───────────

  const mode = ref<'guest' | 'admin'>('guest');
  const session = shallowRef<StoredSession | null>(null);
  /** 服务端有没有设过管理员密码。决定副模式那个隐藏入口显示「设置」还是「输入」 */
  const adminConfigured = ref(false);

  // ─────────── 家庭配置（服务端为唯一真相，本地只是缓存）───────────

  const config = ref<FamilyConfig>({ ...DEFAULT_FAMILY_CONFIG });
  /** 本地缓存里那份的 version。`NO_CACHE` = 从没缓存过 */
  const cachedVersion = ref<number>(NO_CACHE);
  const info = ref<FamilyInfoResponse | null>(null);
  const myDirs = ref<DirEntry[]>([]);
  const rootVirtual = ref('');

  // ─────────── 过程状态 ───────────

  const loading = ref(false);
  const saving = ref(false);
  const error = ref('');
  /** 落点被丢掉的原因（老配置里的绝对路径落到根外等）。主模式要把它们列出来 */
  const skippedTargets = ref<SkippedTarget[]>([]);
  const lastSyncedAt = ref(0);

  const isAdmin = computed(() => mode.value === 'admin' && Boolean(session.value?.token));

  /**
   * 管理员会话还剩多久（毫秒）。<= 0 表示该重新输密码了。
   *
   * 刻意做成**函数**而不是 computed：它依赖 `Date.now()`，
   * 做成 computed 会得到一个「第一次读的时候对、之后再读还停在那一刻」的假实时值 ——
   * 界面上写着「还剩 11 小时」而其实已经过期了，比不显示更糟。
   */
  function sessionRemainMs(): number {
    const s = session.value;
    if (!s) return 0;
    return Math.max(0, s.expiresAt - Date.now());
  }

  /** 服务端那份配置里有没有真内容（判断要不要做 D5「把本机配置推上去」迁移） */
  const hasServerConfig = computed(
    () =>
      Object.keys(config.value.targets).length > 0 ||
      Object.keys(config.value.policy).length > 0 ||
      Object.keys(config.value.sources).length > 0,
  );

  /** 当前会话令牌造的客户端。没连上 NAS 时为 null */
  const adminClient = computed<NasClient | null>(() => {
    const s = session.value;
    if (mode.value !== 'admin' || !s?.token) return null;
    return connection.withToken(s.token);
  });

  /**
   * 发请求该用哪个客户端。
   *
   * 主模式**必须**用会话令牌：用设备令牌发主模式的写请求会被服务端 403，
   * 而那个 403 看起来像「权限没配好」，实际只是发错了凭据。
   */
  const authClient = computed<NasClient | null>(() => adminClient.value ?? connection.client);

  /** 该成员（或管理员本人）的**可写基准目录**：分配列表里的第一个 */
  const memberBase = computed(() => myDirs.value[0]?.virtual ?? rootVirtual.value ?? '');

  /** 副模式上传前的预检结论。false = 备份页要提前说「请联系管理员」 */
  const storageReady = computed(() => storageReadyOf(myDirs.value));

  /** 管理员还没点「创建并分配」的那些目录 */
  const pendingDirs = computed(() => missingDirs(myDirs.value));

  const sources = computed<FamilySources>(() => resolveSources(config.value));
  const familyPolicy = computed<FamilyPolicy>(() => resolvePolicy(config.value));

  /** 家庭配置里的落点（相对），主模式编辑用 */
  const relativeTargets = computed(() => config.value.targets);

  const derived = computed(() =>
    deriveTargets(config.value, { baseVirtual: memberBase.value, rootVirtual: rootVirtual.value }),
  );

  /** 派生后的绝对落点。`settings` store 的 `targets` 最终读的就是它 */
  const effectiveTargets = computed<TargetMap>(() => derived.value.targets);

  /**
   * 把派生结果推给 `settings` store。
   *
   * 放在 watch 里而不是每个调用点各推一次：家庭配置、成员目录、唯一根
   * **任何一样**变了结论都变，散着推必然漏掉一条路径 —— 而漏掉的后果是
   * 照片按旧落点静静传走，不报任何错。
   */
  watch(
    [effectiveTargets, familyPolicy, () => rootVirtual.value],
    () => {
      if (!rootVirtual.value) return;
      settings.applyFamily(effectiveTargets.value, familyPolicy.value);
      skippedTargets.value = derived.value.skipped;
    },
    { immediate: true },
  );

  // ─────────── 配置落地 ───────────

  /**
   * 接受一份远端配置。
   *
   * `force` 只在主模式保存成功后用：那时是我们自己刚写的，版本必然更新，
   * 不需要再比一次（而且服务端回的是自增后的 version，比也比得过）。
   */
  function applyRemoteConfig(raw: unknown, force = false): boolean {
    const remote = mergeFamilyConfig(raw);
    if (!force && !needsRefresh(cachedVersion.value, remote)) return false;
    config.value = remote;
    cachedVersion.value = remote.version;
    saveFamilyConfigCache(remote);
    return true;
  }

  /** 断网冷启动：用本地缓存把落点撑起来，一个网络请求都不发 */
  function restoreFromCache(): void {
    const cached = loadFamilyConfigCache();
    if (cached === null) return;
    const c = mergeFamilyConfig(cached);
    // 缓存里那份是**好是坏**都要能撑住界面；坏了就当没有，
    // 免得用一份读不懂的配置去算落点（算出来的路径不会有任何提示）
    if (c.broken) return;
    config.value = c;
    cachedVersion.value = c.version;
    settings.applyFamily(
      deriveTargets(c, { baseVirtual: memberBase.value, rootVirtual: rootVirtual.value }).targets,
      resolvePolicy(c),
    );
  }

  // ─────────── 拉取 ───────────

  /**
   * 拉家庭配置 + 家庭信息 + 我的存储位置。
   *
   * 三样一起拉而不是分开：界面上「能不能备份」同时取决于
   * 落点规则（配置）和目录存不存在（dirs），分两次拉就会出现
   * 「配置显示已就绪、目录其实还没建」这种自相矛盾的中间态。
   */
  async function refresh(): Promise<void> {
    const c = authClient.value;
    if (!c) {
      error.value = '还没连上 NAS';
      return;
    }
    loading.value = true;
    try {
      // 顺序有意：先 dirs（拿到基准目录），再 config（派生落点要用基准目录）
      const dirsRes = await c.getMyDirs();
      rootVirtual.value = dirsRes.root || connection.roots[0] || '';
      myDirs.value = Array.isArray(dirsRes.dirs) ? dirsRes.dirs : [];

      applyRemoteConfig(await c.getFamilyConfig());

      info.value = await c.getFamilyInfo();

      // passwordSet 只有管理员在意的，失败不该拖垮整个刷新
      try {
        adminConfigured.value = (await c.adminStatus()).passwordSet;
      } catch {
        /* 老服务端没有这个接口，按「没设过」处理：入口会显示「设置密码」 */
      }

      error.value = '';
      lastSyncedAt.value = Date.now();
    } catch (e) {
      await onRequestFailed(e);
    } finally {
      loading.value = false;
    }
  }

  /**
   * 请求失败的统一处理。
   *
   * `SESSION_EXPIRED` 是**预期内**的状态（12 小时到了），不是故障：
   * 直接回副模式并给一句「会话已过期，请重新输入密码」，
   * 而不是把它当成网络错误让用户去查地址。
   */
  async function onRequestFailed(e: unknown): Promise<void> {
    if (e instanceof NasError && (e.code === 'SESSION_EXPIRED' || e.code === 'INVALID_TOKEN')) {
      await lock({ revoke: false });
      error.value = '管理会话已过期，请重新输入管理员密码';
      return;
    }
    if (e instanceof NasError && e.code === 'NO_DIR_ASSIGNED') {
      // 副模式常见状态：管理员还没分配存储位置。不是错误，是待办
      myDirs.value = [];
      error.value = '';
      return;
    }
    error.value = e instanceof Error ? e.message : String(e);
  }

  // ─────────── 主模式进出 ───────────

  /** 冷启动恢复：本地会话 + 本地缓存，都不发请求 */
  async function restore(): Promise<void> {
    const s = loadSession();
    if (s && s.expiresAt > Date.now()) {
      session.value = s;
      mode.value = 'admin';
    } else if (s) {
      // 过期就清掉，别留一个「看起来还能用」的凭据在盘上
      clearSession();
      session.value = null;
      mode.value = 'guest';
    }
    restoreFromCache();
  }

  /**
   * 用管理员密码换会话令牌。
   *
   * 失败要**原样把服务端的话带出来**：密码不对是 401、
   * 还没设过密码是 409（并附带「怎么设」的指引）、被限速是 429。
   * 三种都翻译成「登录失败」的话，用户会一直在那儿重试密码。
   */
  async function unlock(password: string): Promise<boolean> {
    const c = connection.client;
    if (!c) {
      error.value = '还没连上 NAS，请先连上再试';
      return false;
    }
    saving.value = true;
    error.value = '';
    try {
      const r = await c.adminLogin(password);
      const next: StoredSession = {
        token: r.token,
        expiresAt: r.expiresAt,
        tokenPrefix: r.tokenPrefix,
        issuedAt: Date.now(),
      };
      session.value = next;
      saveSession(next);
      mode.value = 'admin';
      adminConfigured.value = true;
      await refresh();
      return true;
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
      return false;
    } finally {
      saving.value = false;
    }
  }

  /**
   * 退出主模式。
   *
   * `revoke` 默认 true —— 主动退出就该把服务端那把会话直接吊销，
   * 而不是留一个「已经不用了但还活着」的凭据。`SESSION_EXPIRED` 走的是
   * `revoke:false`（那把本来就死了，再吊销一次只会多一个失败请求）。
   */
  async function lock(opts: { revoke?: boolean } = {}): Promise<void> {
    const c = adminClient.value;
    if (opts.revoke !== false && c) {
      try {
        await c.adminLogout();
      } catch {
        /* 吊销失败也要退出：本地凭据必须清掉，否则会一直带着一个坏令牌 */
      }
    }
    clearSession();
    session.value = null;
    mode.value = 'guest';
    // 回副模式后重新按设备令牌刷新一次：dirs 与 info 都是「我是谁」派生的，
    // 不清掉的话副模式会看到管理员视角的存储位置（整根），进而显示错误的就绪状态
    await refresh();
  }

  // ─────────── 主模式写配置 ───────────

  /**
   * 写家庭配置（落点 / 策略 / 来源 / 加密开关）。
   *
   * 写成功后把服务端回的**新 version** 直接接受下来（`force`）：
   * 那是一次自我确认，不需要再发一个 GET 去比版本。
   */
  async function saveConfig(
    patch: Partial<Pick<FamilyConfig, 'targets' | 'policy' | 'sources' | 'crypto'>>,
  ): Promise<boolean> {
    const c = adminClient.value;
    if (!c) {
      error.value = '需要管理员身份才能修改家庭配置';
      return false;
    }
    saving.value = true;
    error.value = '';
    try {
      const res = await c.putFamilyConfig(patch);
      applyRemoteConfig(res, true);
      return true;
    } catch (e) {
      await onRequestFailed(e);
      return false;
    } finally {
      saving.value = false;
    }
  }

  /** 只改某几个来源的落点（家庭配置页最常用的动作） */
  async function saveTarget(sourceId: string, spec: FamilyConfig['targets'][string]): Promise<boolean> {
    return saveConfig({ targets: { ...config.value.targets, [sourceId]: spec } });
  }

  /**
   * 把**本机**既有的 targets / policy 抬成家庭配置（D5：升级后第一次进主模式）。
   *
   * 只做一次：服务端那边已经有内容时**不覆盖** —— 覆盖会把另一个管理员
   * 刚配好的东西悄悄抹掉，而发起人以为自己只是「把旧的搬上去」。
   */
  async function migrateLocal(): Promise<{ ok: boolean; dropped: SkippedTarget[] }> {
    const c = adminClient.value;
    if (!c) {
      error.value = '需要管理员身份才能迁移配置';
      return { ok: false, dropped: [] };
    }
    if (hasServerConfig.value) {
      error.value = '服务端已有家庭配置，本次没有覆盖它';
      return { ok: false, dropped: [] };
    }
    const root = rootVirtual.value || connection.roots[0] || '';
    const { config: initial, dropped } = buildInitialConfig(
      settings.localTargets,
      settings.localPolicy,
      root,
    );
    const ok = await saveConfig({
      targets: initial.targets,
      policy: initial.policy,
      crypto: { enabled: settings.cryptoPrefs.enabled },
    });
    return { ok, dropped };
  }

  /** 服务端那份配置里有没有真内容（判断要不要做 D5 迁移） */

  // ─────────── 成员存储文件夹（管理员）───────────

  /** 看某成员被分配的文件夹。返回 null 表示请求失败（`error` 里有人话） */
  async function loadMemberDirs(userId: string): Promise<DirEntry[] | null> {
    const c = adminClient.value;
    if (!c) {
      error.value = '需要管理员身份';
      return null;
    }
    try {
      const r = await c.getMemberDirs(userId);
      return Array.isArray(r.dirs) ? r.dirs : [];
    } catch (e) {
      await onRequestFailed(e);
      return null;
    }
  }

  /** 只改白名单，不碰磁盘 */
  async function saveMemberDirs(userId: string, dirs: string[]): Promise<DirEntry[] | null> {
    const c = adminClient.value;
    if (!c) {
      error.value = '需要管理员身份';
      return null;
    }
    saving.value = true;
    try {
      const r = await c.setMemberDirs(userId, dirs);
      return Array.isArray(r.dirs) ? r.dirs : [];
    } catch (e) {
      await onRequestFailed(e);
      return null;
    } finally {
      saving.value = false;
    }
  }

  /**
   * 「创建并分配」—— 管理员那一个按钮的两步动作。
   *
   * 顺序**先建目录、后写分配**：
   *   - 反过来的话，中间失败会留下「已分配但目录不存在」的状态，
   *     家人那边马上就会看到「存放位置没准备好」，而管理员以为自己已经配好了；
   *   - 这个顺序最差也只是「建了目录但没分配」，那是一个**无害的待办**
   *     （NAS 上多一个空文件夹），且重试一次就补上。
   *
   * `fs/mkdir` 的 `name` 服务端只取**末段**（sanitizeName 会 split 取 pop），
   * 所以多级相对目录必须**逐段**建 —— 一次传 `微信/照片` 只会建出 `照片`。
   */
  async function createAndAssign(
    userId: string,
    dirs: string[],
    opts: { onCreate?: (rel: string) => void } = {},
  ): Promise<{ ok: boolean; created: string[]; failed: { dir: string; reason: string }[] }> {
    const c = adminClient.value;
    if (!c) {
      error.value = '需要管理员身份';
      return { ok: false, created: [], failed: [] };
    }
    const root = rootVirtual.value || connection.roots[0] || '';
    if (!root) {
      error.value = '还不知道唯一根目录，先刷新一次';
      return { ok: false, created: [], failed: [] };
    }

    const created: string[] = [];
    const failed: { dir: string; reason: string }[] = [];

    for (const raw of dirs) {
      const n = normalizeRelDirInput(raw);
      if (!n.ok) {
        failed.push({ dir: raw, reason: n.reason });
        continue;
      }
      if (n.rel === '') continue; // 根目录本身不需要创建
      let parent = root;
      for (const seg of n.rel.split('/')) {
        const virtual = `${parent}/${seg}`;
        try {
          await c.mkdir(parent, seg);
          created.push(seg);
          opts.onCreate?.(virtual);
        } catch (e) {
          // 已存在是**成功**：这个动作是幂等的，管理员点第二次不该报错
          const code = e instanceof NasError ? e.code : '';
          if (code !== 'ALREADY_EXISTS') {
            failed.push({ dir: virtual, reason: e instanceof Error ? e.message : String(e) });
            break;
          }
        }
        parent = virtual;
      }
    }

    const saved = await saveMemberDirs(userId, dirs);
    if (saved === null) return { ok: false, created, failed };
    return { ok: failed.length === 0, created, failed };
  }

  /** 登出式重置：清掉会话与缓存。**不删服务端配置** */
  function resetLocal(): void {
    clearSession();
    clearFamilyConfigCache();
    session.value = null;
    mode.value = 'guest';
    config.value = { ...DEFAULT_FAMILY_CONFIG };
    cachedVersion.value = NO_CACHE;
    info.value = null;
    myDirs.value = [];
    settings.clearFamily();
  }

  return {
    // 身份
    mode,
    session,
    isAdmin,
    sessionRemainMs,
    adminConfigured,
    // 客户端
    adminClient,
    authClient,
    // 配置
    config,
    cachedVersion,
    relativeTargets,
    effectiveTargets,
    familyPolicy,
    sources,
    skippedTargets,
    hasServerConfig,
    // 位置
    info,
    myDirs,
    rootVirtual,
    memberBase,
    storageReady,
    pendingDirs,
    // 状态
    loading,
    saving,
    error,
    lastSyncedAt,
    // 动作
    restore,
    refresh,
    unlock,
    lock,
    saveConfig,
    saveTarget,
    migrateLocal,
    loadMemberDirs,
    saveMemberDirs,
    createAndAssign,
    resetLocal,
  };
});
