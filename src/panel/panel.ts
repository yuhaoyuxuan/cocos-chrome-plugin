import { fetchAssetPreview, fetchAssets, fetchAtlasPreview, fetchDynamicAtlas } from './assets-inspector';
import {
  isPreviewable,
  renderAssetDetails,
  renderAssetsTree,
  renderDynamicAtlasDetails,
  renderDynamicAtlasTree,
  type AssetSortBy,
  type GroupBy,
} from './assets-view';
import { fetchSceneTree, setNodeField, storeAsGlobal } from './cocos-inspector';
import {
  renderDetails,
  storeKey,
  type CommitHandler,
  type StoreGlobalHandler,
} from './details';
import {
  clearLoadTrace,
  earlyCaptureApplies,
  ensureLoadTrace,
  fetchLoadTraceStatus,
  fetchPageUrl,
  fetchRecentLoads,
  queryLoadTrace,
  reloadWithEarlyCapture,
  setLoadTraceEnabled,
} from './load-trace-inspector';
import { renderTraceResults, renderTraceStatus, type TracePageInfo } from './load-trace-view';
import { countNodes, findNodeByUuid, renderTree } from './tree';
import type {
  AssetPreview,
  AssetSnapshot,
  DynamicAtlas,
  DynamicAtlasFrame,
  DynamicAtlasSnapshot,
  LoadQueryResult,
  LoadRecentResult,
  LoadTraceStatus,
  NodeFieldPath,
  SerializedAsset,
  SerializedNode,
  StoreGlobalResult,
  TreeData,
} from '../types';

type TabKind = 'nodes' | 'assets' | 'trace';

// ===== DOM 引用 =====
const refreshBtn = document.getElementById('refresh') as HTMLButtonElement | null;
const searchInput = document.getElementById('search') as HTMLInputElement | null;
const pollEnable = document.getElementById('poll-enable') as HTMLInputElement | null;
const pollInterval = document.getElementById('poll-interval') as HTMLSelectElement | null;
const statusEl = document.getElementById('status') as HTMLSpanElement | null;
const countEl = document.getElementById('count') as HTMLSpanElement | null;
const tabButtons = document.querySelectorAll<HTMLButtonElement>('.tab');

// 节点树视图
const treeEl = document.getElementById('tree') as HTMLElement | null;
const detailsEl = document.getElementById('details') as HTMLElement | null;
const layoutEl = document.getElementById('layout') as HTMLElement | null;
const splitterEl = document.getElementById('splitter') as HTMLElement | null;

// 资源视图
const assetsTreeEl = document.getElementById('assets-tree') as HTMLElement | null;
const assetDetailsEl = document.getElementById('asset-details') as HTMLElement | null;
const assetsSplitterEl = document.getElementById('assets-splitter') as HTMLElement | null;
const viewNodes = document.getElementById('view-nodes');
const viewAssets = document.getElementById('view-assets');

// 加载溯源视图
const viewTrace = document.getElementById('view-trace');
const traceStatusEl = document.getElementById('trace-status') as HTMLElement | null;
const traceResultsEl = document.getElementById('trace-results') as HTMLElement | null;
const traceInput = document.getElementById('trace-input') as HTMLTextAreaElement | null;
const traceToggleBtn = document.getElementById('trace-toggle') as HTMLButtonElement | null;

// ===== 面板状态 =====
let busy = false;
let activeTab: TabKind = 'nodes';
let filterText = '';

// 节点树状态
let treeData: TreeData = null;
let selectedUuid: string | null = null;
const expanded = new Set<string>();
/** 已经存成页面全局变量的目标：key（见 details.ts 的 storeKey）→ 变量名（temp1 / temp2 …）。
 *  轮询会整体重建详情 DOM，变量名记在这里才能一直显示在按钮旁；页面跳转后清空（变量随页面没了） */
const storedVars = new Map<string, string[]>();

