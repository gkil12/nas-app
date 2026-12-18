import type { Contact, ContactAddress, ContactEmail, ContactPhone } from '../shared/vcard';
import { normalizePhone } from '../shared/vcard';

/**
 * 通讯录读取桥（M10）。
 *
 * ── 为什么要手写而不找个库 ──
 * 通讯录在系统里是一张**扁平的 Data 表**（Android 的 ContactsContract.Data），
 * 一个联系人有多少个电话、几个邮箱，就有多少行；姓名、组织、地址各自又是一行。
 * 直接把它摊给上层，等于把「按 contactId 折叠」这件事散到每个调用点。
 *
 * 所以这里的结构是：
 *
 *     foldContactFields()   纯逻辑：扁平行 → Contact[]      ← Node 里全测过
 *            ↑
 *     ContactBridge         接口：只要保证「吐出来的行是扁的」
 *            ↑
 *     Android / iOS 两套反射实现                        ← 只能真机验
 *
 * 折叠这一层刻意做成纯函数并导出，因为它有**三类会静默出错的**规则：
 *   · 同一个 contactId 的多行必须并进同一个联系人，漏并就变成一堆「只有电话没有名字」；
 *   · 电话类型（手机/家庭/工作/传真）要映射对，映射错了来电显示会认错；
 *   · 生日分年月日三段，缺一段就要丢弃整条（否则会生成 `BDAY:--0503` 这种半截值）。
 */

// ———————————————————————————— 可单测的纯逻辑 ————————————————————————————

/** 系统 Data 表摊平后的一行。iOS 侧同样折成这个形状，于是折叠逻辑只有一份 */
export interface RawContactField {
  /** 归属哪个联系人。Android 是 CONTACT_ID，iOS 是 CNContact.identifier */
  contactId: string;
  /** 字段类型。用 MIME 风格而不是枚举，方便加新类型时不改签名 */
  mime: string;
  /** 系统给的展示名。同一联系人的多行会重复带，取第一个非空的即可 */
  displayName?: string;
  /** 字段值。不同类型用到的键不同，见下面各 REGISTRY */
  values?: Record<string, string | number | undefined>;
}

/** Android 的 MIME 常量。写在这里而不是每处拼字符串，只有一处会拼错 */
export const ANDROID_MIME = {
  name: 'vnd.android.cursor.item/name',
  phone: 'vnd.android.cursor.item/phone_v2',
  email: 'vnd.android.cursor.item/email_v2',
  address: 'vnd.android.cursor.item/postal-address_v2',
  org: 'vnd.android.cursor.item/organization',
  note: 'vnd.android.cursor.item/note',
  event: 'vnd.android.cursor.item/event',
  /** iOS 侧用的三种，值结构与上面一致 */
  iosPhone: 'ios:phone',
  iosEmail: 'ios:email',
  iosAddress: 'ios:address',
  iosName: 'ios:name',
} as const;

/** Android Phone / Email 的类型号 → vCard 的 TYPE。数字来自 ContactsContract.CommonDataKinds */
const PHONE_TYPE_BY_CODE: Record<number, ContactPhone['type']> = {
  1: 'HOME',
  2: 'CELL',
  3: 'WORK',
  4: 'FAX',
  5: 'FAX',
  6: 'PAGER',
  7: 'OTHER',
  20: 'OTHER',
};

/**
 * Android Email 的类型号 → vCard 的 TYPE。
 * vCard 3.0 里 EMAIL 只有 HOME / WORK / INTERNET 三种（没有 OTHER），
 * 所以「其它」和「自定义」一律落到 INTERNET —— 那是 RFC 里的默认值。
 */
const EMAIL_TYPE_BY_CODE: Record<number, ContactEmail['type']> = {
  1: 'HOME',
  2: 'WORK',
  3: 'INTERNET',
  4: 'INTERNET',
};

/** 号码/邮箱类型的号码 → 名字。UI 上要显示「手机 / 工作 / 传真」，不能显示数字 */
export function phoneTypeOf(code: unknown): ContactPhone['type'] {
  const n = Number(code);
  return PHONE_TYPE_BY_CODE[n] ?? 'OTHER';
}

export function emailTypeOf(code: unknown): ContactEmail['type'] {
  const n = Number(code);
  return EMAIL_TYPE_BY_CODE[n] ?? 'INTERNET';
}

