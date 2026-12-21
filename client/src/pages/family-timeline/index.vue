<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { onHide, onShow, onUnload } from '@dcloudio/uni-app';
import AppHeader from '../../components/AppHeader.vue';
import { useSessionStore } from '../../stores/session';
import { startupGate } from '../../core/ready';
import {
  createPhotosTimelineApi, groupByDay, normalizeGroups, appendQueryValue,
  type PhotoBatchGroup, type PhotoFacet, type PhotoFacets, type PhotoFilters, type PhotoPlace,
  type PhotoSearchResult, type PhotoType, type TimelineGroupMeta, type TimelinePage, type TimelinePhoto,
} from '../../api/photosTimeline';
import { formatBytes, formatDateTime } from '../../shared/human';

type ViewKey = 'timeline' | 'groups' | 'places';
type FilterKey = 'member' | 'device' | 'album' | 'place';
const tabs: Array<{ key: ViewKey; label: string; symbol: string }> = [
  { key: 'timeline', label: '时间线', symbol: '▤' }, { key: 'groups', label: '成组', symbol: '▦' }, { key: 'places', label: '地点', symbol: '⌖' },
];
const kindTabs: Array<{ key: '' | PhotoType; label: string }> = [
  { key: '', label: '全部' }, { key: 'image', label: '照片' }, { key: 'video', label: '视频' },
];
const emptyFacets = (): PhotoFacets => ({ members: [], devices: [], albums: [], types: {}, months: [] });
const session = useSessionStore();
const view = ref<ViewKey>('timeline');
const facets = ref<PhotoFacets>(emptyFacets());
const timeline = ref<TimelinePage>({ items: [], groups: [], nextCursor: null });
const timelineLoading = ref(false);
const timelineError = ref('');
const facetsLoading = ref(false);
const facetsError = ref('');
const moreLoading = ref(false);
const moreError = ref('');
const searchLoading = ref(false);
const searchError = ref('');
const searchResults = ref<PhotoSearchResult[]>([]);
const searchEngine = ref('');
const searchedQuery = ref('');
const searchHasRun = ref(false);
const query = ref('');
const tag = ref('');
const prevQuery = ref('');

const filters = ref<PhotoFilters>({ type: '' });
const sheet = ref<FilterKey | 'date' | null>(null);
const draftFrom = ref('');
const draftTo = ref('');
const draftValue = ref('');
const expanded = ref<Record<string, boolean>>({});
const groupLoading = ref<Record<string, boolean>>({});
const groupErrors = ref<Record<string, string>>({});
const groupPages = ref<Record<string, { cursor?: string | number | null; exhausted: boolean; count: number; filter: PhotoFilters }>>({});
const currentPage = ref<TimelinePage>({ items: [], groups: [], nextCursor: null });
const currentIsError = ref(false);
const batchItems = ref<PhotoBatchGroup[]>([]);
const placeItems = ref<PhotoPlace[]>([]);
const dayView = ref<'auto' | 'timeline'>('auto');
const sheetChoices = computed<Array<{ value: string; label: string; count?: number }>>(() => {
  if (sheet.value === 'member') return facets.value.members.map((x) => ({ value: x.id, label: x.name, count: x.count }));
  if (sheet.value === 'device') return facets.value.devices.map((x) => ({ value: x.id, label: x.name, count: x.count }));
  if (sheet.value === 'album') return facets.value.albums.map((x) => ({ value: x.id, label: x.name, count: x.count }));
  if (sheet.value === 'place') return placeItems.value.map((x) => ({ value: x.name, label: x.name, count: x.count }));
  return [];
});
const sheetTitle = computed(() => sheet.value === 'member' ? '家庭成员' : sheet.value === 'device' ? '拍摄设备' : sheet.value === 'album' ? '相册' : sheet.value === 'place' ? '地点' : '日期范围');
const days = computed<Array<{ key: string; label: string; count?: number; cover?: string; items: TimelinePhoto[] }>>(() => {
  const current = currentPage.value;
  if (dayView.value === 'auto' && current.groups.length) {
    const byDay = new Map<string, TimelinePhoto[]>();
    if (current.groups.length <= 62) {
      for (const p of current.items) {
        const k = dayKey(p);
        const list = byDay.get(k);
        if (list) list.push(p); else byDay.set(k, [p]);
      }
    }
    return current.groups.map((g) => ({
      key: g.key, label: g.label || g.key, count: g.count, cover: coverUrl(g.cover),
      items: byDay.get(g.key) ?? [],
    }));
  }
  return groupByDay(current.items);
});
const activeCount = computed(() => Object.entries(filters.value).filter(([k, v]) => !['type', 'cursor', 'limit', 'group'].includes(k) && v).length + (filters.value.type ? 1 : 0));
const searchLabel = computed(() => searchEngine.value === 'pigallery2' ? 'PiGallery2 智能检索' : searchEngine.value === 'local' ? '本地索引检索' : searchEngine.value || '索引检索');
let revision = 0;
let pageVisible = true;
let stopStartup: (() => void) | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let searchRevision = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let inputFocused = false;
let lastInputAt = 0;
const PHOTO_PAGE = 60;

const errText = (e: unknown): string => e instanceof Error ? e.message : '请求未完成，请检查网络后重试';
const canLoad = (): boolean => Boolean(session.authClient);
const dayKey = (photo: TimelinePhoto): string => {
  const d = new Date(photo.takenAt ?? photo.mtime ?? 0);
  return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? 'unknown' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dayTitle = (key: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return key === 'unknown' ? '时间未记录' : key;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  return `${m[1]}年${Number(m[2])}月${Number(m[3])}日 · 星期${week}`;
};
const filterLabel = (key: FilterKey): string => {
  const value = filters.value[key];
  if (!value) return '';
  const list: PhotoFacet[] | PhotoPlace[] = key === 'member' ? facets.value.members : key === 'device' ? facets.value.devices : key === 'album' ? facets.value.albums : placeItems.value;
  return (list as Array<{ id?: string; name: string }>).find((x) => (x.id || x.name) === value)?.name || value;
};
const dateLabel = computed(() => {
  const a = filters.value.from, b = filters.value.to;
  return a && b ? `${a.replace(/-/g, '.')} – ${b.replace(/-/g, '.')}` : a ? `${a.replace(/-/g, '.')} 起` : b ? `截至 ${b.replace(/-/g, '.')}` : '';
});

function activePulse(): void {
  // 搜索框的 debounce 不应吞掉紧接着的 Enter 或一次选择。
  lastInputAt = Date.now();
  if (searchTimer) clearTimeout(searchTimer);
}
function monthLabel(key: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  return m ? `${m[1]}年${Number(m[2])}月` : key;
}
function jumpToMonth(key: string): void {
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  if (!m) return;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const last = new Date(year, month, 0).getDate();
  filters.value = { ...filters.value, from: `${key}-01`, to: `${key}-${String(last).padStart(2, '0')}` };
  void refresh(true);
}
function onInputFocus(): void { inputFocused = true; }
function onInputBlur(): void { inputFocused = false; }
function toggleTag(): void {
  const next = !tag.value;
  activePulse();
  tag.value = next ? (query.value.trim() || '旅行') : '';
  void runSearch(false);
}
function onSearchInput(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
  prevQuery.value = query.value;
  activePulse();
  if (!query.value.trim() && tag.value) { tag.value = ''; }
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { searchTimer = null; if (lastInputAt + 230 <= Date.now() && query.value.trim()) void runSearch(true, true); }, 580);
}
function onSearchKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return;
  activePulse();
  event.preventDefault();
  void runSearch(false, true);
}
function clearSearch(): void {
  activePulse();
  query.value = ''; prevQuery.value = ''; tag.value = '';
  searchResults.value = []; searchHasRun.value = false; searchError.value = ''; searchEngine.value = ''; searchedQuery.value = '';
  searchRevision++;
}