// 资源状态
let assetSnap: AssetSnapshot | null = null;
let selectedAssetUuid: string | null = null;
let assetGroupBy: GroupBy = 'type';
let assetSortBy: AssetSortBy = 'default';
const expandedGroups = new Set<string>();
/** 预览图缓存：uuid → AssetPreview。懒加载，手动刷新时清空。 */
const previewCache = new Map<string, AssetPreview>();
/** 动态图集快照（独立于 assetSnap，切到该维度时懒拉取） */
let dynamicAtlasSnap: DynamicAtlasSnapshot | null = null;
/** 动态图集选中：{ atlasIndex, frameIndex }；frameIndex=-1 表示选中图集本身 */
let selectedAtlas: { atlasIndex: number; frameIndex: number } | null = null;
/** 动态图集预览缓存：图集 index → { dataUrl }（GPU 回读，懒加载） */
const atlasPreviewCache = new Map<number, { dataUrl: string | null }>();
const segButtons = document.querySelectorAll<HTMLButtonElement>('[data-groupby]');
const sortButtons = document.querySelectorAll<HTMLButtonElement>('[data-sort]');

// 加载溯源状态
let traceStatus: LoadTraceStatus | null = null;
/** 当前页面地址 + 它在不在 content script 的匹配范围；每次重新连接页面时读一次 */
let tracePage: TracePageInfo | null = null;
let traceResult: LoadQueryResult | LoadRecentResult | null = null;
/** 已展开入口调用栈的行 */
const traceExpanded = new Set<string>();
/** 查询框留空时回看最近多少次请求 */
const TRACE_RECENT = 50;

// 轮询状态
let polling = false;
let pollTimer: number | undefined;
let lastManualStatus: 'idle' | 'ok' | 'error' = 'idle';

const SPLIT_KEY = 'cocos-devtools:split';
const DEFAULT_SPLIT = 45;

// ===== 状态文案 =====
function setStatus(text: string, tone: 'idle' | 'ok' | 'error' = 'idle'): void {
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.dataset.tone = tone;
}

function setCount(n: number): void {
  if (!countEl) return;
  if (n > 0) {
    countEl.textContent = `${n} 项`;
    countEl.hidden = false;
  } else {
    countEl.hidden = true;
  }
}

// ===== Tab 切换 =====
function switchTab(tab: TabKind): void {
  if (tab === activeTab) return;
  activeTab = tab;
  tabButtons.forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  viewNodes?.classList.toggle('active', tab === 'nodes');
  viewAssets?.classList.toggle('active', tab === 'assets');
  viewTrace?.classList.toggle('active', tab === 'trace');
  // 切到资源 Tab 时立即拉取一次（若尚未加载）；切到加载溯源 Tab 每次都拉（顺带把钩子装上）
  if (tab === 'assets' && !assetSnap) void refresh();
  if (tab === 'trace') void refresh();
  updatePlaceholder();
}

function updatePlaceholder(): void {
  if (searchInput) {
    searchInput.placeholder =
      activeTab === 'nodes'
        ? '搜索节点名…'
        : activeTab === 'trace'
          ? '搜索加载记录…'
          : '搜索资源名/类型…';
  }
}

// ===== 节点树渲染 =====
function rerenderTree(): void {
  if (!treeEl) return;
  renderTree(treeEl, treeData, {
    selectedUuid,
    filterText,
    expanded,
    onSelect: handleSelect,
  });
}

function rerenderDetails(): void {
  if (!detailsEl) return;
  const node = selectedUuid ? findNodeByUuid(treeData, selectedUuid) : null;
  renderDetails(detailsEl, node, commitEdit, storeGlobal, storedVars);
}

function handleSelect(node: SerializedNode): void {
  selectedUuid = node.uuid;
  rerenderTree();
  rerenderDetails();
}

// ===== 资源视图渲染 =====
function rerenderAssetsTree(): void {
  if (!assetsTreeEl) return;
  // dynamicAtlas 维度走独立渲染（数据结构是树形 atlas→frames）
  if (assetGroupBy === 'dynamicAtlas') {
    rerenderDynamicAtlasTree();
    return;
  }
  renderAssetsTree(assetsTreeEl, assetSnap, {
    filterText,
    groupBy: assetGroupBy,
    sortBy: assetSortBy,
    expandedGroups,
    selectedUuid: selectedAssetUuid,
    onSelect: handleAssetSelect,
    onToggleGroup: (gKey) => {
      if (expandedGroups.has(gKey)) expandedGroups.delete(gKey);
      else expandedGroups.add(gKey);
      rerenderAssetsTree();
    },
    onReleased: () => void refresh(),
  });
}

