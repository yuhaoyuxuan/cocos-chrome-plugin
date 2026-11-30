import type {
  LoadQueryResult,
  LoadRecentItem,
  LoadRecentResult,
  LoadState,
  LoadTouch,
  LoadTraceStatus,
} from '../types';
import { earlyCaptureActive } from './load-trace-inspector';

/** 状态文案（和钩子里 report() 打印到控制台的一致） */
const STATE_TEXT: Record<LoadState, string> = {
  parsed: '解析',
  merged: '并入在途的加载',
  reused: '复用已解析结果',
  cached: '命中缓存(未解析)',
  preload: '预加载(只下载)',
};

/** 渲染结果列表的选项 */
export interface TraceRenderOptions {
  /** 顶部搜索框的关键字：匹配请求写法 / 依赖链 / 状态文案 */
  filterText: string;
  /** 已展开调用栈的行（key 见 rowKey） */
  expanded: Set<string>;
  onToggle: (key: string) => void;
}

/** 当前页面信息（决定状态栏里怎么提示"能不能记到启动期"） */
export interface TracePageInfo {
  url: string;
  /** 页面地址在不在 manifest 的 content_scripts.matches 里 */
  earlyApplies: boolean;
}

/** 每条记录行的唯一键：来源|token 序号或组名|根请求 id */
function rowKey(source: string, tokenIndex: number, group: string, tid: number): string {
  return `${source}|${tokenIndex}|${group}|${tid}`;
}

/**
 * 渲染状态栏：钩子装没装、是否在记录、记录量，以及能不能记到启动期的加载。
 * @param status null = 还在读
 */
export function renderTraceStatus(
  container: HTMLElement,
  status: LoadTraceStatus | null,
  page: TracePageInfo | null
): void {
  container.replaceChildren();
  if (!status) {
    container.appendChild(span('trace-warn', '正在连接页面…'));
    return;
  }
  if (!status.installed) {
    container.appendChild(
      span('', status.hasEngine ? '加载溯源钩子未安装' : '页面里没有 cc.assetManager：不是 Cocos 页面，或引擎还没加载完')
    );
    return;
  }
  container.appendChild(span(status.enabled ? 'trace-on' : 'trace-off', status.enabled ? '● 记录中' : '❚❚ 已暂停'));
  container.appendChild(
    span('', ` 自 ${clock(status.since)} 起 · 根请求 ${status.roots} 条 · 资源 ${status.assets} 个`)
  );
  if (status.evicted > 0) container.appendChild(span('trace-warn', ` · 最早的 ${status.evicted} 条已淘汰`));
  if (!page) return;
  if (earlyCaptureActive(page.url)) {
    container.appendChild(span('', ' · 从页面脚本执行前就开始记录'));
  } else if (page.earlyApplies) {
    container.appendChild(span('', ' · 从面板打开时开始记录；要查启动期的加载请点「从头记录」'));
  } else {
    container.appendChild(
      span(
        'trace-warn',
        ' · 当前页面不在 content script 的匹配范围，记不到启动期的加载（manifest.json → content_scripts.matches）'
      )
    );
  }
}

/**
 * 渲染查询结果 / 最近请求。返回实际画出来的记录行数（搜索过滤后的）。
 * @param data null = 还没查过，显示占位
 */
export function renderTraceResults(
  container: HTMLElement,
  data: LoadQueryResult | LoadRecentResult | null,
  opts: TraceRenderOptions
): number {
  container.replaceChildren();
  if (!data) {
    container.appendChild(placeholder('输入资源路径 / uuid / URL 后回车，多个用空格或换行分隔；留空回车 = 最近的请求'));
    return 0;
  }
  const filter = opts.filterText.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  let rows = 0;

  if ('tokens' in data) {
    data.tokens.forEach((t, i) => {
      const head = el('div', 'trace-token', t.token);
      head.title = t.token;
      frag.appendChild(head);
      if (t.note) frag.appendChild(el('div', 'trace-note', t.note));
      if (t.truncated) {
        frag.appendChild(el('div', 'trace-note', '（记录太多，只显示前面一部分；缩小查询范围，或点「清空」后再操作）'));
      }
      let shown = 0;
      for (const g of t.groups) {
        const hits = g.touches.filter((x) => matchFilter(x, filter));
        if (hits.length === 0) continue;
        const groupRow = el('div', 'trace-group', `${g.name}  ·  ${g.total} 次${g.truncated ? '（只带回前 ' + g.touches.length + ' 条）' : ''}`);
        groupRow.title = g.name;
        frag.appendChild(groupRow);
        for (const x of hits) {
          rows++;
          shown++;
          const key = rowKey('q', i, g.name, x.tid);
          frag.appendChild(makeRow(data.stacks, x, key, opts));
        }
      }
      const related = t.related.filter((x) => matchFilter(x, filter));
      if (related.length > 0) {
        frag.appendChild(el('div', 'trace-note', '请求参数里含有它、但没有带起上面任何资源的请求：'));
        for (const x of related) {
          rows++;
          shown++;
          const key = rowKey('r', i, '', x.tid);
          frag.appendChild(makeRow(data.stacks, x, key, opts));
        }
      }
      if (shown === 0) {
        frag.appendChild(placeholder(filter ? '（没有匹配的记录）' : '（没有记录）'));
      }
    });
  } else {
    const items = data.items.filter((x) => matchFilter(x, filter));
    if (items.length === 0) {
      frag.appendChild(placeholder(filter ? '（没有匹配的请求）' : '（还没有记录到任何请求）'));
    }
    items.forEach((x) => {
      rows++;
      frag.appendChild(makeRow(data.stacks, x, rowKey('recent', 0, '', x.tid), opts));
    });
  }

  container.appendChild(frag);
  return rows;
}