async function runSearch(silent: boolean, forceText = false): Promise<void> {
  const text = query.value.trim();
  const currentTag = tag.value.trim();
  if (!text && !currentTag) { searchError.value = '请输入关键词，或打开“旅行”标签订阅'; return; }
  // 仅输入关掉了标签而未敲入新词时，不为旧词再发一次无标签的请求。
  if (silent && !currentTag && !forceText && text === prevQuery.value && timeline.value.items.length) return;
  const mine = ++searchRevision;
  if (!silent) { searchLoading.value = true; searchError.value = ''; }
  const ready = await startupGate.wait();
  if (mine !== searchRevision) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    if (!silent) { searchLoading.value = false; searchError.value = '正在连接 NAS，请稍候…'; }
    stopStartup?.(); stopStartup = startupGate.onOpen(() => { stopStartup = null; if (mine === searchRevision) void runSearch(false); });
    return;
  }
  if (!canLoad()) {
    searchLoading.value = false;
    searchError.value = '尚未连接 NAS，完成连接后重试'; searchHasRun.value = true;
    return;
  }
  try {
    const out = await createPhotosTimelineApi(session.authClient!).aiSearch(text, currentTag || undefined, 30);
    if (mine !== searchRevision) return;
    searchLoading.value = false; searchEngine.value = out.engine; searchResults.value = out.items; searchedQuery.value = text || currentTag; searchHasRun.value = true; searchError.value = '';
  } catch (e) {
    if (mine !== searchRevision) return;
    searchLoading.value = false; searchError.value = errText(e);
  }
}

function clearFilters(): void {
  filters.value = { type: '' };
  expanded.value = {};
  groupPages.value = {};
  void refresh(true);
}
function setType(value: '' | PhotoType): void {
  if (filters.value.type === value) return;
  filters.value = { ...filters.value, type: value };
  void refresh(true);
}
function openSheet(key: FilterKey | 'date'): void {
  if (key === 'date') { draftFrom.value = filters.value.from || ''; draftTo.value = filters.value.to || ''; }
  else draftValue.value = filters.value[key] || '';
  sheet.value = key;
}
function pickSheetValue(value: string): void {
  if (sheet.value && sheet.value !== 'date') filters.value = { ...filters.value, [sheet.value]: value || undefined };
  sheet.value = null;
  void refresh(true);
}
function applyDate(): void {
  const from = draftFrom.value.trim(), to = draftTo.value.trim();
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))) { uni.showToast({ title: '请按 YYYY-MM-DD 填写日期', icon: 'none' }); return; }
  if (from && to && from > to) { uni.showToast({ title: '开始日期不能晚于结束日期', icon: 'none' }); return; }
  filters.value = { ...filters.value, from: from || undefined, to: to || undefined };
  sheet.value = null;
  void refresh(true);
}
async function refresh(resetFacets = false): Promise<void> {
  const mine = ++revision;
  timelineError.value = ''; moreError.value = ''; moreLoading.value = false;
  groupErrors.value = {};
  expanded.value = {};
  groupPages.value = {};
  currentIsError.value = false;
  dayView.value = 'auto';
  if (resetFacets) { facetsLoading.value = true; facetsError.value = ''; }
  timelineLoading.value = true;
  const currentView = view.value;
  const ready = await startupGate.wait();
  if (mine !== revision) return;
  if (ready === 'timeout' && !startupGate.isOpen) {
    timelineLoading.value = false; facetsLoading.value = false; timelineError.value = '正在连接 NAS，请稍候…';
    stopStartup = startupGate.onOpen(() => { stopStartup = null; if (mine === revision && pageVisible) void refresh(true); });
    return;
  }
  if (!canLoad()) {
    timelineLoading.value = false; facetsLoading.value = false; timelineError.value = '尚未连接 NAS，请先到“设置”完成连接'; renderUnavailable(mine);
    return;
  }
  const client = session.authClient!;
  const api = createPhotosTimelineApi(client);
  const shared: PhotoFilters = { type: filters.value.type || undefined, from: filters.value.from, to: filters.value.to, member: filters.value.member, device: filters.value.device, album: filters.value.album, place: filters.value.place };
  const task = async (): Promise<void> => {
    try {
      const [facetsRes, placesRes] = await Promise.all([
        api.facets().catch((e) => { if (mine === revision) facetsError.value = errText(e); return null; }),
        currentView === 'places'
          ? api.places().catch((e) => { if (mine === revision) timelineError.value = errText(e); return null; })
          : Promise.resolve([]),
      ]);
      if (mine !== revision) return;
      if (facetsRes) facets.value = facetsRes;
      facetsLoading.value = false;
      if (currentView === 'places') {
        placeItems.value = [];
        if (placesRes && !filters.value.place && !filters.value.type && !filters.value.from && !filters.value.to && !filters.value.member && !filters.value.device && !filters.value.album) placeItems.value = placesRes;
        else {
          try {
            const list = new Map<string, PhotoPlace>();
            let cursor: PhotoFilters['cursor'];
            let pageNo = 0, page;
            do {
              page = await api.timeline({ ...shared, cursor, limit: 100 });
              if (mine !== revision) return;
              for (const item of page.items) {
                if (!item.place) continue;
                const place = list.get(item.place) ?? { name: item.place, count: 0, items: [] };
                place.items!.push(item); place.count = place.items!.length; place.cover ??= item.thumbUrl;
                list.set(item.place, place);
              }
              cursor = page.nextCursor ?? undefined; pageNo++;
            } while (cursor && pageNo < 10);
            if (mine === revision && !placeItems.value.length) placeItems.value = [...list.values()];
            if (page.nextCursor) timelineError.value = '地点仅统计前 1,000 项，可缩小日期或成员范围';
          } catch (e) { if (mine === revision) timelineError.value = errText(e); }
        }
      } else if (!filters.value.member && !filters.value.device && !filters.value.album && !filters.value.place && !filters.value.type && !filters.value.from && !filters.value.to && currentView === 'groups') {
        try {
          const list = await api.groups(30, 50);
          if (mine === revision) batchItems.value = list;
        } catch (e) { if (mine === revision) timelineError.value = errText(e); }
      } else {
        try {
          const list = await api.timeline({ ...shared, limit: PHOTO_PAGE });
          if (mine !== revision) return;
          if (currentView === 'groups') batchItems.value = normalizeGroups({ groups: groupTimeline(list.items) }, client.baseUrl);
          else currentPage.value = list;
        } catch (e) { if (mine === revision) timelineError.value = errText(e); }
      }
    } finally {
      if (mine === revision) { timelineLoading.value = false; facetsLoading.value = false; }
    }
  };
  await task();
}