// ===== 动态图集视图渲染（groupBy === 'dynamicAtlas'）=====
function rerenderDynamicAtlasTree(): void {
  if (!assetsTreeEl) return;
  renderDynamicAtlasTree(assetsTreeEl, dynamicAtlasSnap, {
    filterText,
    expandedGroups,
    selected: selectedAtlas,
    onSelect: handleAtlasSelect,
    onToggleGroup: (gKey) => {
      if (expandedGroups.has(gKey)) expandedGroups.delete(gKey);
      else expandedGroups.add(gKey);
      rerenderDynamicAtlasTree();
    },
  });
}

function rerenderDynamicAtlasDetails(): void {
  if (!assetDetailsEl) return;
  let atlas: DynamicAtlas | null = null;
  let frame: DynamicAtlasFrame | null = null;
  if (selectedAtlas && dynamicAtlasSnap) {
    atlas = dynamicAtlasSnap.atlases.find((a) => a.index === selectedAtlas!.atlasIndex) ?? null;
    if (atlas && selectedAtlas.frameIndex >= 0) {
      frame = atlas.frames[selectedAtlas.frameIndex] ?? null;
    }
  }
  const preview = selectedAtlas ? atlasPreviewCache.get(selectedAtlas.atlasIndex) ?? null : null;
  renderDynamicAtlasDetails(assetDetailsEl, atlas, frame, () => void refresh(), preview);
}

/** 选中图集子项：onSelect 传 atlasIndex + frameIndex */
function handleAtlasSelect(atlasIndex: number, frameIndex: number): void {
  selectedAtlas = { atlasIndex, frameIndex };
  rerenderDynamicAtlasTree();
  rerenderDynamicAtlasDetails();
  // 图集预览懒加载（GPU 回读）；缓存未命中时异步拉取，命中直接渲染
  if (!atlasPreviewCache.has(atlasIndex)) {
    void loadAtlasPreview(atlasIndex);
  }
}

/** 异步拉取图集预览图，存入缓存后重渲染（仅当用户仍选中该图集时） */
async function loadAtlasPreview(index: number): Promise<void> {
  const p = await fetchAtlasPreview(index);
  atlasPreviewCache.set(index, { dataUrl: p?.dataUrl ?? null });
  // 防竞态：用户可能在 eval 完成前切换了选中，避免渲染陈旧预览
  if (selectedAtlas?.atlasIndex === index) rerenderDynamicAtlasDetails();
}

function rerenderAssetDetails(): void {
  if (!assetDetailsEl) return;
  // dynamicAtlas 维度走独立详情渲染
  if (assetGroupBy === 'dynamicAtlas') {
    rerenderDynamicAtlasDetails();
    return;
  }
  const asset = selectedAssetUuid ? findAsset(assetSnap, selectedAssetUuid) : null;
  const preview = asset && isPreviewable(asset.type) ? previewCache.get(asset.uuid) ?? null : null;
  renderAssetDetails(assetDetailsEl, asset, () => void refresh(), preview, findRemoteBase(asset), traceAsset);
}

/** 资源所属远程 Bundle 的加载根地址（非远程 Bundle 的资源返回空串） */
function findRemoteBase(asset: SerializedAsset | null): string {
  if (!asset || !asset.remoteBundle || !assetSnap) return '';
  return assetSnap.remoteBundles.find((b) => b.name === asset.remoteBundle)?.base ?? '';
}

function handleAssetSelect(asset: SerializedAsset): void {
  selectedAssetUuid = asset.uuid;
  rerenderAssetsTree();
  rerenderAssetDetails();
  // 可预览类型且缓存未命中：懒加载预览图
  if (isPreviewable(asset.type) && !previewCache.has(asset.uuid)) {
    void loadAssetPreview(asset.uuid);
  }
}

/** 异步拉取单个资源的预览图，存入缓存后重渲染（仅当用户仍选中同一资源时） */
async function loadAssetPreview(uuid: string): Promise<void> {
  const preview = await fetchAssetPreview(uuid);
  if (preview) previewCache.set(uuid, preview);
  // 校验：用户可能在 eval 完成前切换了选中，避免渲染陈旧预览
  if (selectedAssetUuid === uuid) rerenderAssetDetails();
}

function findAsset(snap: AssetSnapshot | null, uuid: string): SerializedAsset | null {
  if (!snap) return null;
  return snap.assets.find((a) => a.uuid === uuid) ?? null;
}