/** 把 `--05-03` / `05-03` / `1990-05-03` 这类拼成 vCard 认的 BDAY。缺年份时返回 null */
export function normalizeBirthday(value: unknown): string | null {
  const s = String(value ?? '').trim();
  if (!s) return null;
  // Android 的 Event.START_DATE 常是 `--05-03`（无年份），vCard 3.0 的 BDAY 要完整日期，
  // 半截值会让接收方解析失败或显示成 1900 年，所以宁可整条丢掉
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const pick = (v: Record<string, string | number | undefined> | undefined, ...keys: string[]): string => {
  if (!v) return '';
  for (const k of keys) {
    const raw = v[k];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') return String(raw).trim();
  }
  return '';
};

/**
 * 扁平行 → 联系人列表。
 *
 * 输出顺序按 contactId 首次出现的顺序，**不排序** —— 排序属于展示层的事，
 * 而「枚举顺序」在系统那边本来就是联系人 App 的顺序，重排一次只会让
 * 用户看到的顺序和他熟悉的不一样。
 */
export function foldContactFields(rows: readonly RawContactField[]): Contact[] {
  const byId = new Map<string, Contact>();
  const order: string[] = [];

  for (const row of rows) {
    const id = String(row.contactId ?? '').trim();
    if (!id) continue;
    let c = byId.get(id);
    if (!c) {
      c = { uid: `nas-c-${id}` };
      byId.set(id, c);
      order.push(id);
    }
    // 展示名可能在任何一行上出现（Android 会把 DISPLAY_NAME 冗余到每一行）
    if (!c.displayName && row.displayName && row.displayName.trim()) {
      c.displayName = row.displayName.trim();
    }

    switch (row.mime) {
      case ANDROID_MIME.name:
      case ANDROID_MIME.iosName: {
        const last = pick(row.values, 'FAMILY_NAME', 'familyName', 'last');
        const first = pick(row.values, 'GIVEN_NAME', 'givenName', 'first');
        const middle = pick(row.values, 'MIDDLE_NAME', 'middleName', 'middle');
        const prefix = pick(row.values, 'PREFIX', 'namePrefix');
        const suffix = pick(row.values, 'SUFFIX', 'nameSuffix');
        if (last) c.lastName = last;
        if (first) c.firstName = first;
        if (middle) c.middleName = middle;
        if (prefix) c.prefix = prefix;
        if (suffix) c.suffix = suffix;
        break;
      }
      case ANDROID_MIME.phone:
      case ANDROID_MIME.iosPhone: {
        const value = pick(row.values, 'NUMBER', 'value', 'number');
        if (!value) break;
        const arr = (c.phones ??= []);
        // 同一号码出现两次（比如联系人和某个群组各有一行）只留一条，
        // 否则 vCard 里会有两个 TEL，导入方会显示成两条电话
        if (arr.some((p) => normalizePhone(p.value) === normalizePhone(value))) break;
        arr.push({ value, type: phoneTypeOf(pick(row.values, 'TYPE', 'typeCode', 'type')) });
        break;
      }
      case ANDROID_MIME.email:
      case ANDROID_MIME.iosEmail: {
        const value = pick(row.values, 'ADDRESS', 'DATA', 'value', 'address');
        if (!value) break;
        const arr = (c.emails ??= []);
        if (arr.some((e) => e.value.toLowerCase() === value.toLowerCase())) break;
        arr.push({ value, type: emailTypeOf(pick(row.values, 'TYPE', 'typeCode', 'type')) });
        break;
      }
      case ANDROID_MIME.address:
      case ANDROID_MIME.iosAddress: {
        const addr: ContactAddress = {
          type: 'HOME',
          street: pick(row.values, 'STREET', 'street') || undefined,
          city: pick(row.values, 'CITY', 'city') || undefined,
          region: pick(row.values, 'REGION', 'state', 'region') || undefined,
          postalCode: pick(row.values, 'POSTCODE', 'postalCode', 'zip') || undefined,
          country: pick(row.values, 'COUNTRY', 'country') || undefined,
        };
        // 全空的地址行没有意义。系统偶尔会给一条只有 TYPE 的空行
        if (!addr.street && !addr.city && !addr.region && !addr.postalCode && !addr.country) break;
        (c.addresses ??= []).push(addr);
        break;
      }
      case ANDROID_MIME.org: {
        const company = pick(row.values, 'COMPANY', 'company', 'organizationName');
        const title = pick(row.values, 'TITLE', 'title', 'jobTitle');
        const dept = pick(row.values, 'DEPARTMENT', 'departmentName');
        if (company) c.org = company;
        if (title) c.title = title;
        if (dept) c.department = dept;
        break;
      }
      case ANDROID_MIME.note: {
        const note = pick(row.values, 'NOTE', 'note');
        // 多条备注用换行拼起来，而不是只留最后一条
        if (note) c.note = c.note ? `${c.note}\n${note}` : note;
        break;
      }
      case ANDROID_MIME.event: {
        // 只有「生日」类型的 Event 才当 BDAY。纪念日混进去会让对方日历多了奇怪的日程
        const type = Number(pick(row.values, 'TYPE', 'typeCode') || 0);
        if (type !== 3) break;
        const bday = normalizeBirthday(pick(row.values, 'START_DATE', 'startDate'));
        if (bday) c.birthday = bday;
        break;
      }
      default:
        break;
    }
  }

  return order.map((id) => byId.get(id) as Contact);
}

/**
 * 只有名字、没有任何联系方式的条目要不要留。
 *
 * 默认**留**：用户可能就是想备份一个「备注过的人」。但如果一家公司导出了几万条
 * 空壳（历史上同步过各种服务留下的），那这批东西只会淹没真正有用的联系人。
 * 所以给调用方一个显式开关，而不是替他决定。
 */
export function dropEmptyContacts(contacts: readonly Contact[]): Contact[] {
  return contacts.filter(
    (c) => (c.phones?.length ?? 0) > 0 || (c.emails?.length ?? 0) > 0 || (c.org ?? '') !== '',
  );
}

/** 通讯录备份的体量预估。上传前让用户知道「这大概多大」，而不是传完才发现 */
export function estimateVCardBytes(contacts: readonly Contact[]): number {
  // 每条按 320 字节估：实测一段含 2 个电话 + 1 个邮箱 + 地址的 vCard 大约在这个量级。
  // 只用于展示，宁可略微高估也不要低估。
  return contacts.length * 320;
}

// ———————————————————————————— 桥接口 ————————————————————————————

export interface ContactBridgeCapabilities {
  /** 能读通讯录 */
  read: boolean;
  /** 能读出结构化姓名（有些平台只给一个展示名） */
  structuredName: boolean;
  /** 能读出电话/邮箱/地址之外的字段（组织、备注、生日） */
  extended: boolean;
  note: string;
}

export interface ContactReadProgress {
  /** 已读条数 */
  scanned: number;
  /** 已知总数，未知时为 0 */
  total: number;
}

export interface ContactBridge {
  readonly platform: 'android' | 'ios' | 'unsupported';
  capabilities(): ContactBridgeCapabilities;
  /** 首次调用时才申请权限并初始化 */
  ensurePermission(): Promise<boolean>;
  /** 读出全部扁平行。分页由实现内部处理，上层只关心最终结果 */
  readFields(onProgress?: (p: ContactReadProgress) => void, signal?: { aborted: boolean }): Promise<RawContactField[]>;
  release(): void;
}

export function unsupportedContactBridge(note: string): ContactBridge {
  const fail = (): never => {
    throw new Error(note);
  };
  return {
    platform: 'unsupported',
    capabilities: () => ({ read: false, structuredName: false, extended: false, note }),
    ensurePermission: async () => false,
    readFields: async () => fail(),
    release: () => undefined,
  };
}

// ———————————————————————————— 反射调用的薄封装 ————————————————————————————

interface PlusAndroid {
  runtimeMainActivity(): unknown;
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
}

interface PlusIos {
  importClass(name: string): unknown;
  invoke(target: unknown, method: string, ...args: unknown[]): unknown;
  implements(name: string, methods: Record<string, (...args: never[]) => unknown>): unknown;
}

declare const plus:
  | undefined
  | {
      os: { name: string };
      android?: PlusAndroid;
      ios?: PlusIos;
    };

const runtimeOs = (): 'android' | 'ios' | 'none' => {
  if (typeof plus === 'undefined' || !plus) return 'none';
  const n = String(plus.os?.name ?? '').toLowerCase();
  if (n === 'android') return 'android';
  if (n === 'ios') return 'ios';
  return 'none';
};

// ———————————————————————————— Android：ContactsContract ————————————————————————————

function createAndroidContactBridge(): ContactBridge {
  const pa = (): PlusAndroid => {
    if (!plus?.android) throw new Error('Android 运行时不可用');
    return plus.android;
  };

  /** 一次查询取全部字段：逐个联系人再查电话/邮箱就是 N+1，几百个联系人会卡十几秒 */
  function readFields(onProgress?: (p: ContactReadProgress) => void): Promise<RawContactField[]> {
    const a = pa();
    const activity = a.runtimeMainActivity();
    const ContactsContract = a.importClass('android.provider.ContactsContract');
    const Data = a.invoke(ContactsContract, 'Data') as { CONTENT_URI: unknown };

    const projection = [
      'contact_id',
      'mimetype',
      'display_name',
      // 姓名
      'data2', // GIVEN_NAME
      'data3', // FAMILY_NAME
      'data5', // MIDDLE_NAME
      'data4', // PREFIX
      'data6', // SUFFIX
      // 电话 / 邮箱：号码在 data1，类型在 data2
      'data1',
      'data2',
      // 地址
      'data4',
      'data7',
      'data8',
      'data9',
      'data10',
      // 组织
      'data1',
      'data4',
      'data5',
      // 备注 / 事件
      'data1',
      'data2',
      'data3',
    ];

    const resolver = a.invoke(activity, 'getContentResolver');
    const cursor = a.invoke(resolver, 'query', Data.CONTENT_URI, projection, null, null, null) as {
      getCount(): number;
      moveToNext(): boolean;
      getString(idx: number): string | null;
      getColumnIndex(name: string): number;
      close(): void;
    } | null;
    if (!cursor) return Promise.resolve([]);

    const out: RawContactField[] = [];
    try {
      const n = Number(cursor.getCount());
      const cx = (name: string): string | undefined => {
        try {
          const i = Number(a.invoke(cursor, 'getColumnIndex', name));
          if (i < 0) return undefined;
          const v = a.invoke(cursor, 'getString', i);
          return v === null || v === undefined ? undefined : String(v);
        } catch {
          return undefined;
        }
      };

      for (let row = 0; row < n; row += 1) {
        if (!a.invoke(cursor, 'moveToNext')) break;
        const contactId = cx('contact_id');
        const mime = cx('mimetype');
        if (!contactId || !mime) continue;

        // 把值都收进一个对象，交给纯逻辑层去挑 —— 不同 MIME 复用同一个列名
        // （data1/data2/…），在这一层按列名语义拆开反而更容易错
        const values: Record<string, string | number | undefined> = {
          GIVEN_NAME: cx('data2'),
          FAMILY_NAME: cx('data3'),
          MIDDLE_NAME: cx('data5'),
          PREFIX: cx('data4'),
          SUFFIX: cx('data6'),
          NUMBER: cx('data1'),
          ADDRESS: cx('data1'),
          DATA: cx('data1'),
          NOTE: cx('data1'),
          START_DATE: cx('data1'),
          COMPANY: cx('data1'),
          TITLE: cx('data4'),
          DEPARTMENT: cx('data5'),
          STREET: cx('data4'),
          CITY: cx('data7'),
          REGION: cx('data8'),
          POSTCODE: cx('data9'),
          COUNTRY: cx('data10'),
          TYPE: cx('data2'),
        };
        out.push({ contactId, mime, displayName: cx('display_name'), values });

        if (row % 500 === 0) onProgress?.({ scanned: row, total: n });
      }
    } finally {
      // Cursor 不关会稳定泄漏。几万行的通讯录读两次就能把 Activity 拖垮
      try {
        a.invoke(cursor, 'close');
      } catch {
        /* ignore */
      }
    }
    onProgress?.({ scanned: out.length, total: out.length });
    return Promise.resolve(out);
  }

  return {
    platform: 'android',
    capabilities: () => ({
      read: true,
      structuredName: true,
      extended: true,
      note: '通过 ContactsContract 读取。Android 会弹一次通讯录权限，只读不写。',
    }),

    async ensurePermission(): Promise<boolean> {
      const a = pa();
      const activity = a.runtimeMainActivity();
      for (const perm of [
        'android.permission.READ_CONTACTS',
        // 少数国产 ROM 把通讯录藏在「读写联系人」这个旧权限后面
        'android.permission.WRITE_CONTACTS',
      ]) {
        try {
          const granted = a.invoke(activity, 'checkSelfPermission', perm);
          if (granted === 0) return true;
        } catch {
          /* 继续试下一个 */
        }
      }
      // 没有就申请。requestPermissions 是异步的，这里返回 true 让查询自己去撞权限错误——
      // 比在 JS 侧等回调简单，而失败时的报错也足够清楚（Permission Denial）
      try {
        a.invoke(activity, 'requestPermissions', ['android.permission.READ_CONTACTS'], 0x4e43);
      } catch {
        /* ignore */
      }
      return true;
    },

    readFields(onProgress?: (p: ContactReadProgress) => void): Promise<RawContactField[]> {
      return readFields(onProgress);
    },

    release(): void {
      /* 每次查询自带 finally 关闭 Cursor，这里没有需要常驻的引用 */
    },
  };
}

// ———————————————————————————— iOS：CNContactStore ————————————————————————————

function createIosContactBridge(): ContactBridge {
  const pi = (): PlusIos => {
    if (!plus?.ios) throw new Error('iOS 运行时不可用');
    return plus.ios;
  };

  /** 等权限回调用的。CNContactStore 的授权是异步的，必须先把 Promise 挂起来 */
  const authorization = new Map<string, (ok: boolean) => void>();
  let delegate: unknown = null;

  function requestAccess(): Promise<boolean> {
    const i = pi();
    return new Promise((resolve) => {
      try {
        const CNContactStore = i.importClass('CNContactStore');
        const store = i.invoke(i.invoke(CNContactStore, 'alloc'), 'init');
        const CNEntityTypeContacts = 0;
        if (!delegate) {
          // 必须持有引用：Objective-C 的 block 由 plus.ios 托管，
          // 局部变量回收后回调就再也不会触发，表现为「点了没反应」
          delegate = i.implements('CNContactStoreDelegate', {});
        }
        i.invoke(store, 'requestAccessForEntityType', CNEntityTypeContacts, (granted: unknown) => {
          const fn = authorization.get('pending');
          authorization.delete('pending');
          fn?.(Boolean(granted));
        });
        authorization.set('pending', resolve);
      } catch {
        resolve(false);
      }
    });
  }

  function readFields(onProgress?: (p: ContactReadProgress) => void): Promise<RawContactField[]> {
    const i = pi();
    const CNContact = i.importClass('CNContact');
    const CNContactStore = i.importClass('CNContactStore');

    const keys = [
      'CNContactGivenNameKey',
      'CNContactFamilyNameKey',
      'CNContactMiddleNameKey',
      'CNContactNamePrefixKey',
      'CNContactNameSuffixKey',
      'CNContactOrganizationNameKey',
      'CNContactDepartmentNameKey',
      'CNContactJobTitleKey',
      'CNContactNoteKey',
      'CNContactBirthdayKey',
      'CNContactPhoneNumbersKey',
      'CNContactEmailAddressesKey',
      'CNContactPostalAddressesKey',
    ]
      .map((k) => (CNContact as Record<string, unknown>)[k])
      .filter((v) => v !== undefined);

    // 全部联系人都要：fetch request 不带谓词即可，不需要构造 NSPredicate
    const store = i.invoke(i.invoke(CNContactStore, 'alloc'), 'init');
    const request = i.invoke(
      i.invoke(i.importClass('CNContactFetchRequest'), 'alloc'),
      'initWithKeysToFetch',
      keys,
    );

    const out: RawContactField[] = [];
    try {
      const ok = i.invoke(store, 'enumerateContactsWithFetchRequest', request, null, (contact: unknown) => {
        try {
          const id = String(i.invoke(contact, 'identifier'));

          const push = (
            mime: string,
            values: Record<string, string | number | undefined>,
          ): void => {
            out.push({ contactId: id, mime, values });
          };

          push(ANDROID_MIME.iosName, {
            FAMILY_NAME: str(i.invoke(contact, 'familyName')),
            GIVEN_NAME: str(i.invoke(contact, 'givenName')),
            MIDDLE_NAME: str(i.invoke(contact, 'middleName')),
            PREFIX: str(i.invoke(contact, 'namePrefix')),
            SUFFIX: str(i.invoke(contact, 'nameSuffix')),
          });

          const org = str(i.invoke(contact, 'organizationName'));
          const dept = str(i.invoke(contact, 'departmentName'));
          const title = str(i.invoke(contact, 'jobTitle'));
          if (org || dept || title) push(ANDROID_MIME.org, { COMPANY: org, DEPARTMENT: dept, TITLE: title });

          const note = str(i.invoke(contact, 'note'));
          if (note) push(ANDROID_MIME.note, { NOTE: note });

          // 生日：NSDateComponents 的年月日要分别取，缺年份就丢弃
          const bday = i.invoke(contact, 'birthday');
          if (bday) {
            const y = Number(i.invoke(bday, 'year'));
            const m = Number(i.invoke(bday, 'month'));
            const dd = Number(i.invoke(bday, 'day'));
            if (y > 0 && m > 0 && dd > 0) {
              push(ANDROID_MIME.event, {
                TYPE: 3,
                START_DATE: `${String(y).padStart(4, '0')}-${pad(m)}-${pad(dd)}`,
              });
            }
          }

          // 电话 / 邮箱 / 地址都是「带 label 的数组」，label 是 CNLabeledValue
          forEachLabeled(i, i.invoke(contact, 'phoneNumbers'), (value, label) =>
            push(ANDROID_MIME.iosPhone, { NUMBER: value, TYPE: label }),
          );
          forEachLabeled(i, i.invoke(contact, 'emailAddresses'), (value, label) =>
            push(ANDROID_MIME.iosEmail, { ADDRESS: value, TYPE: label }),
          );
          forEachLabeled(i, i.invoke(contact, 'postalAddresses'), (value, label) =>
            push(ANDROID_MIME.iosAddress, { STREET: value, TYPE: label }),
          );

          onProgress?.({ scanned: out.length, total: 0 });
        } catch {
          // 单个联系人读失败不该中断整批
        }
      });
      void ok;
    } finally {
      onProgress?.({ scanned: out.length, total: out.length });
    }
    return Promise.resolve(out);
  }

  return {
    platform: 'ios',
    capabilities: () => ({
      read: true,
      structuredName: true,
      extended: true,
      note: '通过 CNContactStore 读取。iOS 会弹一次通讯录权限，只读不写。',
    }),

    ensurePermission(): Promise<boolean> {
      return requestAccess();
    },

    readFields(onProgress?: (p: ContactReadProgress) => void): Promise<RawContactField[]> {
      return readFields(onProgress);
    },

    release(): void {
      delegate = null;
    },
  };
}

const pad = (n: number): string => String(n).padStart(2, '0');

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/**
 * 遍历 CNLabeledValue 数组。
 *
 * iOS 的电话类型给的是一个本地化标签字符串（`$!<Mobile>!$` 这种），
 * 直接塞进 vCard 的 TYPE 会让接收方看到乱码，所以要映射回标准类型。
 */
function forEachLabeled(
  i: PlusIos,
  arr: unknown,
  cb: (value: string, label: string) => void,
): void {
  if (!arr) return;
  const n = Number(i.invoke(arr, 'count'));
  for (let k = 0; k < n; k += 1) {
    const item = i.invoke(arr, 'objectAtIndex', k);
    const value = String(i.invoke(item, 'value'));
    // label 是 CNLabeledValue 的本地化字符串（`$!<Mobile>!$` 这种），
    // 有的系统版本上直接给字符串，有的给 NSString 对象，统一 String() 一次
    const labelRaw = String(i.invoke(item, 'label'));
    cb(value, iosLabelToType(labelRaw));
  }
}

/** `$!<Mobile>!$` / `_$!<Work>!$_` → `CELL` / `WORK` */
export function iosLabelToType(label: string): string {
  const s = String(label ?? '');
  if (/\bmobile\b|手机/i.test(s)) return '2';
  if (/\bhome\b|家庭/i.test(s)) return '1';
  if (/\bwork\b|工作/i.test(s)) return '3';
  if (/fax/i.test(s)) return '4';
  if (/pager/i.test(s)) return '6';
  const digits = s.replace(/[^0-9]/g, '');
  return digits || '7';
}

/** 选一个可用的桥 */
export function selectContactBridge(): ContactBridge {
  const os = runtimeOs();
  if (os === 'android') return createAndroidContactBridge();
  if (os === 'ios') return createIosContactBridge();
  return unsupportedContactBridge(
    '读通讯录需要系统级权限：Android 走 ContactsContract，iOS 走 CNContactStore。' +
      '网页版没有这个能力。',
  );
}

/** 读通讯录的完整流程：申请权限 → 读扁平行 → 折叠。上层只要 Contact[] */
export async function readContacts(
  bridge: ContactBridge,
  options: { onProgress?: (p: ContactReadProgress) => void; signal?: { aborted: boolean }; dropEmpty?: boolean } = {},
): Promise<Contact[]> {
  const granted = await bridge.ensurePermission();
  if (!granted) throw new Error('没有拿到通讯录权限。到系统设置里允许本应用读取联系人后重试。');
  const fields = await bridge.readFields(options.onProgress, options.signal);
  const contacts = foldContactFields(fields);
  return options.dropEmpty ? dropEmptyContacts(contacts) : contacts;
}