/** 搜索过滤：请求写法 / 依赖链 / 状态文案任一命中 */
function matchFilter(x: LoadTouch | LoadRecentItem, filter: string): boolean {
  if (!filter) return true;
  const text = x.request + ' ' + ('chain' in x ? x.chain.join(' ') : '') + ' ' + ('state' in x ? STATE_TEXT[x.state] : '');
  return text.toLowerCase().includes(filter);
}

/** 一条记录行：时间 · 根请求序号 · 状态 · 请求写法 → 依赖链 → 目标；点击展开 / 收起入口调用栈 */
function makeRow(
  stacks: string[],
  x: LoadTouch | LoadRecentItem,
  key: string,
  opts: TraceRenderOptions
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'trace-item';

  const row = document.createElement('div');
  row.className = 'trace-row';
  row.tabIndex = 0;
  const hasStack = x.stack >= 0 && x.stack < stacks.length;
  row.title = hasStack ? '点击展开 / 收起入口调用栈' : '';

  if ('missingRoot' in x && x.missingRoot) {
    row.appendChild(span('trace-time', '--:--:--.--'));
  } else {
    row.appendChild(span('trace-time', clock(x.time, true)));
  }
  row.appendChild(span('trace-tid', '#' + x.tid));
  if ('state' in x) {
    row.appendChild(span('trace-state trace-state-' + x.state, STATE_TEXT[x.state]));
  }
  row.appendChild(span('trace-request', x.request));
  if ('chain' in x) {
    // 链上最后一个是目标资源，加粗突出
    x.chain.forEach((k, i) => {
      row.appendChild(span('trace-arrow', '→'));
      const last = i === x.chain.length - 1;
      row.appendChild(k === null ? span('trace-chain-gap', '?(记录缺失)') : span(last ? 'trace-chain trace-target' : 'trace-chain', k));
    });
    if (x.isRoot) row.appendChild(span('trace-hint', '← 它就是根请求'));
  }
  row.appendChild(span('trace-twisty', hasStack ? (opts.expanded.has(key) ? '▼' : '▸') : ''));

  wrap.appendChild(row);
  if (hasStack && opts.expanded.has(key)) {
    const pre = document.createElement('pre');
    pre.className = 'trace-stack';
    pre.textContent = stacks[x.stack];
    wrap.appendChild(pre);
  }

  const toggle = (): void => {
    if (!hasStack) return;
    opts.onToggle(key);
  };
  row.addEventListener('click', toggle);
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  });
  return wrap;
}

/** 毫秒时间戳 → HH:MM:SS 或 HH:MM:SS.mmm */
function clock(ms: number, withMillis = false): string {
  const d = new Date(ms);
  const p = (n: number, w: number): string => String(n).padStart(w, '0');
  const base = `${p(d.getHours(), 2)}:${p(d.getMinutes(), 2)}:${p(d.getSeconds(), 2)}`;
  return withMillis ? `${base}.${p(d.getMilliseconds(), 3)}` : base;
}

function span(className: string, text: string): HTMLElement {
  const e = document.createElement('span');
  e.className = className;
  e.textContent = text;
  return e;
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function placeholder(text: string): HTMLElement {
  const d = document.createElement('div');
  d.className = 'placeholder';
  d.textContent = text;
  return d;
}