// ===== 提交编辑（节点树 Tab 专用）=====
const commitEdit: CommitHandler = async (uuid, path, value): Promise<boolean> => {
  const res = await setNodeField(uuid, path, value);
  if (res.ok) {
    updateLocalCache(uuid, path, value);
    setStatus('已更新 ' + path, 'ok');
    if (path === 'name') rerenderTree();
    return true;
  }
  setStatus('写回失败：' + (res.reason || '未知原因'), 'error');
  return false;
};

// ===== 存储为全局变量（节点树 Tab 专用：节点头部和每个组件头部都有按钮）=====
const storeGlobal: StoreGlobalHandler = async (target): Promise<StoreGlobalResult> => {
  const res = await storeAsGlobal(target);
  const what = target.comp ? target.comp.cls + ' 组件' : '节点';
  if (res.ok && res.name) {
    const key = storeKey(target);
    const names = storedVars.get(key);
    if (names) names.push(res.name);
    else storedVars.set(key, [res.name]);
    setStatus(what + ' 已存为全局变量 ' + res.name + '，可在 Console 里直接使用', 'ok');
    // 重渲染把变量名显示到按钮旁；用户可能已经切走了，或者正在编辑输入框
    if (target.uuid === selectedUuid && !isDetailsEditing()) rerenderDetails();
  } else {
    setStatus('存储失败：' + storeFailMessage(res.reason, what), 'error');
  }
  return res;
};

function storeFailMessage(reason: StoreGlobalResult['reason'], what: string): string {
  switch (reason) {
    case 'NO_CC':
      return '页面里没有 window.cc（不是 Cocos 页面，或引擎还没加载完）';
    case 'NOT_FOUND':
      return '场景里找不到这个 ' + what + '（可能已被销毁，刷新后重新选中）';
    case 'EVAL_FAILED':
      return '页面执行脚本时发生异常';
    default:
      return reason || '未知原因';
  }
}

function updateLocalCache(uuid: string, path: NodeFieldPath, value: unknown): void {
  const node = findNodeByUuid(treeData, uuid);
  if (!node) return;
  switch (path) {
    case 'active':
      node.active = Boolean(value);
      break;
    case 'name':
      node.name = String(value);
      break;
    case 'layer':
      node.layer = Number(value);
      break;
    case 'position':
    case 'rotation':
    case 'scale': {
      const v = value as { x: number; y: number; z: number };
      node[path] = { x: v.x, y: v.y, z: v.z };
      break;
    }
    case 'uiTransform.width':
      if (node.uiTransform) node.uiTransform.width = Number(value);
      break;
    case 'uiTransform.height':
      if (node.uiTransform) node.uiTransform.height = Number(value);
      break;
    case 'uiTransform.anchorX':
      if (node.uiTransform) node.uiTransform.anchorX = Number(value);
      break;
    case 'uiTransform.anchorY':
      if (node.uiTransform) node.uiTransform.anchorY = Number(value);
      break;
    default:
      if (typeof path === 'string') {
        if (path.startsWith('comp.') && path.endsWith('.enabled')) {
          const compName = path.slice('comp.'.length, -'.enabled'.length);
          const comp = node.components.find((c) => c.name === compName);
          if (comp) comp.enabled = Boolean(value);
          break;
        }
        const dot = path.indexOf('.');
        if (dot > 0) {
          const prefix = path.slice(0, dot);
          const field = path.slice(dot + 1);
          const clsName = prefix.charAt(0).toUpperCase() + prefix.slice(1);
          const comp = node.components.find((c) => c.name === clsName);
          if (comp) comp.props[field] = value;
        }
      }
  }
}

