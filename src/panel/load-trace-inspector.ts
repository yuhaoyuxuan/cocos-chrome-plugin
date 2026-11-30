import loadTraceSource from '../inject/load-trace.js?raw';
import type { LoadNotInstalled, LoadQueryResult, LoadRecentResult, LoadTraceStatus } from '../types';

/**
 * 加载溯源：在页面里安装钩子（window.__loadTrace）并读取数据。
 *
 * 钩子源码在 src/inject/load-trace.js。它是真实的 JS 文件而不是模板字符串，所以里面的正则不用把反斜杠写成两个：
 * - 这里用 ?raw 把它读成字符串，经 inspectedWindow.eval 注入（和其他注入脚本一样在页面主世界执行）
 * - vite.config.ts 把同一份源码输出成 dist/load-trace.js，作为 content script 在 document_start 执行
 * 两条路装的是同一份钩子，重复安装没有副作用。本文件里的脚本都没有反斜杠。
 */

/** 统一处理"页面里执行时抛了异常"的情况；成功时回传的都是纯 JSON */
function evalJson<T>(script: string, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.devtools.inspectedWindow.eval(
      script,
      (result: unknown, isException: chrome.devtools.inspectedWindow.EvaluationExceptionInfo | undefined) => {
        if (isException) {
          reject(new Error('value' in isException ? String(isException.value) : `页面执行${what}时发生异常`));
          return;
        }
        resolve(result as T);
      }
    );
  });
}

// 钩子源码用一段占位注释占位，运行时再拼进去（源码里有 $ 和反引号，不走模板字符串插值）
const SOURCE_SLOT = '/*__LOAD_TRACE_SOURCE__*/';

const ENSURE_SCRIPT = `
(function () {
${SOURCE_SLOT}
  var t = window.__loadTrace;
  return t ? t.status() : { installed: false, hasEngine: false };
})();
`;

const STATUS_SCRIPT = `(function () {
  var t = window.__loadTrace;
  if (t) return t.status();
  var cc = window.cc;
  return { installed: false, hasEngine: !!(cc && cc.assetManager && typeof cc.assetManager.loadAny === 'function') };
})();`;

/** 对 window.__loadTrace 执行一段表达式；钩子没装时回传 { error: 'NOT_INSTALLED' } */
function commandScript(expression: string): string {
  return `(function () {
  var t = window.__loadTrace;
  if (!t) return { error: 'NOT_INSTALLED' };
  return ${expression};
})();`;
}

/**
 * 安装钩子并返回状态。幂等：已经装过就直接回传现有记录的状态。
 * 引擎还没就绪（cc.assetManager 还没造出来）时钩子会先布防，等它出现的那一刻再装。
 */
export function ensureLoadTrace(): Promise<LoadTraceStatus> {
  return evalJson(ENSURE_SCRIPT.replace(SOURCE_SLOT, () => loadTraceSource), '安装加载溯源钩子');
}

export function fetchLoadTraceStatus(): Promise<LoadTraceStatus> {
  return evalJson(STATUS_SCRIPT, '读取加载溯源状态');
}

/**
 * 查若干 token 的加载流程。token = 资源路径 / 目录 / uuid（完整、压缩、带 @f9941 后缀都行）/ URL。
 * @param limit 每个 token 最多回传多少条记录，超出截断并在 truncated 里标记
 */
export function queryLoadTrace(tokens: string[], limit = 500): Promise<LoadQueryResult | LoadNotInstalled> {
  const max = Number(limit) > 0 ? Math.floor(Number(limit)) : 500;
  return evalJson(commandScript(`t.query(${JSON.stringify(tokens)}, ${max})`), '查询加载流程');
}

/** 最近 count 次根请求，新的在前 */
export function fetchRecentLoads(count = 50): Promise<LoadRecentResult | LoadNotInstalled> {
  const n = Number(count) > 0 ? Math.floor(Number(count)) : 50;
  return evalJson(commandScript(`t.recent(${n})`), '读取最近的请求');
}

export function setLoadTraceEnabled(enabled: boolean): Promise<LoadTraceStatus> {
  return evalJson(commandScript(`(t.${enabled ? 'on' : 'off'}(), t.status())`), enabled ? '恢复记录' : '暂停记录');
}

export function clearLoadTrace(): Promise<LoadTraceStatus> {
  return evalJson(commandScript('(t.clear(), t.status())'), '清空加载记录');
}

export function fetchPageUrl(): Promise<string> {
  return evalJson<string>('location.href', '读取页面地址');
}

/**
 * 给页面地址加上 loadtrace 标记后刷新。刷新后 content script 会在页面脚本执行前把钩子装上，
 * 启动期的加载也能记到。不返回结果：页面一跳转，eval 的回调就没有意义了。
 * 标记用 history.replaceState 写进地址栏再 reload：只改 hash 的 location.replace 是同文档跳转，不会刷新页面。
 */
export function reloadWithEarlyCapture(): void {
  try {
    chrome.devtools.inspectedWindow.eval(
      `(function () {
  var href = location.href;
  if (!/(?:^|[?#&])loadtrace(?:[&#=]|$)/.test(href)) {
    href += (location.hash ? '&' : '#') + 'loadtrace';
    history.replaceState(null, '', href);
  }
  location.reload();
  return true;
})();`,
      () => undefined
    );
  } catch {
    // 页面正在跳转时 eval 可能抛错，忽略
  }
}

/** 页面地址是否已经带了 loadtrace 标记 */
export function earlyCaptureActive(url: string): boolean {
  return /(?:^|[?#&])loadtrace(?:[&#=]|$)/.test(url);
}

let earlyCapturePatterns: RegExp[] | null = null;

/**
 * 当前页面的地址在不在 manifest 的 content_scripts.matches 里。
 * 不在的话，刷新后要等面板来装钩子，记不到启动期的加载。
 */
export function earlyCaptureApplies(url: string): boolean {
  if (!earlyCapturePatterns) {
    const matches = (chrome.runtime.getManifest().content_scripts ?? []).flatMap((cs) => cs.matches ?? []);
    earlyCapturePatterns = matches.map(matchPatternToRegExp);
  }
  return earlyCapturePatterns.some((re) => re.test(url));
}

/**
 * Chrome match pattern → 正则。只支持本扩展用到的形式（*、http、https、file 协议；主机和路径里的 *）。
 * match pattern 的主机不区分端口，所以 http(s) 地址的主机后面允许再带端口。
 */
function matchPatternToRegExp(pattern: string): RegExp {
  const m = /^(\*|https?|file):\/\/([^/]*)\/(.*)$/.exec(pattern);
  if (!m) return /$^/;
  const scheme = m[1] === '*' ? '(?:https?|file)' : m[1];
  const escape = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const host = escape(m[2]).replace(/\*/g, '.*');
  const port = m[2] && scheme !== 'file' ? '(?::[0-9]+)?' : '';
  const path = escape(m[3]).replace(/\*/g, '.*');
  return new RegExp(`^${scheme}://${host}${port}/${path}$`);
}