function renderUnavailable(mine: number): void {
  if (mine !== revision) return;
  currentIsError.value = true;
  facets.value = emptyFacets(); placeItems.value = []; batchItems.value = [];
  timeline.value = { items: [], groups: [], nextCursor: null };
}
function groupTimeline(items: TimelinePhoto[]): PhotoBatchGroup[] {
  const sorted = [...items].sort((a, b) => (b.takenAt ?? b.mtime ?? 0) - (a.takenAt ?? a.mtime ?? 0));
  const result: PhotoBatchGroup[] = [];
  let current: PhotoBatchGroup | null = null;
  for (const item of sorted) {
    const at = item.takenAt ?? item.mtime ?? 0;
    if (current && Math.abs((current.end ?? 0) - at) <= 30 * 60_000 && current.member === item.member && current.device === item.device) {
      current.items!.push(item); current.count++; current.end = current.start; current.start = at;
    } else {
      current = { key: `local-${at}-${item.member || ''}-${result.length}`, start: at, end: at, count: 1, member: item.member, device: item.device, cover: item.thumbUrl, items: [item] };
      result.push(current);
    }
  }
  return result;
}
async function loadMore(): Promise<void> {
  if (moreLoading.value || timelineLoading.value || view.value !== 'timeline' || !currentPage.value.nextCursor) return;
  const mine = revision;
  const cursor = currentPage.value.nextCursor;
  if (!canLoad()) return;
  moreLoading.value = true; moreError.value = '';
  try {
    const next = await createPhotosTimelineApi(session.authClient!).timeline({ ...filters.value, type: filters.value.type || undefined, cursor, limit: PHOTO_PAGE });
    if (mine !== revision) return;
    const seen = new Set(currentPage.value.items.map((x) => photoKey(x)));
    const added = next.items.filter((x) => { const key = photoKey(x); if (seen.has(key)) return false; seen.add(key); return true; });
    currentPage.value = { ...next, items: [...currentPage.value.items, ...added], nextCursor: next.nextCursor === cursor ? null : next.nextCursor, groups: next.groups.length ? [...currentPage.value.groups, ...next.groups.filter((a) => !currentPage.value.groups.some((b) => b.key === a.key))] : currentPage.value.groups };
  } catch (e) { if (mine === revision) moreError.value = errText(e); }
  finally { if (mine === revision) moreLoading.value = false; }
}
function switchView(next: ViewKey): void {
  if (view.value === next) return;
  view.value = next;
  void refresh(true);
}

function photoKey(photo: TimelinePhoto | PhotoSearchResult): string {
  return 'path' in photo && photo.path ? photo.path : 'id' in photo ? photo.id : `${photo.name}@${photo.mtime ?? 0}`;
}
function coverUrl(cover: string | TimelinePhoto | undefined): string {
  return typeof cover === 'string' ? cover : cover?.thumbUrl || cover?.url || '';
}
function previewImage(photo: TimelinePhoto | PhotoSearchResult): void {
  if (photo.type === 'video') { uni.showToast({ title: '视频请在相册中播放', icon: 'none' }); previewMedia(photo); return; }
  const url = ('thumbUrl' in photo ? photo.thumbUrl : undefined) || ('url' in photo ? photo.url : undefined) || 'mtime' in photo ? ('path' in photo ? photo.path : undefined) : undefined;
  if (!url) { uni.showToast({ title: '暂无可用预览地址', icon: 'none' }); return; }
  const urls = /^(https?:|blob:|data:|file:|\/)/i.test(url) ? [url] : [''];
  if (!urls[0]) { uni.showToast({ title: '未获取到预览地址', icon: 'none' }); return; }
  uni.previewImage({ current: url, urls: urls as string[], indicator: 'number' });
}
function previewMedia(item: TimelinePhoto | PhotoSearchResult): void {
  const original = 'url' in item ? item.url : undefined;
  const src = original || ('thumbUrl' in item ? item.thumbUrl : undefined);
  if (!src) { uni.showToast({ title: '此条结果没有原始媒体地址', icon: 'none' }); return; }
  // 没有原始 url 时退回系统打开缩略图/原链，而不是静默把视频格当成图片。
  if (item.type === 'video') {
    const base = session.authClient?.baseUrl;
    if (!/^(https?:|\/)/i.test(original || src)) { uni.showToast({ title: '视频直链不可用', icon: 'none' }); return; }
    const url = /^https?:/i.test(src) ? src : `${base || ''}${src.startsWith('/') ? '' : '/'}${src}`;
    const plus = (globalThis as { plus?: { runtime?: { openURL?: (url: string) => void } } }).plus;
    if (plus?.runtime?.openURL) plus.runtime.openURL(url);
    else if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
    else uni.setClipboardData({ data: url });
    return;
  }
  uni.previewImage({ current: src, urls: [src] });
}
function photoTime(photo: TimelinePhoto): string {
  const ts = photo.takenAt ?? photo.mtime;
  return ts ? formatDateTime(ts).slice(11) : '';
}
function previewList(items: TimelinePhoto[], photo: TimelinePhoto): void {
  if (photo.type === 'video') { previewMedia(photo); return; }
  const urls = items.filter((x) => x.type !== 'video').map((x) => x.url || x.thumbUrl).filter((x): x is string => x !== undefined && /^(https?:|blob:|data:|file:|\/)/i.test(x));
  const current = photo.url || photo.thumbUrl;
  if (!current || !urls.includes(current)) { previewMedia(photo); return; }
  uni.previewImage({ current, urls, indicator: 'number' });
}
function groupRange(group: PhotoBatchGroup): string {
  const fmt = (v: number | undefined) => (v && v > 0 ? formatDateTime(v).slice(5) : '时间未记录');
  if (!group.start && !group.end) return '拍摄时间未记录';
  if (!group.end || group.start === group.end) return fmt(group.start ?? group.end);
  const start = fmt(group.start), end = fmt(group.end);
  return start.slice(0, 5) === end.slice(0, 5) ? `${start} – ${end.slice(-5)}` : `${start} – ${end}`;
}
async function toggleGroup(group: PhotoBatchGroup): Promise<void> {
  if (expanded.value[group.key]) { expanded.value = { ...expanded.value, [group.key]: false }; return; }
  expanded.value = { ...expanded.value, [group.key]: true };
  if ((group.items ?? []).length) return;
  if (!group.start && !group.end) {
    groupErrors.value = { ...groupErrors.value, [group.key]: '此组未提供时间范围，暂不能按时间展开' }; return;
  }
  if (!canLoad()) { groupErrors.value = { ...groupErrors.value, [group.key]: '尚未连接 NAS' }; return; }
  const mine = revision;
  groupLoading.value = { ...groupLoading.value, [group.key]: true };
  groupErrors.value = { ...groupErrors.value, [group.key]: '' };
  const from = Math.floor(((group.start ?? group.end!) - 60_000) / 1000);
  const to = Math.ceil(((group.end ?? group.start!) + 60_000) / 1000);
  const api = createPhotosTimelineApi(session.authClient!);
  let cursor: string | number | null | undefined = null;
  let collected: TimelinePhoto[] = group.items ?? [];
  const filter: PhotoFilters = { from: String(from), to: String(to), member: group.member, device: group.device, type: filters.value.type || undefined, album: filters.value.album, place: filters.value.place };
  try {
    for (let pageNo = 0; pageNo < 12; pageNo++) {
      const out = await api.timeline({ ...filter, cursor: cursor ?? undefined, limit: 60 });
      if (mine !== revision) return;
      const seen = new Set(collected.map((x) => x.path || x.id));
      collected = [...collected, ...out.items.filter((x) => {
        const ts = x.takenAt ?? x.mtime ?? 0;
        return (!group.start || ts >= group.start) && (!group.end || ts <= group.end) && (!group.member || x.member === group.member) && (!group.device || x.device === group.device) && !seen.has(x.path || x.id);
      })];
      groupPages.value = { ...groupPages.value, [group.key]: { cursor: out.nextCursor, exhausted: !out.nextCursor || out.nextCursor === cursor, count: collected.length, filter } };
      if (!out.nextCursor || out.nextCursor === cursor) break;
      cursor = out.nextCursor;
    }
    group.items = collected;
    if (group.start && !group.items.length) groupErrors.value = { ...groupErrors.value, [group.key]: '当前筛选条件下没有可展开的照片' };
  } catch (e) { if (mine === revision) groupErrors.value = { ...groupErrors.value, [group.key]: errText(e) }; }
  finally { if (mine === revision) groupLoading.value = { ...groupLoading.value, [group.key]: false }; }
}
async function loadGroupMore(group: PhotoBatchGroup): Promise<void> {
  const state = groupPages.value[group.key], mine = revision;
  if (!state?.cursor || state.exhausted || groupLoading.value[group.key] || !canLoad()) return;
  groupLoading.value = { ...groupLoading.value, [group.key]: true };
  groupErrors.value = { ...groupErrors.value, [group.key]: '' };
  try {
    const out = await createPhotosTimelineApi(session.authClient!).timeline({ ...state.filter, cursor: state.cursor, limit: 60 });
    if (mine !== revision) return;
    const current = group.items ?? [], seen = new Set(current.map((x) => x.path || x.id));
    const merged = [...current, ...out.items.filter((x) => !seen.has(x.path || x.id))];
    group.items = merged;
    groupPages.value = { ...groupPages.value, [group.key]: { ...state, cursor: out.nextCursor === state.cursor ? null : out.nextCursor, exhausted: !out.nextCursor || out.nextCursor === state.cursor, count: merged.length } };
  } catch (e) { if (mine === revision) groupErrors.value = { ...groupErrors.value, [group.key]: errText(e) }; }
  finally { if (mine === revision) groupLoading.value = { ...groupLoading.value, [group.key]: false }; }
}
function togglePlace(place: PhotoPlace): void {
  const id = `place-${place.name}`;
  expanded.value = { ...expanded.value, [id]: !expanded.value[id] };
  // 若服务端提供了随地点附带的照片就留在本地展示，不重复发请求。
  if (expanded.value[id] && !(place.items?.length)) { filters.value = { ...filters.value, place: place.name }; sheet.value = null; }
}