// ===== 刷新：手动（按当前 Tab）=====
async function refresh(): Promise<void> {
  if (busy) return;
  busy = true;
  if (refreshBtn) refreshBtn.disabled = true;
  setStatus('读取中…', 'idle');

  try {
    if (activeTab === 'nodes') {
      await refreshNodes(true);
    } else if (activeTab === 'trace') {
      await refreshTrace();
    } else {
      // 手动刷新：清空预览缓存（纹理/动态图集可能已变），轮询路径不清空
      previewCache.clear();
      atlasPreviewCache.clear();
      await refreshAssets();
    }
    lastManualStatus = 'ok';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus(message, 'error');
    lastManualStatus = 'error';
  } finally {
    busy = false;
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

/** 拉取节点树；resetSelection=true 时清空选中（手动刷新用） */
async function refreshNodes(resetSelection: boolean): Promise<void> {
  const fresh = await fetchSceneTree();
  treeData = fresh;
  if (resetSelection) selectedUuid = null;
  else if (selectedUuid && !findNodeByUuid(fresh, selectedUuid)) selectedUuid = null;
  rerenderTree();
  setCount(countNodes(fresh));
  if (!isDetailsEditing()) rerenderDetails();
  setStatus(polling ? '轮询中' : '已连接', 'ok');
}

/** 拉取资源快照（智能保留选中）；dynamicAtlas 维度时改拉动态图集 */
async function refreshAssets(): Promise<void> {
  // 动态图集维度：拉取 dynamicAtlasSnap，数据结构与 assetSnap 不同，单独处理
  if (assetGroupBy === 'dynamicAtlas') {
    await refreshDynamicAtlas();
    return;
  }
  const fresh = await fetchAssets();
  assetSnap = fresh;
  if (selectedAssetUuid && !findAsset(fresh, selectedAssetUuid)) selectedAssetUuid = null;
  // 记录并恢复滚动位置
  const scrollTop = assetsTreeEl?.scrollTop ?? 0;
  rerenderAssetsTree();
  if (assetsTreeEl) assetsTreeEl.scrollTop = scrollTop;
  setCount(fresh.total);
  if (!isAssetDetailsEditing()) rerenderAssetDetails();
  setStatus(polling ? '轮询中' : '已连接', 'ok');
}

/** 拉取动态图集快照（智能保留选中） */
async function refreshDynamicAtlas(): Promise<void> {
  const fresh = await fetchDynamicAtlas();
  dynamicAtlasSnap = fresh;
  // 选中校验：图集/子项已不存在时清空
  if (selectedAtlas) {
    const atlas = fresh.atlases.find((a) => a.index === selectedAtlas!.atlasIndex);
    if (!atlas || (selectedAtlas.frameIndex >= 0 && !atlas.frames[selectedAtlas.frameIndex])) {
      selectedAtlas = null;
    }
  }
  const scrollTop = assetsTreeEl?.scrollTop ?? 0;
  rerenderAssetsTree();
  if (assetsTreeEl) assetsTreeEl.scrollTop = scrollTop;
  setCount(fresh.atlases.length);
  if (!isAssetDetailsEditing()) rerenderAssetDetails();
  setStatus(polling ? '轮询中' : '已连接', 'ok');
}

// ===== 加载溯源视图 =====
/** 查询框里的 token：按空白 / 逗号 / 分号拆分 */
function traceTokens(): string[] {
  return (traceInput?.value ?? '')
    .split(/[\s,;，；]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 拉取钩子状态，并重跑当前查询（查询框留空 = 最近的请求） */
async function refreshTrace(): Promise<void> {
  // 已经装过就只读状态，省得每次都把钩子源码发一遍
  let status = await fetchLoadTraceStatus();
  if (!status.installed) status = await ensureLoadTrace();
  traceStatus = status;
  if (!tracePage) tracePage = await readTracePage();
  if (!status.installed) {
    traceResult = null;
    rerenderTrace();
    setStatus('页面里没有 cc.assetManager：不是 Cocos 页面，或引擎还没加载完', 'error');
    return;
  }
  const tokens = traceTokens();
  const result = tokens.length > 0 ? await queryLoadTrace(tokens) : await fetchRecentLoads(TRACE_RECENT);
  if ('error' in result) {
    // 查询途中页面刷新了：当作没连上，下一轮重新连
    traceStatus = null;
    rerenderTrace();
    return;
  }
  traceResult = result;
  rerenderTrace();
  setStatus(status.enabled ? '记录中' : '已暂停', 'ok');
}

/** 当前页面地址，以及它在不在 content script 的匹配范围（决定"能不能记到启动期"的提示） */
async function readTracePage(): Promise<TracePageInfo | null> {
  try {
    const url = await fetchPageUrl();
    return { url, earlyApplies: earlyCaptureApplies(url) };
  } catch {
    return null;
  }
}

function toggleTraceRow(key: string): void {
  if (traceExpanded.has(key)) traceExpanded.delete(key);
  else traceExpanded.add(key);
  rerenderTraceResults();
}

function rerenderTraceResults(): void {
  if (!traceResultsEl) return;
  // 记录并恢复滚动位置（轮询、展开调用栈时不跳动）
  const scrollTop = traceResultsEl.scrollTop;
  const rows = renderTraceResults(traceResultsEl, traceResult, {
    filterText,
    expanded: traceExpanded,
    onToggle: toggleTraceRow,
  });
  traceResultsEl.scrollTop = scrollTop;
  setCount(rows);
}

function rerenderTrace(): void {
  if (traceStatusEl) renderTraceStatus(traceStatusEl, traceStatus, tracePage);
  rerenderTraceResults();
  if (traceToggleBtn) {
    traceToggleBtn.textContent = traceStatus?.installed && traceStatus.enabled ? '暂停' : '恢复';
    traceToggleBtn.disabled = !traceStatus?.installed;
  }
}

/** 资源详情里点「谁加载的」：带着这个资源的 uuid 跳到加载溯源 Tab */
function traceAsset(uuid: string): void {
  if (traceInput) traceInput.value = uuid;
  // 顶部搜索框里可能还留着资源列表的过滤词，带着它会把这个资源的记录也滤掉
  if (searchInput) searchInput.value = '';
  filterText = '';
  traceExpanded.clear();
  // switchTab 会触发一次 refresh；已经在加载溯源 Tab 时自己刷
  if (activeTab === 'trace') void refresh();
  else switchTab('trace');
}

async function toggleTrace(): Promise<void> {
  if (!traceStatus?.installed) return;
  try {
    const next = await setLoadTraceEnabled(!traceStatus.enabled);
    traceStatus = next;
    rerenderTrace();
    setStatus(next.installed && next.enabled ? '记录中' : '已暂停', 'ok');
  } catch (err) {
    setStatus('切换失败：' + (err instanceof Error ? err.message : String(err)), 'error');
  }
}

async function clearTrace(): Promise<void> {
  try {
    traceStatus = await clearLoadTrace();
    traceResult = null;
    traceExpanded.clear();
    rerenderTrace();
    setStatus('已清空', 'ok');
  } catch (err) {
    setStatus('清空失败：' + (err instanceof Error ? err.message : String(err)), 'error');
  }
}

/**
 * 页面刷新后钩子和记录都没了。新页面的引擎要过几秒才就绪，隔一会儿再连一次（最多试 4 次）。
 * 之后要靠轮询或手动查询继续刷新。
 */
function reconnectTraceAfterReload(): void {
  traceStatus = null;
  tracePage = null;
  traceResult = null;
  traceExpanded.clear();
  rerenderTrace();
  [1000, 3000, 6000, 10000].forEach((ms) => {
    window.setTimeout(() => {
      if (activeTab === 'trace' && !traceStatus?.installed) void refresh();
    }, ms);
  });
}

function bindTraceControls(): void {
  document.getElementById('trace-query')?.addEventListener('click', () => void refresh());
  traceInput?.addEventListener('keydown', (e) => {
    // Enter 查询，Shift+Enter 换行
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void refresh();
    }
  });
  traceToggleBtn?.addEventListener('click', () => void toggleTrace());
  document.getElementById('trace-clear')?.addEventListener('click', () => void clearTrace());
  document.getElementById('trace-reload')?.addEventListener('click', () => {
    reloadWithEarlyCapture();
    reconnectTraceAfterReload();
  });
  // 页面刷新或跳转到别的页面（包括用户自己按 F5）后重新连接
  chrome.devtools.network.onNavigated.addListener(reconnectTraceAfterReload);
}

/** 详情面板是否正被编辑（节点树 Tab） */
function isDetailsEditing(): boolean {
  if (!detailsEl) return false;
  const active = document.activeElement;
  if (!active || !detailsEl.contains(active)) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** 资源详情面板是否正被编辑 */
function isAssetDetailsEditing(): boolean {
  if (!assetDetailsEl) return false;
  const active = document.activeElement;
  if (!active || !assetDetailsEl.contains(active)) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

// ===== 轮询调度 =====
function schedulePoll(): void {
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  if (!polling) return;
  const interval = Number(pollInterval?.value ?? 1000);
  pollTimer = window.setTimeout(async () => {
    await pollOnce();
    schedulePoll();
  }, interval);
}

/** 单次轮询：按当前 Tab 拉取，保留状态，失败不清空数据 */
async function pollOnce(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    if (activeTab === 'nodes') await refreshNodes(false);
    else if (activeTab === 'trace') await refreshTrace();
    else await refreshAssets();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus('轮询失败：' + message, 'error');
  } finally {
    busy = false;
  }
}

function startPolling(): void {
  polling = true;
  if (pollInterval) pollInterval.disabled = false;
  setStatus('轮询中', 'ok');
  schedulePoll();
}

function stopPolling(): void {
  polling = false;
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  if (pollInterval) pollInterval.disabled = true;
  setStatus(lastManualStatus === 'error' ? '已停止轮询' : '已连接', lastManualStatus);
}

// ===== 搜索（防抖，按 Tab 分别渲染）=====
let searchTimer: number | undefined;
function bindSearch(): void {
  searchInput?.addEventListener('input', () => {
    filterText = searchInput.value;
    if (searchTimer) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      if (activeTab === 'nodes') rerenderTree();
      else if (activeTab === 'trace') rerenderTraceResults();
      else rerenderAssetsTree();
    }, 120);
  });
}

// ===== Tab 绑定 =====
function bindTabs(): void {
  tabButtons.forEach((b) => {
    b.addEventListener('click', () => {
      const tab = b.dataset.tab;
      if (tab === 'nodes' || tab === 'assets' || tab === 'trace') switchTab(tab);
    });
  });
}

// ===== 轮询控件绑定 =====
function bindPollControls(): void {
  pollEnable?.addEventListener('change', () => {
    if (pollEnable.checked) startPolling();
    else stopPolling();
  });
  pollInterval?.addEventListener('change', () => {
    if (polling) schedulePoll();
  });
}

// ===== 分栏拖拽（两个视图各一个）=====
function bindSplitter(splitter: HTMLElement | null, container: HTMLElement | null, key: string, def: number): void {
  const saved = Number(localStorage.getItem(key));
  const initial = saved > 5 && saved < 95 ? saved : def;
  applySplit(container, initial);
  if (!splitter || !container) return;
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      applySplit(container, Math.max(15, Math.min(85, pct)));
    };
    const onUp = () => {
      splitter.removeEventListener('pointermove', onMove);
      splitter.removeEventListener('pointerup', onUp);
      const cur = getComputedStyle(container).getPropertyValue('--split').trim();
      if (cur) localStorage.setItem(key, cur);
    };
    splitter.addEventListener('pointermove', onMove);
    splitter.addEventListener('pointerup', onUp);
  });
}

