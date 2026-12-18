import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';
import { Ledger } from '../shared/ledger';
import type { TargetSpec } from '../shared/plan';
import {
  DEFAULT_POLICY,
  DEFAULT_CRYPTO_PREFS,
  ensureDeviceId,
  ledgerSizeBytes,
  loadCryptoPrefs,
  loadPolicy,
  loadProfile,
  loadQueue,
  loadTargets,
  saveCryptoPrefs,
  savePolicy,
  saveQueue,
  saveProfile,
  saveTargets,
  clearLedger,
  type CryptoPrefs,
  type PersistedTask,
  type SyncPolicy,
  type TargetMap,
} from '../platform/storage';
import { ledgerStorage } from '../platform/storage';
import { hasConnectionTarget, type ConnectionProfile } from '../core/linkLayer';
import { PLATFORM } from '../platform/uni-source';
import { engineInUse, randomBytes, deriveMasterKey, SALT_LEN } from '../shared/crypto';

/**
 * 本地设置与账本。
 *
 * 为什么账本放在 store 而不是 core：core 里的 Ledger 是纯逻辑类，
 * 这里负责给它注入真实的持久化后端，并对外暴露「体积 / 条数」这类派生指标。
 * 这样 core 依然不依赖 uni API，能在 Node 里被完整测到。
 */