function leave(): void {
  pageVisible = false; revision++; searchRevision++;
  stopStartup?.(); stopStartup = null;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  timelineLoading.value = false; facetsLoading.value = false; moreLoading.value = false; searchLoading.value = false;
  groupLoading.value = {};
}
onShow(() => {
  pageVisible = true;
  if (!timelineLoading.value && !timeline.value.items.length && !placeItems.value.length && !batchItems.value.length) void refresh(true);
});
onHide(leave); onUnload(leave);
</script>

<template>
  <view class="page timeline-page">
    <view class="body timeline-body">
      <AppHeader title="家庭时间线" subtitle="一家人的照片，按时间慢慢看" back />
      <view class="search-wrap">
        <view class="search-box" :class="{ focused: inputFocused }">
          <text class="search-symbol" aria-hidden="true">⌕</text>
          <input class="search-input" type="text" :value="query" placeholder="搜索照片，例如：海边、生日…" confirm-type="search" maxlength="100" aria-label="搜索全家照片" @input="onSearchInput" @focus="onInputFocus" @blur="onInputBlur" @confirm="onSearchKey" />
          <view v-if="query" class="clear-search" role="button" aria-label="清空搜索" @tap="clearSearch">×</view>
          <view class="tag-toggle" :class="{ on: !!tag }" role="button" :aria-pressed="!!tag" aria-label="旅行标签" @tap="toggleTag">#旅行</view>
        </view>
        <view class="search-meta">
          <text v-if="searchLoading" role="status">正在查找相似瞬间…</text>
          <text v-else-if="searchError" class="search-err" role="alert">{{ searchError }}</text>
          <text v-else-if="searchHasRun">{{ searchEngine === 'pigallery2' ? '已用智能检索' : '按本地索引检索' }}，也可以在下方按条件筛选</text>
          <text v-else>搜关键词或 #旅行，筛选条件在下方生效</text>
        </view>
      </view>

      <view class="seg view-tabs" role="tablist" aria-label="照片浏览方式">
        <view v-for="t in tabs" :key="t.key" class="item" :class="{ on: view === t.key }" role="tab" :aria-selected="view === t.key" @tap="switchView(t.key)"><text class="tab-mark" aria-hidden="true">{{ t.symbol }}</text>{{ t.label }}</view>
      </view>

      <scroll-view v-if="facets.months.length" class="month-jump" scroll-x aria-label="按月份跳转">
        <text class="month-jump-label">跳到月份</text>
        <view v-for="m in facets.months" :key="m.key" class="month-chip" :class="{ on: filters.from === `${m.key}-01` }" role="button" :aria-label="`跳到 ${monthLabel(m.key)}`" @tap="jumpToMonth(m.key)">{{ monthLabel(m.key) }}<text v-if="m.count !== undefined" class="month-count">{{ m.count }}</text></view>
      </scroll-view>

      <view class="filters card">
        <view class="type-row" role="tablist" aria-label="媒体类型">
          <view v-for="t in kindTabs" :key="t.key || 'all'" class="type-pick" :class="{ on: (filters.type || '') === t.key }" role="tab" :aria-selected="(filters.type || '') === t.key" @tap="setType(t.key)">{{ t.label }}<text v-if="t.key" class="type-count">{{ t.key === 'image' ? (facets.types.image ?? '—') : (facets.types.video ?? '—') }}</text></view>
          <view class="filter-reset" :class="{ muted: !activeCount }" role="button" :aria-disabled="!activeCount" @tap="clearFilters">重置</view>
        </view>
        <view class="filter-chips">
          <view v-for="key in (['member', 'device', 'album', 'place'] as FilterKey[])" :key="key" class="filter-pick" :class="{ on: !!filters[key] }" role="button" :aria-label="`筛选${key === 'member' ? '成员' : key === 'device' ? '设备' : key === 'album' ? '相册' : '地点'}，当前${filterLabel(key) || '全部'}`" @tap="openSheet(key)">
            <text>{{ filterLabel(key) || (key === 'member' ? '成员' : key === 'device' ? '设备' : key === 'album' ? '相册' : '地点') }}</text><text class="pick-chevron" aria-hidden="true">⌄</text>
          </view>
          <view class="filter-pick date-pick" :class="{ on: !!(filters.from || filters.to) }" role="button" aria-label="筛选日期范围" @tap="openSheet('date')"><text>{{ dateLabel || '日期' }}</text><text class="pick-chevron" aria-hidden="true">⌄</text></view>
        </view>
        <view v-if="facetsLoading" class="filter-note" role="status">正在更新筛选选项…</view>
        <view v-else-if="facetsError" class="filter-note error-note"><text>筛选项未更新：{{ facetsError }}</text><text class="link" role="button" @tap="refresh(true)">重试</text></view>
        <view v-else-if="activeCount" class="filter-note"><text>已选 {{ activeCount }} 项条件</text><text class="link" role="button" @tap="clearFilters">清除全部</text></view>
      </view>

      <!-- 搜索结果 -->
      <view v-if="searchLoading || searchError || searchHasRun" class="card search-results" aria-label="搜索结果">
        <view class="result-head">
          <view><text class="result-title">搜索{{ searchedQuery ? `“${searchedQuery}”` : '' }}</text><text v-if="tag" class="result-tag">#旅行</text></view>
          <text v-if="searchHasRun && !searchError" class="engine-badge" :class="searchEngine === 'pigallery2' ? 'engine-ai' : 'engine-local'">{{ searchLabel }}</text>
        </view>
        <view v-if="searchLoading" class="inline-status" role="status"><view class="spinner small" />正在查找，请稍候…</view>
        <view v-else-if="searchError" class="inline-error" role="alert"><text>{{ searchError }}</text><text role="button" class="link" @tap="runSearch(false, true)">重试搜索</text></view>
        <view v-else-if="!searchResults.length" class="empty-box"><text>没有找到匹配的照片</text><text class="empty-detail">换一个关键词，或关闭 #旅行 标签再试</text></view>
        <view v-else class="result-grid">
          <view v-for="(item, idx) in searchResults" :key="`${photoKey(item)}-${idx}`" class="media-tile result-tile" role="button" :aria-label="`预览${item.name}`" @tap="previewMedia(item)">
            <image v-if="item.thumbUrl" class="media-image" :src="item.thumbUrl" mode="aspectFill" lazy-load />
            <view v-else class="media-fallback" aria-hidden="true">▧</view>
            <text v-if="item.type === 'video'" class="video-pill" aria-label="视频">▶</text>
          </view>
        </view>
      </view>

      <!-- 时间线 -->
      <template v-if="view === 'timeline'">
        <view v-if="timelineError && !currentPage.items.length && !timelineLoading" class="card state-box" role="alert"><text class="state-title">照片暂时没加载出来</text><text class="state-detail">{{ timelineError }}</text><view v-if="!currentIsError" class="btn primary retry-btn" role="button" tabindex="0" @tap="refresh(true)">重新加载</view></view>
        <view v-else-if="timelineLoading && !currentPage.items.length && !timelineError" class="card state-box" role="status"><view class="spinner" /><text class="state-title">正在翻开家庭相册…</text><text class="state-detail">正在整理照片和视频</text></view>
        <view v-else-if="currentIsError && !currentPage.items.length" class="card state-box" role="alert"><text class="state-title">还没有连接 NAS</text><text class="state-detail">请在“我的”页完成连接后回到这里重试。</text></view>
        <view v-else class="timeline-list" :class="{ dimmed: timelineLoading }">
          <view v-if="timelineError" class="inline-banner" role="alert"><text>{{ timelineError }}</text><text class="link" role="button" @tap="refresh(true)">重试</text></view>
          <view v-if="currentPage.items.length && activeCount" class="result-count">筛选结果 <text class="count-value">{{ currentPage.total ?? currentPage.items.length }}</text> 项<text v-if="currentPage.total && currentPage.items.length < currentPage.total"> · 已加载 {{ currentPage.items.length }}</text></view>
          <view v-for="day in days" :key="day.key" class="day-section">
            <view class="day-head"><text class="day-title">{{ dayTitle(day.key) }}</text><text v-if="day.count !== undefined || day.items.length" class="day-count">{{ day.count ?? day.items.length }} 项</text></view>
            <view v-if="!day.items.length && dayView === 'auto' && currentPage.groups.length" class="group-cover-hint"><image v-if="day.cover" class="day-cover" :src="day.cover" mode="aspectFill" /><text>这天的缩略图暂未返回。</text><text class="link" role="button" @tap="dayView = 'timeline'">按拍摄日期整理</text></view>
            <view v-else class="photo-grid">
              <view v-for="(photo, i) in day.items" :key="`${photo.id}-${i}`" class="media-tile" :class="photo.type" role="button" :aria-label="`${photo.type === 'video' ? '播放' : '预览'} ${photo.name}${photoTime(photo) ? '，' + photoTime(photo) : ''}`" @tap="previewList(day.items, photo)">
                <image v-if="photo.thumbUrl" class="media-image" :src="photo.thumbUrl" mode="aspectFill" lazy-load />
                <view v-else class="media-fallback"><text class="fallback-mark" aria-hidden="true">{{ photo.type === 'video' ? '▶' : '▧' }}</text><text class="fallback-name">{{ photo.name }}</text></view>
                <text v-if="photo.type === 'video'" class="video-pill" aria-label="视频">▶</text>
                <text v-else-if="photoTime(photo)" class="time-overlay">{{ photoTime(photo) }}</text>
                <view v-if="photo.member || photo.album" class="tile-caption" aria-hidden="true"><text>{{ photo.album || photo.member }}</text></view>
              </view>
            </view>
          </view>
          <view v-if="!currentPage.items.length && !timelineLoading" class="card state-box empty-card">
            <view class="empty-art" aria-hidden="true">◌</view>
            <text class="state-title">{{ activeCount ? '没有符合这些条件的照片' : '相册里还没有照片' }}</text>
            <text class="state-detail">{{ activeCount ? '试试放宽日期、成员或地点条件。' : '备份照片后，会按拍摄时间出现在这里。' }}</text>
            <view v-if="activeCount" class="btn ghost retry-btn" role="button" tabindex="0" @tap="clearFilters">清除筛选</view>
          </view>
          <view v-if="currentPage.items.length" class="pager">
            <view v-if="moreError" class="inline-error" role="alert"><text>加载更多失败：{{ moreError }}</text><text role="button" class="link" @tap="loadMore">再试一次</text></view>
            <view v-else-if="moreLoading" class="pager-hint" role="status"><view class="spinner small" />正在加载更多照片…</view>
            <view v-else-if="currentPage.nextCursor" class="btn ghost more-btn" role="button" tabindex="0" @tap="loadMore">加载更多照片</view>
            <text v-else class="pager-hint">{{ currentPage.total && currentPage.items.length < currentPage.total ? `已加载 ${currentPage.items.length} / ${currentPage.total} 项` : '已经到最底部了' }}</text>
          </view>
        </view>
      </template>

      <!-- 成组 -->
      <template v-else-if="view === 'groups'">
        <view v-if="(timelineLoading || timelineError) && !batchItems.length" class="card state-box" :role="timelineError ? 'alert' : 'status'"><view v-if="!timelineError" class="spinner" /><text class="state-title">{{ timelineError ? '暂时无法读取照片分组' : '正在识别同批照片…' }}</text><text class="state-detail">{{ timelineError || '把相近时间、同一拍摄设备的瞬间收在一起' }}</text><view v-if="timelineError && !currentIsError" class="btn primary retry-btn" role="button" tabindex="0" @tap="refresh(true)">重试</view></view>
        <view v-else class="batch-list">
          <view v-if="timelineError" class="inline-banner" role="alert"><text>{{ timelineError }}</text><text class="link" role="button" @tap="refresh(true)">重试</text></view>
          <view v-if="activeCount" class="result-count">当前筛选条件 · 按相近时间整理<text v-if="timelineLoading" class="pager-hint">　正在更新…</text></view>
          <view v-if="timelineLoading" class="day-count">正在更新分组…</view>
          <view v-for="group in batchItems" :key="group.key" class="card batch-card" :aria-expanded="!!expanded[group.key]">
            <view class="batch-top" role="button" :aria-label="`${expanded[group.key] ? '收起' : '展开'} ${group.count} 项成组照片`" @tap="toggleGroup(group)">
              <view class="batch-cover">
                <image v-if="coverUrl(group.cover)" class="media-image" :src="coverUrl(group.cover)" mode="aspectFill" lazy-load />
                <view v-else class="media-fallback"><text aria-hidden="true">▦</text></view>
                <text class="count-pill">{{ group.count }} 项</text>
              </view>
              <view class="batch-copy"><text class="batch-range">{{ groupRange(group) }}</text><text class="batch-sub">{{ [group.member, group.device].filter(Boolean).join(' · ') || '同一拍摄时段' }}</text><view v-if="group.items?.length" class="batch-preview"><image v-for="(thumb, i) in group.items.slice(0, 3)" :key="`${thumb.id}-${i}`" :src="thumb.thumbUrl || thumb.url || ''" mode="aspectFill" /><text v-if="group.count > 3" class="more-count">+{{ group.count - 3 }}</text></view></view>
              <view class="chevron" :class="{ open: expanded[group.key] }" aria-hidden="true" />
            </view>
            <view v-if="expanded[group.key]" class="batch-detail">
              <view v-if="groupLoading[group.key] && !group.items?.length" class="inline-status" role="status"><view class="spinner small" />正在整理这组照片…</view>
              <view v-else-if="groupErrors[group.key]" class="inline-error" role="alert"><text>{{ groupErrors[group.key] }}</text></view>
              <view v-else-if="group.items?.length" class="photo-grid batch-grid">
                <view v-for="(photo, i) in group.items" :key="`${photo.id}-${i}`" class="media-tile" role="button" :aria-label="`${photo.type === 'video' ? '播放' : '预览'} ${photo.name}`" @tap="previewList(group.items!, photo)">
                  <image v-if="photo.thumbUrl" class="media-image" :src="photo.thumbUrl" mode="aspectFill" lazy-load />
                  <view v-else class="media-fallback"><text aria-hidden="true">{{ photo.type === 'video' ? '▶' : '▧' }}</text></view>
                  <text v-if="photo.type === 'video'" class="video-pill" aria-label="视频">▶</text>
                </view>
              </view>
              <text v-if="groupLoading[group.key] && group.items?.length" class="group-more-status" role="status">正在加载…</text>
              <view v-if="groupPages[group.key]?.cursor && !groupPages[group.key]?.exhausted" class="group-more" role="button" @tap="loadGroupMore(group)">加载这一组的更多照片</view>
              <text v-else-if="group.count > (group.items?.length ?? 0) && !groupErrors[group.key]" class="group-more-status">当前按时间范围读取到 {{ group.items?.length }} 项，共 {{ group.count }} 项</text>
            </view>
          </view>
          <view v-if="!batchItems.length && !timelineLoading && !timelineError && !currentIsError" class="card state-box empty-card"><view class="empty-art" aria-hidden="true">◫</view><text class="state-title">{{ activeCount ? '筛选条件下没有成批照片' : '还没有能成批展示的照片' }}</text><text class="state-detail">{{ activeCount ? '同一时段、同一设备拍的多张照片会成组；试试放宽筛选条件。' : '同一时段、同一设备拍摄的照片会出现在这里。' }}</text><view v-if="activeCount" class="btn ghost retry-btn" role="button" tabindex="0" @tap="clearFilters">清除筛选</view></view>
        </view>
      </template>

      <!-- 地点 -->
      <template v-else>
        <view v-if="(timelineLoading || timelineError) && !placeItems.length" class="card state-box" :role="timelineError ? 'alert' : 'status'"><view v-if="!timelineError" class="spinner" /><text class="state-title">{{ timelineError ? '暂时无法读取拍摄地点' : '正在寻找拍摄地点…' }}</text><text v-if="timelineError" class="state-detail">{{ timelineError }}</text><view v-if="timelineError && !currentIsError" class="btn primary retry-btn" role="button" tabindex="0" @tap="refresh(true)">重试</view></view>
        <view v-else class="place-list">
          <view v-if="timelineError" class="inline-banner" role="alert"><text>{{ timelineError }}</text><text class="link" role="button" @tap="refresh(true)">重试</text></view>
          <view v-if="timelineLoading" class="day-count">正在更新地点…</view>
          <view v-for="place in placeItems" :key="place.name" class="card place-card">
            <view class="place-cover">
              <image v-if="coverUrl(place.cover)" class="media-image" :src="coverUrl(place.cover)" mode="aspectFill" lazy-load />
              <view v-else class="place-fallback" aria-hidden="true">⌖</view>
              <view class="place-copy"><text class="place-name">{{ place.name }}</text><text class="place-count">{{ place.count }} 项 · 点击{{ expanded['place-' + place.name] ? '收起' : '展开' }}照片</text></view>
              <view class="place-expand" role="button" :aria-label="`查看${place.name}的照片`" @tap="togglePlace(place)"><view class="chevron" :class="{ open: expanded['place-' + place.name] }" aria-hidden="true" /></view>
            </view>
            <view v-if="expanded['place-' + place.name]" class="place-detail">
              <view v-if="place.items?.length" class="photo-grid batch-grid"><view v-for="(photo, i) in place.items.slice(0, 24)" :key="`${photo.id}-${i}`" class="media-tile" role="button" :aria-label="`预览 ${photo.name}`" @tap="previewList(place.items!, photo)"><image v-if="photo.thumbUrl" class="media-image" :src="photo.thumbUrl" mode="aspectFill" lazy-load /><view v-else class="media-fallback"><text aria-hidden="true">{{ photo.type === 'video' ? '▶' : '▧' }}</text></view><text v-if="photo.type === 'video'" class="video-pill" aria-label="视频">▶</text></view></view>
              <view v-else class="place-hint"><text>{{ filters.place === place.name ? '已在上方选择此地点，时间线的照片会随下方分页加载。' : '这个地点暂未附带照片缩略图，请选择该地点后在时间线中查看。' }}</text></view>
            </view>
          </view>
          <view v-if="!placeItems.length && !timelineLoading && !timelineError && !currentIsError" class="card state-box empty-card"><view class="empty-art" aria-hidden="true">⌖</view><text class="state-title">{{ activeCount ? '这些条件下没有记录了地点的照片' : '还没有记录拍摄地点' }}</text><text class="state-detail">{{ activeCount ? '调整日期或成员，再查看地点线索。' : '带有位置信息的照片会按地点出现在这里。' }}</text><view v-if="activeCount" class="btn ghost retry-btn" role="button" tabindex="0" @tap="clearFilters">清除筛选</view></view>
        </view>
      </template>
    </view>

    <!-- 仿照设置页底抽屉：所有选择面积 >= 44px -->
    <view v-if="sheet" class="sheet-mask" @tap="sheet = null">
      <view class="sheet-panel" role="dialog" aria-modal="true" :aria-label="sheetTitle" @tap.stop>
        <view class="sheet-handle" />
        <view class="sheet-header"><text class="sheet-title">{{ sheetTitle }}</text><text class="sheet-close" role="button" aria-label="关闭筛选" @tap="sheet = null">完成</text></view>
        <template v-if="sheet === 'date'">
          <view class="date-form"><label class="date-label">开始日期<input class="date-input" type="date" :value="draftFrom" @input="(e: any) => draftFrom = e.detail?.value ?? e.target?.value ?? ''" /></label><text class="date-dash">至</text><label class="date-label">结束日期<input class="date-input" type="date" :value="draftTo" @input="(e: any) => draftTo = e.detail?.value ?? e.target?.value ?? ''" /></label></view>
          <view class="date-quick"><view class="quick-pill" role="button" @tap="draftFrom = ''; draftTo = ''">不限日期</view><view class="quick-pill" role="button" @tap="draftFrom = new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0') + '-01'; draftTo = ''">本月起</view></view>
          <view class="sheet-actions"><view class="btn ghost sheet-btn" role="button" @tap="sheet = null">取消</view><view class="btn primary sheet-btn" role="button" @tap="applyDate">应用日期</view></view>
        </template>
        <scroll-view v-else scroll-y class="choice-list">
          <view class="choice-row" :class="{ on: !filters[sheet as FilterKey] }" role="button" @tap="pickSheetValue('')"><text>全部</text><text v-if="!filters[sheet as FilterKey]" class="check" aria-label="已选">✓</text></view>
          <view v-for="choice in sheetChoices" :key="choice.value" class="choice-row" :class="{ on: filters[sheet as FilterKey] === choice.value }" role="button" @tap="pickSheetValue(choice.value)"><text class="choice-label">{{ choice.label }}</text><text v-if="choice.count !== undefined" class="choice-count">{{ choice.count }}</text><text v-if="filters[sheet as FilterKey] === choice.value" class="check" aria-label="已选">✓</text></view>
          <view v-if="!sheetChoices.length" class="choice-empty">{{ sheet === 'place' ? '暂无可选地点' : '暂无可选项，请稍后刷新' }}</view>
        </scroll-view>
      </view>
    </view>
  </view>