function applySplit(container: HTMLElement | null, pct: number): void {
  if (container) container.style.setProperty('--split', String(pct));
}

// ===== 分组维度切换（资源视图）=====
function bindGroupBy(): void {
  segButtons.forEach((b) => {
    b.addEventListener('click', () => {
      const g = b.dataset.groupby;
      if (g !== 'type' && g !== 'bundle' && g !== 'dynamicAtlas' && g !== 'remote') return;
      if (g === assetGroupBy) return;
      assetGroupBy = g;
      segButtons.forEach((x) => x.classList.toggle('active', x.dataset.groupby === g));
      // 切换维度时清空展开记忆（各维度展开键前缀不同：type:/bundle:/atlas:/remote:）
      expandedGroups.clear();
      // dynamicAtlas 维度：切到时懒拉取（数据源不同，且渲染期实时变化）
      if (g === 'dynamicAtlas') {
        void refreshDynamicAtlas();
      } else {
        rerenderAssetsTree();
      }
    });
  });
}

// ===== 组内排序切换（资源视图：默认 / 内存）=====
function bindSortBy(): void {
  sortButtons.forEach((b) => {
    b.addEventListener('click', () => {
      const s = b.dataset.sort;
      if (s !== 'default' && s !== 'memory') return;
      if (s === assetSortBy) return;
      assetSortBy = s;
      sortButtons.forEach((x) => x.classList.toggle('active', x.dataset.sort === s));
      rerenderAssetsTree();
    });
  });
}

// ===== 快捷键 =====
function bindKeys(): void {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      void refresh();
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      e.preventDefault();
      searchInput?.focus();
    }
  });
}

// ===== 初始化 =====
refreshBtn?.addEventListener('click', () => void refresh());
bindTabs();
bindSearch();
bindPollControls();
bindGroupBy();
bindSortBy();
bindTraceControls();
bindSplitter(splitterEl, layoutEl, SPLIT_KEY, DEFAULT_SPLIT);
bindSplitter(assetsSplitterEl, viewAssets, 'cocos-devtools:assets-split', 45);
bindKeys();
// 页面刷新或跳转后，之前存进页面的全局变量（temp1 …）都没了
chrome.devtools.network.onNavigated.addListener(() => storedVars.clear());
updatePlaceholder();
void refresh();