export const useSettingsStore = defineStore('settings', () => {
  const profile = ref<ConnectionProfile | null>(null);
  const deviceId = ref('');
  const loaded = ref(false);

  // —— 本地存档的那一份（老版本一直在用的两个 key）——
  const localPolicy = ref<SyncPolicy>({ ...DEFAULT_POLICY });
  const localTargets = ref<TargetMap>({});

  // —— 服务端家庭配置派生出来的那一份（见 stores/session.ts）——
  //
  // 这两个 `family*` 都是**只读投影**，刻意不落盘：
  //   ① 家庭配置自己有缓存位（`nas.familyConfig.v1`），那才是离线时的真相；
  //   ② 把这批派生值再写进 `nas.targets.v1`，就在本地造出了**第二份真相** ——
  //      下次冷启动会先读到它、再被家庭配置覆盖，中间那几十毫秒用的是过期落点，
  //      而「用了过期落点」这件事**完全不会报错**。
  const familyManaged = ref(false);
  const familyPolicy = ref<SyncPolicy | null>(null);
  const familyTargets = ref<TargetMap>({});

  /**
   * 对外一直叫 `policy` / `targets`。
   *
   * 现有页面（album / me / index / tasks）都按这两个名字读，改成别的名字会让
   * 一次「配置上移」变成全站改动 —— 而它本来只是**同一份数据换了个来源**。
   * 名字不变、来源可换，是这次改动能收在一天里的原因。
   */
  const policy = computed<SyncPolicy>(() => familyPolicy.value ?? localPolicy.value);
  const targets = computed<TargetMap>(() => {
    if (!familyManaged.value) return localTargets.value;
    // 家庭配置里一个落点都没有（管理员还没配过）时**退回本地** ——
    // 否则升级那一瞬间所有落点会一起消失，用户以为照片丢了。
    return Object.keys(familyTargets.value).length ? familyTargets.value : localTargets.value;
  });

  // Ledger 是可变对象且条目多，用 shallowRef 避免 Vue 深度代理两万条记录
  const ledger = shallowRef<Ledger>(new Ledger(ledgerStorage()));
  const ledgerCount = ref(0);

  const platformName = computed(() => PLATFORM.name);
  const isApp = computed(() => PLATFORM.isApp);
  // 内网或公网**任一条**可用就算配对过：只有公网地址的档案（在外配的、或家里没固定 IP）
  // 也是一等公民，不能因为 lanUrl 空着就当成「还没配置」而跳过自动连接。
  const hasProfile = computed(() => Boolean(hasConnectionTarget(profile.value) && profile.value?.token));
  const ledgerBytes = computed(() => {
    // 让 ledgerBytes 依赖 ledgerCount，账本变动时才会重算
    void ledgerCount.value;
    return ledgerSizeBytes();
  });

  async function load(): Promise<void> {
    deviceId.value = ensureDeviceId();
    profile.value = loadProfile();
    localPolicy.value = loadPolicy();
    localTargets.value = loadTargets();
    cryptoPrefs.value = loadCryptoPrefs();
    const n = await ledger.value.load();
    ledgerCount.value = n;
    loaded.value = true;
  }

  function updateProfile(next: ConnectionProfile): void {
    profile.value = next;
    saveProfile(next);
  }

  /**
   * 改策略。**只改本地那一份并落盘。**
   *
   * 家庭配置托管期间（`familyManaged`）界面读到的是服务端那份，所以这里改完
   * 看不到变化 —— 这是**故意的**：有权改策略的只有主模式，副模式那几个开关
   * 会在「副模式界面重塑」里被整段移除，而不是留一个「点了没反应」的控件骗人。
   */
  function updatePolicy(patch: Partial<SyncPolicy>): void {
    localPolicy.value = { ...localPolicy.value, ...patch };
    savePolicy(localPolicy.value);
  }

  function targetOf(sourceId: string): TargetSpec | undefined {
    return targets.value[sourceId];
  }

  function setTarget(sourceId: string, spec: TargetSpec): void {
    localTargets.value = { ...localTargets.value, [sourceId]: spec };
    saveTargets(localTargets.value);
  }

  function setTargets(next: TargetMap): void {
    localTargets.value = next;
    saveTargets(next);
  }

  /**
   * 由 `stores/session.ts` 在拿到家庭配置后调用：把派生好的**绝对**落点与
   * 家庭策略装进来。传空对象 = 退回家配置托管前（`clearFamily()`）。
   */
  function applyFamily(nextTargets: TargetMap, nextPolicy: SyncPolicy): void {
    familyTargets.value = nextTargets;
    familyPolicy.value = nextPolicy;
    familyManaged.value = true;
  }

  /** 掉线/登出/配置读坏时回到本地那一份。**不删服务端任何东西** */
  function clearFamily(): void {
    familyTargets.value = {};
    familyPolicy.value = null;
    familyManaged.value = false;
  }

  /** 上传成功后由队列回调，落账本并刷新计数 */
  async function commitLedger(): Promise<void> {
    const saved = await ledger.value.save();
    if (saved) ledgerCount.value = ledger.value.size;
  }

  function refreshLedgerCount(): void {
    ledgerCount.value = ledger.value.size;
  }

  function resetLedger(): void {
    ledger.value = new Ledger(ledgerStorage());
    ledgerCount.value = 0;
    clearLedger();
  }

  // —— 队列落盘：冷启动后能接着传 ——

  function persistQueue(tasks: PersistedTask[]): void {
    saveQueue(tasks);
  }

  function restoreQueue(): PersistedTask[] {
    return loadQueue();
  }

  // —— 应用层加密 ——
  //
  // 主密钥**只活在内存里**，刻意不落盘：一旦落盘，「加密」就退化成
  // 「把钥匙和锁放在同一个抽屉里」，而用户以为自己安全了 —— 那比不加密更糟。
  // 代价是冷启动后要重输一次口令，这个代价必须明明白白写在界面上。

  const cryptoPrefs = ref<CryptoPrefs>({ ...DEFAULT_CRYPTO_PREFS });
  const masterKey = shallowRef<Uint8Array | null>(null);
  /** 只在内存里缓存口令用于重算密钥。锁屏/退出即清 */
  const password = ref('');
  const unlocking = ref(false);

  const cryptoEnabled = computed(() => cryptoPrefs.value.enabled);
  /** 有口令设置但还没解锁 —— 此时不能开始加密上传，否则会传出一半明文一半密文 */
  const cryptoLocked = computed(() => cryptoPrefs.value.enabled && !masterKey.value);
  const cryptoEngine = computed(() => {
    try {
      return engineInUse();
    } catch {
      return 'js' as const;
    }
  });

  function updateCryptoPrefs(patch: Partial<CryptoPrefs>): void {
    cryptoPrefs.value = { ...cryptoPrefs.value, ...patch };
    saveCryptoPrefs(cryptoPrefs.value);
  }

  /** 启用加密：生成盐并立即用口令派生出主密钥 */
  async function enableCrypto(pass: string, keepExt = true): Promise<void> {
    if (!pass) throw new Error('口令不能为空');
    unlocking.value = true;
    try {
      const salt = randomBytes(SALT_LEN);
      const iterations = cryptoPrefs.value.iterations || DEFAULT_CRYPTO_PREFS.iterations;
      const key = await deriveMasterKey(pass, salt, iterations);
      masterKey.value = key;
      password.value = pass;
      updateCryptoPrefs({
        enabled: true,
        salt: toBase64(salt),
        iterations,
        keepExt,
        lastUnlockedAt: Date.now(),
      });
    } finally {
      unlocking.value = false;
    }
  }

  /** 用已存在的盐解锁。口令错会派生出一个「不报错但解不开」的密钥，所以这里只做派生 */
  async function unlock(pass: string): Promise<void> {
    if (!pass) throw new Error('口令不能为空');
    const raw = fromBase64(cryptoPrefs.value.salt);
    if (raw.length !== SALT_LEN) throw new Error('本地盐已损坏，请关闭加密后重新设置口令');
    unlocking.value = true;
    try {
      masterKey.value = await deriveMasterKey(pass, raw, cryptoPrefs.value.iterations);
      password.value = pass;
      updateCryptoPrefs({ lastUnlockedAt: Date.now() });
    } finally {
      unlocking.value = false;
    }
  }

  function lock(): void {
    masterKey.value = null;
    password.value = '';
  }

  /** 关闭加密。已上传的密文不会被还原 —— 这一点界面上必须讲清楚 */
  function disableCrypto(): void {
    lock();
    updateCryptoPrefs({ enabled: false });
  }

  // —— base64 与字节的互转 ——
  //
  // 用自己实现的而非 btoa/atob：App 的 WebView 里 btoa 只接受 latin1，
  // 传进 UTF-8 字节会抛异常，而这个异常在真机上才出现。

  function toBase64(bytes: Uint8Array): string {
    const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += table[a >> 2];
      out += table[((a & 3) << 4) | (b >> 4)];
      out += i + 1 < bytes.length ? table[((b & 15) << 2) | (c >> 6)] : '=';
      out += i + 2 < bytes.length ? table[c & 63] : '=';
    }
    return out;
  }

  function fromBase64(s: string): Uint8Array {
    const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const clean = String(s ?? '').replace(/[^A-Za-z0-9+/]/g, '');
    const out: number[] = [];
    for (let i = 0; i < clean.length; i += 4) {
      const n = clean
        .slice(i, i + 4)
        .split('')
        .reduce((acc, ch) => (acc << 6) | table.indexOf(ch), 0);
      out.push((n >> 16) & 0xff);
      if (i + 2 < clean.length) out.push((n >> 8) & 0xff);
      if (i + 3 < clean.length) out.push(n & 0xff);
    }
    return Uint8Array.from(out);
  }

  /** 口令强度：给出「还能怎么改好」的具体建议，而不是一个 0~4 的分数 */
  function judgePassword(pass: string): { score: number; label: string; advice: string } {
    const s = String(pass ?? '');
    const kinds =
      (/[a-z]/.test(s) ? 1 : 0) + (/[A-Z]/.test(s) ? 1 : 0) + (/\d/.test(s) ? 1 : 0) + (/[^A-Za-z0-9]/.test(s) ? 1 : 0);
    // 长度比字符种类重要得多：PBKDF2 挡住的是暴力枚举，长度直接抬高它的成本
    if (s.length < 8) return { score: 0, label: '太短', advice: '至少 8 位。长度比花样更重要。' };
    if (s.length >= 16 && kinds >= 2) return { score: 3, label: '很强', advice: '这个长度足够，请单独记好，不要用在别处。' };
    if (s.length >= 12) return { score: 2, label: '够用', advice: '再长 4 位会更安心，或者换成一句只有你知道的话。' };
    if (kinds >= 3) return { score: 1, label: '偏弱', advice: '建议加到 12 位以上。' };
    return { score: 1, label: '偏弱', advice: '只用了一类字符，建议混入数字或符号，并加到 12 位以上。' };
  }

  /** 切后台 / 杀进程前的收口动作 */
  async function flush(): Promise<void> {
    await commitLedger();
  }

  return {
    profile,
    policy,
    targets,
    /** 本机存档的原始落点。老设备迁移（D5）要它，家庭配置派生读的是 `targets` */
    localTargets,
    localPolicy,
    /** true = 落点/策略来自服务端家庭配置，本地编辑入口应隐藏 */
    familyManaged,
    applyFamily,
    clearFamily,
    deviceId,
    loaded,
    ledger,
    ledgerCount,
    ledgerBytes,
    platformName,
    isApp,
    hasProfile,
    load,
    updateProfile,
    updatePolicy,
    targetOf,
    setTarget,
    setTargets,
    commitLedger,
    refreshLedgerCount,
    resetLedger,
    persistQueue,
    restoreQueue,
    cryptoPrefs,
    masterKey,
    password,
    unlocking,
    cryptoEnabled,
    cryptoLocked,
    cryptoEngine,
    updateCryptoPrefs,
    enableCrypto,
    unlock,
    lock,
    disableCrypto,
    judgePassword,
    flush,
  };
});