</template>

<style scoped>
.timeline-body { padding-top: 0; padding-bottom: calc(34px + var(--safe-b)); }
.search-wrap { margin: 0 0 13px; }
.search-box { display: flex; align-items: center; gap: 8px; padding: 6px 7px 6px 12px; border: 1px solid var(--line); border-radius: 18px; background: var(--paper); box-shadow: var(--sh-1); transition: border-color var(--dur-2) var(--ease-out); }
.search-box.focused { border-color: var(--primary-line); }
.search-symbol { flex: none; color: var(--muted); font-size: 24px; line-height: 1; }
.search-input { flex: 1; min-width: 0; height: 38px; font-size: 14px; color: var(--text); line-height: 38px; background: transparent; }
.clear-search { display: grid; place-items: center; flex: none; width: 28px; height: 38px; color: var(--muted); font-size: 21px; }
.tag-toggle { display: flex; align-items: center; justify-content: center; flex: none; height: 36px; padding: 0 10px; border-radius: 12px; color: var(--primary-dark); background: var(--primary-soft); font-size: 12px; font-weight: 600; }
.tag-toggle.on { background: var(--cta-bg); color: var(--cta-fg); }
.search-meta { margin: 7px 3px 0; color: var(--muted); font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.search-err { color: var(--danger); }
.view-tabs { margin-bottom: 12px; }
.view-tabs .item { gap: 6px; min-height: 42px; flex: 1; font-size: 14px; }
.tab-mark { font-size: 15px; }
.filters { padding: 11px 10px 12px; border-radius: 18px; }
.type-row { display: flex; align-items: center; gap: 4px; }
.type-pick { display: flex; align-items: center; justify-content: center; gap: 5px; flex: 1; min-height: 35px; min-width: 0; color: var(--sub); font-size: 13px; border-radius: 10px; }
.type-pick.on { background: var(--primary-soft); color: var(--primary-dark); font-weight: 700; }
.type-count { font-size: 11px; font-weight: 500; opacity: .8; font-variant-numeric: tabular-nums; }
.filter-reset { flex: none; padding: 8px 6px 8px 9px; font-size: 12px; color: var(--primary-dark); }
.filter-reset.muted { color: var(--muted); opacity: .65; }
.filter-chips { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 10px; padding-top: 11px; border-top: 1px solid var(--line); }
.filter-pick { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 34px; max-width: 100%; padding: 0 10px; box-sizing: border-box; border-radius: 11px; border: 1px solid var(--line); background: var(--tint); color: var(--sub); font-size: 12px; line-height: 1.3; }
.filter-pick > text:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.filter-pick.on { background: var(--primary-soft); border-color: var(--primary-line); color: var(--primary-dark); font-weight: 600; }
.pick-chevron { flex: none; font-size: 14px; opacity: .7; }
.filter-note { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 3px 8px; margin-top: 8px; font-size: 12px; color: var(--muted); line-height: 1.55; overflow-wrap: anywhere; }
.error-note { color: var(--danger); }
.link { flex: none; padding: 6px 5px; min-height: 28px; display: inline-flex; align-items: center; color: var(--primary-dark); font-size: 12px; font-weight: 650; cursor: pointer; }
.search-results { margin-top: 12px; padding: 13px 12px 12px; }
.result-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.result-title { font-size: 14px; font-weight: 700; overflow-wrap: anywhere; }
.result-tag { margin-left: 7px; font-size: 12px; color: var(--primary-dark); }
.engine-badge { flex: none; padding: 4px 8px; border-radius: 8px; font-size: 11px; font-weight: 600; line-height: 1.3; }
.engine-ai { background: var(--primary-soft); color: var(--primary-dark); }
.engine-local { background: var(--soft); color: var(--sub); }
.result-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
.result-tile { aspect-ratio: 1.1 / 1 !important; border-radius: 10px; }
.media-tile { position: relative; width: 100%; aspect-ratio: 1 / 0.96; overflow: hidden; border-radius: 10px; background: var(--soft); cursor: pointer; isolation: isolate; }
.media-tile.result-tile { aspect-ratio: 1 / 1; }
.media-image { display: block; width: 100%; height: 100%; background: var(--soft); }
.media-tile .media-image { position: absolute; inset: 0; z-index: 0; }
.media-fallback { display: flex; align-items: stretch; justify-content: center; flex-direction: column; width: 100%; height: 100%; box-sizing: border-box; color: var(--muted); background: linear-gradient(140deg, var(--soft), var(--tint)); }
.media-fallback > text:first-child { font-size: 23px; }
.media-fallback .fallback-mark { text-align: center; }
.media-fallback .fallback-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 13px 6px 0; text-align: center; font-size: 10px; line-height: 1.3; }
.media-tile .media-fallback { align-items: center; }
.media-tile .fallback-name { max-width: 100%; }
.video-pill { position: absolute; top: 6px; right: 6px; display: grid; place-items: center; z-index: 1; min-width: 23px; height: 23px; padding: 0 3px; box-sizing: border-box; border-radius: 50%; background: rgba(18, 23, 38, .64); color: #fff; font-size: 10px; line-height: 1; border: 1px solid rgba(255, 255, 255, .28); }
.time-overlay { position: absolute; right: 5px; bottom: 5px; z-index: 1; padding: 2px 5px; border-radius: 6px; color: #fff; background: rgba(16, 21, 36, .56); font-size: 10px; line-height: 1.3; font-variant-numeric: tabular-nums; }
.tile-caption { position: absolute; left: 0; right: 0; bottom: 0; z-index: 1; display: none; padding: 12px 6px 5px; color: #fff; font-size: 10px; line-height: 1.3; background: linear-gradient(transparent, rgba(13, 18, 36, .58)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; }
.media-tile:not(.video) .time-overlay + .tile-caption { display: none; }
.media-tile:not(.has-time) .tile-caption { display: block; }
.timeline-list, .batch-list, .place-list { transition: opacity var(--dur-2); }
.month-jump { display: flex; align-items: center; white-space: nowrap; gap: 10rpx; margin: 8rpx 0 12rpx; }
.month-jump-label { flex: none; font-size: 24rpx; color: var(--muted, #667); padding-right: 6rpx; }
.month-chip { display: inline-flex; align-items: center; gap: 6rpx; flex: none; padding: 10rpx 20rpx; border-radius: 999rpx; border: 1px solid rgba(120, 120, 120, 0.25); font-size: 24rpx; }
.month-chip.on { font-weight: 700; border-color: var(--accent, #3366cc); }
.month-count { font-size: 20rpx; opacity: 0.65; }
.dimmed { opacity: .56; pointer-events: none; }
.result-count { margin: 13px 3px 0; font-size: 12px; color: var(--muted); }
.count-value { color: var(--primary-dark); font-weight: 700; font-variant-numeric: tabular-nums; }
.day-section { margin-top: 17px; }
.day-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; margin: 0 3px 9px; }
.day-title { font-size: 14px; font-weight: 750; letter-spacing: -.1px; color: var(--text); }
.day-count { flex: none; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.photo-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.group-cover-hint { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: var(--r-md); background: var(--paper); border: 1px solid var(--line); font-size: 12px; color: var(--muted); }
.day-cover { flex: none; width: 54px; height: 54px; border-radius: 8px; }
.state-box { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; min-height: 150px; margin-top: 18px; padding: 25px 20px; box-sizing: border-box; text-align: center; }
.empty-card { margin-top: 17px; }
.empty-art { display: grid; place-items: center; width: 48px; height: 48px; border-radius: 17px; background: var(--primary-soft); color: var(--primary-dark); font-size: 32px; line-height: 1; }
.state-title { font-size: 15px; font-weight: 700; line-height: 1.45; color: var(--text); }
.state-detail { max-width: 32em; color: var(--muted); font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.retry-btn { min-width: 132px; padding: 10px 22px; margin-top: 6px; font-size: 14px; box-sizing: border-box; }
.spinner { width: 24px; height: 24px; flex: none; border-radius: 50%; border: 3px solid var(--track); border-top-color: var(--primary); animation: spin .85s linear infinite; }
.spinner.small { width: 14px; height: 14px; border-width: 2px; }
@keyframes spin { to { transform: rotate(360deg); } }
.inline-status { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 7px; padding: 10px 4px; font-size: 12px; color: var(--muted); }
.inline-error { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 1px 4px; padding: 10px 12px; border-radius: var(--r-md); background: var(--danger-soft); color: var(--danger); font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.inline-error .link { color: inherit; text-decoration: underline; }
.inline-banner { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 3px 8px; margin: 12px 0; padding: 10px 12px; background: var(--danger-soft); color: var(--danger); border-radius: var(--r-md); font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }
.inline-banner .link { color: inherit; }
.empty-box { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 20px 10px 15px; color: var(--sub); font-size: 13px; text-align: center; }
.empty-detail { color: var(--muted); font-size: 12px; line-height: 1.6; }
.pager { display: flex; flex-direction: column; align-items: center; gap: 4px; margin-top: 18px; min-height: 38px; }
.pager-hint { display: flex; align-items: center; justify-content: center; gap: 7px; min-height: 30px; font-size: 12px; color: var(--muted); }
.more-btn { align-self: stretch; min-height: 44px; display: flex; align-items: center; justify-content: center; margin: 0; padding: 0 18px; box-sizing: border-box; font-size: 13px; }
.batch-card { margin-top: 12px; overflow: hidden; border-radius: 18px; }
.batch-top { display: flex; align-items: center; gap: 11px; padding: 11px; min-height: 96px; box-sizing: border-box; cursor: pointer; }
.batch-cover { flex: none; width: 98px; height: 84px; border-radius: 13px; position: relative; overflow: hidden; background: var(--soft); }
.batch-cover .media-fallback { font-size: 28px; }
.batch-cover .media-image, .batch-cover .media-fallback { position: absolute; inset: 0; width: 100%; height: 100%; }
.count-pill { position: absolute; bottom: 5px; left: 5px; padding: 2px 6px; border-radius: 6px; background: rgba(19, 23, 42, .7); color: #fff; font-size: 10px; line-height: 1.4; font-weight: 600; }
.batch-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.batch-range { font-size: 14px; font-weight: 700; line-height: 1.45; color: var(--text); overflow-wrap: anywhere; }
.batch-sub { font-size: 12px; line-height: 1.45; color: var(--muted); overflow-wrap: anywhere; }
.batch-preview { display: flex; align-items: center; gap: 4px; margin-top: 3px; }
.batch-preview image { display: block; width: 28px; height: 24px; border-radius: 6px; background: var(--soft); }
.more-count { color: var(--muted); font-size: 11px; }
.chevron { flex: none; width: 8px; height: 8px; margin-right: 5px; border: solid var(--muted); border-width: 1.7px 1.7px 0 0; transform: rotate(45deg); transition: transform var(--dur-2) var(--ease-out); }
.chevron.open { transform: rotate(135deg); margin-top: -4px; }
.batch-detail { border-top: 1px solid var(--line); padding: 10px 11px 12px; }
.batch-grid { gap: 5px; }
.group-more { display: flex; align-items: center; justify-content: center; min-height: 42px; margin-top: 8px; border-radius: 12px; color: var(--primary-dark); background: var(--primary-soft); font-size: 12px; font-weight: 600; cursor: pointer; }
.group-more-status { display: block; padding: 9px 4px 2px; text-align: center; font-size: 12px; color: var(--muted); line-height: 1.5; }
.place-card { margin-top: 12px; overflow: hidden; border-radius: 18px; }
.place-cover { position: relative; display: flex; align-items: center; gap: 12px; min-height: 122px; padding: 12px; box-sizing: border-box; }
.place-cover > .media-image, .place-fallback { position: absolute; inset: 0; width: 100%; height: 100%; }
.place-cover > .media-image, .place-fallback::after { opacity: .82; }
.place-fallback { background: linear-gradient(125deg, var(--surface-warm), var(--surface-cool), var(--soft)); }
.place-fallback::before { content: '⌖'; position: absolute; right: 34px; top: 14px; font-size: 95px; line-height: 1; color: var(--primary-line); opacity: .75; }
.place-cover::after { content: ''; position: absolute; inset: 0; z-index: 0; background: linear-gradient(90deg, rgba(17, 21, 46, .74), rgba(17, 21, 46, .30) 70%, rgba(17, 21, 46, .08)); pointer-events: none; }
.place-copy { position: relative; z-index: 1; min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 4px; padding: 4px; }
.place-name { font-size: 18px; font-weight: 750; line-height: 1.4; color: #fff; overflow-wrap: anywhere; text-shadow: 0 1px 5px rgba(0, 0, 0, .26); }
.place-count { font-size: 12px; line-height: 1.5; color: rgba(255, 255, 255, .88); text-shadow: 0 1px 4px rgba(0, 0, 0, .3); }
.place-expand { position: relative; z-index: 1; display: grid; place-items: center; flex: none; width: 44px; height: 44px; border-radius: 50%; background: rgba(255, 255, 255, .88); cursor: pointer; }
.place-expand .chevron { margin-top: -5px; border-color: var(--sub); }
.place-expand .chevron.open { margin-top: 3px; }
.place-detail { border-top: 1px solid var(--line); padding: 10px 11px 12px; }
.place-hint { padding: 6px 2px; color: var(--muted); font-size: 12px; line-height: 1.7; }
.sheet-mask { position: fixed; inset: 0; z-index: 100; display: flex; align-items: flex-end; justify-content: center; background: rgba(18, 19, 36, .44); }
.sheet-panel { width: 100%; max-width: 430px; box-sizing: border-box; border-radius: 24px 24px 0 0; background: var(--paper); color: var(--text); padding: 9px 18px calc(16px + var(--safe-b)); box-shadow: 0 -12px 32px rgba(15, 17, 42, .12); overflow: hidden; }
.sheet-handle { width: 34px; height: 4px; margin: 0 auto 10px; border-radius: 4px; background: var(--track); }
.sheet-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.sheet-title { font-size: 17px; font-weight: 700; }
.sheet-close { min-width: 52px; min-height: 44px; display: flex; align-items: center; justify-content: flex-end; color: var(--primary-dark); font-size: 13px; font-weight: 650; cursor: pointer; }
.choice-list { max-height: 50vh; max-height: 50dvh; }
.choice-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 48px; padding: 8px 10px; box-sizing: border-box; border-bottom: 1px solid var(--line); border-radius: 10px; font-size: 14px; cursor: pointer; }
.choice-row:active { background: var(--soft); }
.choice-row.on { background: var(--primary-soft); color: var(--primary-dark); font-weight: 650; }
.choice-label { min-width: 0; overflow-wrap: anywhere; }
.choice-count { flex: none; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.check { flex: none; font-size: 15px; color: var(--primary-dark); }
.choice-empty { padding: 28px 10px; text-align: center; color: var(--muted); font-size: 13px; }
.date-form { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: end; gap: 8px; }
.date-label { display: flex; flex-direction: column; gap: 6px; color: var(--muted); font-size: 12px; }
.date-dash { padding-bottom: 12px; color: var(--muted); font-size: 12px; }
.date-input { display: block; width: 100%; height: 44px; padding: 0 8px; box-sizing: border-box; border: 1px solid var(--line); border-radius: 10px; background: var(--tint); color: var(--text); font: 13px var(--font); }
.date-quick { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.quick-pill { padding: 9px 12px; border: 1px solid var(--line); border-radius: 99px; color: var(--sub); font-size: 12px; cursor: pointer; }
.sheet-actions { display: flex; gap: 9px; margin-top: 14px; }
.sheet-btn { display: flex; align-items: center; justify-content: center; flex: 1; min-height: 44px; padding: 0 12px; font-size: 14px; cursor: pointer; }
@media (max-width: 350px) {
  .photo-grid { gap: 4px; }
  .result-grid { gap: 4px; }
  .batch-cover { width: 82px; }
  .batch-range { font-size: 13px; }
  .filter-pick { padding: 0 8px; }
  .filter-reset { padding-left: 4px; font-size: 11px; }
}
</style>
