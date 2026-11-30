/*
 * 资源加载溯源钩子（Cocos Creator 3.x）：记录"每个资源是被哪次请求、经哪条依赖链加载的"
 *
 * 本文件是唯一的一份源码，有两种执行方式：
 *   1. content script：vite.config.ts 在外面套一层"地址带 loadtrace 标记才启用"的判断，
 *      输出成 dist/load-trace.js，在页面主世界 document_start 执行（能记到启动期的加载）
 *   2. 面板注入：src/panel/load-trace-inspector.ts 用 ?raw 导入本文件，经 inspectedWindow.eval 执行
 * 执行时机任意：引擎已就绪就立即安装；还没就绪就拦住 window.cc 和 cc.assetManager 的赋值，
 * 在 new AssetManager() 那一刻同步装上，一定早于任何加载调用。重复执行没有副作用。
 *
 * 原理（三个钩子都挂在引擎公开对象上，不改引擎）
 *   1. assetManager.loadAny / preloadAny：记下调用栈，往 options 里塞 __loadTraceId__。
 *      引擎会把自定义 options 一路分发给每个 RequestItem.options，所以依赖资源也带着根请求的 id
 *   2. assetManager.pipeline / fetchPipeline 的第 2 节（load / fetch）：item 进来时记下它的父资源
 *   3. assetManager.parser.parse：标记哪个 item 真正解析了，用来和"命中缓存"区分
 *
 * 装好后 window.__loadTrace 上有：
 *   query(...tokens)  查加载流程，返回纯数据（面板用）；token = uuid / 路径 / 目录 / URL
 *   recent(n)         最近 n 次根请求
 *   status()          是否在记录、记录量
 *   report(...tokens) 同 query，但打印到控制台（直接在 Console 里粘贴本文件时用）
 *   clear() / on() / off()
 */
(function (root) {
    'use strict';

    // 状态码 → 文案。parsed 真正解析 / merged 并入在途的加载 / reused 复用已解析结果 / cached 命中缓存 / preload 只下载的预加载
    const STATE_TEXT = {
        parsed: '解析',
        merged: '并入在途的加载',
        reused: '复用已解析结果',
        cached: '命中缓存(未解析)',
        preload: '预加载(只下载)',
    };

    function install(am, js) {
        if (am.__loadTrace) { return am.__loadTrace; }

        const rootMap = new Map();      // 根请求 id → 记录
        const stackPool = new Map();    // 同一个调用点复用同一份栈字符串，省内存
        let seq = 0;

        const trace = {
            enabled: true,
            maxRoots: 5000,
            roots: [],                  // 根请求 { id, t, api, request, type, bundle, preset, isBundle, stack }
            parentOf: new Map(),        // 资源键 → Map(根请求 id → { key, parent, state })。资源键 = uuid，原生文件为 uuid@native
            since: Date.now(),          // 开始记录的时间（clear 会重置）
            evicted: 0,                 // 因超过 maxRoots 被淘汰的根请求条数
            query,
            recent,
            status,
            report,
            clear,
            on,
            off,
        };

        // ---------- 工具 ----------

        const brief = (value) => {
            let text;
            try { text = typeof value === 'string' ? value : JSON.stringify(value); } catch (e) { text = String(value); }
            if (text == null) { text = ''; }
            return text.length > 200 ? `${text.slice(0, 200)}…` : text;
        };
        const time = (t) => {
            const d = new Date(t);
            const p = (n, w) => String(n).padStart(w, '0');
            return `${p(d.getHours(), 2)}:${p(d.getMinutes(), 2)}:${p(d.getSeconds(), 2)}.${p(d.getMilliseconds(), 3)}`;
        };
        const decodeUuid = (s) => {
            try { return (typeof s === 'string' && s.length === 22) ? (am.utils.decodeUuid(s) || s) : s; } catch (e) { return s; }
        };
        // 资源键 → uuid（去掉 @native / @import，22 位压缩写法还原成完整写法，统一小写）。
        // 同一个资源按路径加载、作为依赖加载、出现在 URL 里时写法可能不同，比较和查路径都走这里
        const uuidOf = (key) => decodeUuid(String(key).replace(/@(native|import)$/i, '')).toLowerCase();
        // uuid 本体：再去掉 @f9941 这类子资源后缀。一张图的 SpriteFrame / Texture2D / ImageAsset 同属一个本体
        const baseOfUuid = (key) => uuidOf(key).replace(/@[0-9a-f]{5}$/i, '');
        const sameFamily = (key, base) => { const k = baseOfUuid(key); return k.startsWith(base) || base.startsWith(k); };

        // token → uuid 本体；认不出返回 ''
        // 第二条认 22 位压缩写法：前后不能紧挨着同类字符，免得把 URL 里 "目录两位/uuid" 连成一串
        const uuidBaseOf = (token) => {
            let m = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(token);
            if (m) { return m[0].toLowerCase(); }
            m = /(?<![0-9a-z+])[0-9a-f]{2}[0-9a-z+/]{20}(?![0-9a-z+/])/i.exec(token);
            if (m) {
                const decoded = decodeUuid(m[0]);
                if (decoded !== m[0]) { return baseOfUuid(decoded); }
            }
            m = /(?<![0-9a-z])[0-9a-f]{8}(?=@[0-9a-f]{5})/i.exec(token);
            return m ? m[0].toLowerCase() : '';
        };

        // uuid 本体 → { bundle, info }。按本体建索引，保证不同写法都能查到路径
        let infoIndex = null;
        let infoIndexCount = -1;
        const getInfo = (key) => {
            if (!infoIndex || infoIndexCount !== am.bundles.count) {
                infoIndex = new Map();
                am.bundles.forEach((bundle) => {
                    bundle.config.assetInfos.forEach((info, uuid) => {
                        const base = baseOfUuid(uuid);
                        if (!infoIndex.has(base) || info.path) { infoIndex.set(base, { bundle: bundle.name, info }); }
                    });
                });
                infoIndexCount = am.bundles.count;
            }
            return infoIndex.get(baseOfUuid(key)) || null;
        };
        const nameOf = (key) => {
            const isNative = /@native$/.test(key);
            const uuid = isNative ? key.slice(0, -7) : key;
            const hit = getInfo(uuid);
            const name = hit ? `${hit.bundle}:${hit.info.path || hit.info.url || uuid}` : uuid;
            let type = '';
            if (isNative) { type = '原生文件'; }
            else if (/@f9941$/i.test(uuid)) { type = 'SpriteFrame'; }
            else if (/@6c48a$/i.test(uuid)) { type = 'Texture2D'; }
            else if (hit && hit.info.ctor) { type = hit.info.ctor.name; }
            else {
                const asset = am.assets && am.assets.get ? am.assets.get(uuid) : null;
                if (asset && js && js.getClassName) { type = String(js.getClassName(asset)).replace(/^cc\./, ''); }
            }
            return type ? `${name} (${type})` : name;
        };

        // ---------- 钩子 ----------

        // 1. 根请求入口。bundle.load / loadDir / loadScene / preload*、loadRemote、loadBundle、director.loadScene 最后都调到这里
        for (const api of ['loadAny', 'preloadAny']) {
            const raw = am[api].bind(am);
            am[api] = function (requests, options, onProgress, onComplete) {
                let opts;
                if (options && typeof options === 'object') {
                    opts = options;
                } else if (arguments.length >= 4) {
                    opts = {};          // 有 options 槽位但传的是 null：原位补上
                    options = opts;
                } else {
                    opts = {};          // 没传 options：补一个，后面的参数整体后移一位
                    [options, onProgress, onComplete] = [opts, options, onProgress];
                }
                const id = ++seq;
                opts.__loadTraceId__ = id;   // 自定义 options 会被引擎一路分发给每个 RequestItem.options
                if (trace.enabled) {
                    while (trace.roots.length >= trace.maxRoots) { rootMap.delete(trace.roots.shift().id); trace.evicted++; }
                    // 去掉首行的 "Error" 和钩子自己的那两帧
                    const stack = (new Error().stack || '').split('\n')
                        .filter((line, i) => i > 0 && !/\[as (loadAny|preloadAny)\]/.test(line)).join('\n');
                    let shared = stackPool.get(stack);
                    if (shared === undefined) { stackPool.set(stack, stack); shared = stack; }
                    const record = {
                        id,
                        t: Date.now(),
                        api,
                        request: brief(requests),
                        type: opts.__requestType__ || '',
                        bundle: opts.bundle || '',
                        preset: opts.preset || '',
                        isBundle: opts.ext === 'bundle',
                        stack: shared,
                    };
                    trace.roots.push(record);
                    rootMap.set(id, record);
                }
                return raw(requests, options, onProgress, onComplete);
            };
        }

        // 2. item 进 load / fetch 时记下父资源。
        //    load.ts 的 loadDepends / fetch.ts 展开依赖前，会把父资源登记进 options.__exclude__，
        //    本次依赖列表的每一项都出自它的 getDepends，所以"从后往前，第一个依赖里含本 uuid 的"就是父。
        //    原生文件（@native）的父就是它自己这条 uuid。
        //    比较时保留 @f9941 这类子资源后缀：引用了某张图的 SpriteFrame，不等于引用了这张图本身
        const findParent = (item, exclude, keys) => {
            const uuid = uuidOf(item.uuid);
            for (let i = keys.length - 1; i >= 0; i--) {
                const key = keys[i];
                if (item.isNative ? uuidOf(key) === uuid : am.dependUtil.getDeps(key).some((dep) => uuidOf(dep) === uuid)) { return key; }
            }
            return '';
        };
        const hookSecondPipe = (pipeline) => {
            const pipes = pipeline.pipes;
            const raw = pipes[1];
            pipes[1] = function (task, done) {
                if (trace.enabled && task.options) {
                    const isRoot = !task.progress;      // 根任务的 progress 是在 load / fetch 内部才创建的
                    const exclude = task.options.__exclude__ || {};
                    const keys = isRoot ? [] : Object.keys(exclude);
                    const input = Array.isArray(task.input) ? task.input : [task.input];
                    for (const item of input) {
                        if (!item) { continue; }
                        const key = item.isNative ? `${item.uuid}@native` : item.uuid;
                        const tid = item.options.__loadTraceId__;
                        let touches = trace.parentOf.get(key);
                        if (!touches) { touches = new Map(); trace.parentOf.set(key, touches); }
                        // 同一次请求里，一个资源可能被多个父资源各自带出来一份（引擎让后到的并入先到的）。以先到的那份为准
                        if (touches.has(tid)) { continue; }
                        // 进来时本次请求里已经有一份在加载：这份是并入者，之后不会再走 parser.parse
                        const earlier = exclude[item.uuid];
                        const entry = { key, parent: isRoot ? '' : findParent(item, exclude, keys), state: '' };
                        if (!isRoot && !item.isNative && earlier && earlier.finish === false) { entry.state = 'merged'; }
                        touches.set(tid, entry);
                        item.options.__loadEntry__ = entry;   // parser.parse 的第 4 参就是它，用来回填解析状态
                    }
                }
                return raw(task, done);
            };
        };
        hookSecondPipe(am.pipeline);         // [preprocess, load]
        hookSecondPipe(am.fetchPipeline);    // [preprocess, fetch]

        // 3. load.ts 的 parse 管道对每个 item 调 parser.parse，第 4 参就是该 item 的 options
        const parser = am.parser;
        const rawParse = parser.parse.bind(parser);
        parser.parse = function (id, file, type, options, onComplete) {
            const entry = options && options.__loadEntry__;
            if (trace.enabled && entry && !entry.state) {
                entry.state = (parser._parsing && parser._parsing.get(id)) ? 'merged' : (am._parsed && am._parsed.get(id)) ? 'reused' : 'parsed';
            }
            return rawParse(id, file, type, options, onComplete);
        };

        // ---------- 查询 ----------

        const labelOf = (record) => {
            const r = record.request;
            const prefix = record.bundle && !/^[[{]/.test(r) ? `${record.bundle}:` : '';   // 数组 / 对象请求不拼 bundle 前缀
            if (record.api === 'preloadAny') {
                const api = record.type === 'dir' ? 'preloadDir' : /^\{"scene"/.test(r) ? 'preloadScene' : 'preload';
                return `${api}(${prefix}${r})`;
            }
            if (record.preset === 'remote') { return `loadRemote(${r})`; }
            if (record.isBundle) { return `loadBundle(${r})`; }
            if (/^\{"scene"/.test(r)) { return `loadScene(${r})`; }
            const api = record.type === 'dir' ? 'loadDir' : record.type === 'path' ? 'load' : 'loadAny';
            return `${api}(${prefix}${r})`;
        };

        // parsed 真正解析 / merged 并入在途的加载 / reused 复用已解析结果 / cached 命中缓存 / preload 只下载的预加载
        const stateKey = (entry, record) => {
            if (record.api === 'preloadAny') { return 'preload'; }
            return entry.state || 'cached';
        };

        // 从目标往上走到根：[目标, 父, 祖父, …, 根请求的那个资源]；null 表示那一层没有记录
        const chainOf = (tid, entry) => {
            const up = [entry.key];
            let cur = entry;
            for (let guard = 0; guard < 64; guard++) {
                if (cur.parent === '') { break; }
                up.push(cur.parent);
                const touches = trace.parentOf.get(cur.parent);
                cur = touches && touches.get(tid);
                if (!cur) { up.push(null); break; }
            }
            return up;
        };

        /** 单次查询内的调用栈去重：同一个调用点只回传一份 */
        const stackSink = () => {
            const list = [];
            const index = new Map();
            return {
                list,
                push: (stack) => {
                    if (!stack) { return -1; }
                    let i = index.get(stack);
                    if (i === undefined) { i = list.length; list.push(stack); index.set(stack, i); }
                    return i;
                },
            };
        };

        const makeTouch = (tid, entry, stacks) => {
            const record = rootMap.get(tid);
            return {
                tid,
                time: record ? record.t : 0,
                state: record ? stateKey(entry, record) : 'cached',
                request: record ? labelOf(record) : '',
                // 从根请求的资源一路写到目标资源；null 表示那一层没有记录
                chain: chainOf(tid, entry).reverse().map((k) => (k === null ? null : nameOf(k))),
                isRoot: entry.parent === '',
                missingRoot: !record,
                stack: record ? stacks.push(record.stack) : -1,
            };
        };

        /**
         * 查若干 token 的加载流程。
         * @param tokens uuid / 路径 / 目录 / URL
         * @param limit  每个 token 最多回传多少条记录（默认 500，超出截断并在 truncated 标记）
         */
        function query(tokens, limit) {
            const max = limit > 0 ? limit : 500;
            const stacks = stackSink();
            const list = Array.isArray(tokens) ? tokens : [tokens];
            const out = [];
            for (const raw of list) {
                if (raw == null || String(raw).trim() === '') { continue; }
                const r = resolveToken(String(raw).trim());
                // 同一显示名的资源并成一组，组内按时间排序；总条数超过上限时保留最早的
                const groups = [];
                let left = max;
                let truncated = false;
                for (const g of r.groups) {
                    const touches = new Map();      // 根请求 id → 记录项
                    for (const key of g.keys) {
                        for (const [tid, entry] of trace.parentOf.get(key)) { if (!touches.has(tid)) { touches.set(tid, entry); } }
                    }
                    const all = [...touches].map(([tid, entry]) => ({ tid, entry, t: rootMap.has(tid) ? rootMap.get(tid).t : 0 }))
                        .sort((a, b) => a.t - b.t);
                    let take = all;
                    if (all.length > left) { take = all.slice(0, left); truncated = true; }
                    left -= take.length;
                    groups.push({ name: g.name, total: all.length, truncated: take.length < all.length, touches: take.map((x) => makeTouch(x.tid, x.entry, stacks)) });
                }
                out.push({
                    token: r.token,
                    resolved: r.resolved,
                    note: r.note,
                    groups,
                    truncated,
                    related: r.related.filter((x) => !r.listed.has(x.tid)).map((x) => ({ tid: x.id, time: x.t, request: labelOf(x), stack: stacks.push(x.stack) })),
                });
            }
            return { stacks: stacks.list, tokens: out };
        }

        /** 最近 count 次根请求（新的在前） */
        function recent(count) {
            const n = count > 0 ? Math.min(count, 500) : 50;
            const stacks = stackSink();
            const items = [];
            for (let i = trace.roots.length - 1; i >= 0 && items.length < n; i--) {
                const r = trace.roots[i];
                items.push({ tid: r.id, time: r.t, request: labelOf(r), stack: stacks.push(r.stack) });
            }
            return { stacks: stacks.list, items };
        }

        function status() {
            return {
                installed: true,
                enabled: trace.enabled,
                roots: trace.roots.length,
                assets: trace.parentOf.size,
                since: trace.since,
                evicted: trace.evicted,
            };
        }

        // token → { token, resolved, note, groups: [{ name, keys, first }], related: 根请求[], listed: 上面出现过的根请求 id }
        function resolveToken(token) {
            const bases = new Set();
            am.bundles.forEach((bundle) => {
                for (const info of bundle.getDirWithPath(token, null, [])) { bases.add(baseOfUuid(info.uuid)); }
            });
            const fromUuid = uuidBaseOf(token);
            if (fromUuid) { bases.add(fromUuid); }
            // 远程地址这类既不是路径也不是 uuid 的，直接按键匹配
            const explicit = [];
            for (const key of trace.parentOf.keys()) {
                if (key === token || key === `${token}@native`) { explicit.push(key); }
            }
            const out = { token, resolved: !!(bases.size || explicit.length), note: '', groups: [], related: [], listed: new Set() };
            if (out.resolved) {
                // 命中的资源按显示名归组：同一个资源可能以不同 uuid 写法被记成了几个键
                const groups = new Map();
                for (const key of trace.parentOf.keys()) {
                    let hit = explicit.indexOf(key) >= 0;
                    for (const base of bases) { if (sameFamily(key, base)) { hit = true; } }
                    if (!hit) { continue; }
                    const name = nameOf(key);
                    let group = groups.get(name);
                    if (!group) { group = { name, keys: [], first: Infinity }; groups.set(name, group); }
                    group.keys.push(key);
                    for (const tid of trace.parentOf.get(key).keys()) {
                        const record = rootMap.get(tid);
                        if (record && record.t < group.first) { group.first = record.t; }
                        out.listed.add(tid);
                    }
                }
                out.groups = [...groups.values()].sort((a, b) => a.first - b.first);
                out.note = out.groups.length ? '' : '安装之后没有被任何请求带起过';
            } else {
                out.note = '没认出是路径还是 uuid，也没有同名的远程地址记录';
            }
            // 请求参数里直接写了这个 token、但没在上面出现的根请求。多半是失败的请求（路径不存在时走不到 load 管道），
            // 也可能是只下载了、没解析的预加载
            for (const record of trace.roots) {
                if (!out.listed.has(record.id) && record.request.indexOf(token) >= 0) { out.related.push(record); }
            }
            if (!out.resolved && out.related.length) {
                out.note = '没有被任何资源带起（路径不存在、加载失败，或只是预加载）';
            }
            return out;
        }

        /** 同 query，但打印到控制台 */
        function report(...tokens) {
            if (!tokens.length) {
                const s = status();
                console.log(`[load-trace] ${s.enabled ? '记录中' : '已暂停'}。根请求 ${s.roots} 条，资源 ${s.assets} 个。__loadTrace.report("路径或uuid", ...) 查看加载流程`);
                return;
            }
            const data = query(tokens, 2000);
            for (const t of data.tokens) {
                console.group(`%c[load-trace] ${t.token}`, 'color:#0066cc;font-weight:bold');
                if (!t.resolved || !t.groups.length) { console.log(t.note); }
                for (const g of t.groups) {
                    console.group(`▶ ${g.name}   ${g.total} 次${g.truncated ? '（只显示前 ' + g.touches.length + ' 条）' : ''}`);
                    for (const x of g.touches) {
                        const via = x.chain.map((k) => (k === null ? '→ ?(记录缺失)' : `→ ${k}`)).join(' ');
                        const head = x.missingRoot ? `#${x.tid} 根请求记录已不在（超过保留上限，或是安装前发起的）` : `[${time(x.time)}] #${x.tid}`;
                        console.log(`${head} ${STATE_TEXT[x.state]}  ${x.request} ${via}${x.isRoot ? '   ← 它就是根请求' : ''}`);
                        if (x.stack >= 0) { console.log(data.stacks[x.stack]); }
                    }
                    console.groupEnd();
                }
                for (const x of t.related) {
                    console.log(`[${time(x.time)}] #${x.tid} ${x.request}   ← 请求参数里含有 "${t.token}"`);
                    console.log(data.stacks[x.stack]);
                }
                console.groupEnd();
            }
        }

        function clear() {
            trace.roots.length = 0;
            rootMap.clear();
            trace.parentOf.clear();
            stackPool.clear();
            trace.since = Date.now();
            trace.evicted = 0;
        }
        function on() { trace.enabled = true; }
        function off() { trace.enabled = false; }

        am.__loadTrace = trace;
        root.__loadTrace = trace;
        return trace;
    }

    const hasEngine = (cc) => !!(cc && cc.assetManager && typeof cc.assetManager.loadAny === 'function');

    // cc 已经挂到 window 上、但 assetManager 还没造出来：拦住这次赋值。
    // 引擎包里 `_global.cc = legacyCC` 在前（global-exports.ts），`legacyCC.assetManager = new AssetManager()` 在后（asset-manager.ts），
    // 所以在 setter 里安装，一定早于任何加载调用。拦截失败（对象不可扩展等）返回 false，交给轮询兜底
    function armAssetManager(cc) {
        if (hasEngine(cc)) { install(cc.assetManager, cc.js); return true; }
        try {
            let current;
            Object.defineProperty(cc, 'assetManager', {
                configurable: true,
                enumerable: true,
                get: function () { return current; },
                set: function (v) {
                    current = v;
                    Object.defineProperty(cc, 'assetManager', { value: v, writable: true, configurable: true, enumerable: true });
                    if (hasEngine(cc)) { install(v, cc.js); }
                },
            });
            return true;
        } catch (e) {
            return false;
        }
    }

    // 轮询兜底：上面的拦截没生效时（比如页面用 defineProperty 定义 cc），隔一会儿再看一次
    function pollUntilReady(timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        const tick = () => {
            const cc = root.cc;
            if (hasEngine(cc)) { install(cc.assetManager, cc.js); return; }
            if (!root.__loadTrace && Date.now() < deadline) { setTimeout(tick, 16); }
        };
        setTimeout(tick, 16);
    }

    (function boot() {
        const cc = root.cc;
        if (hasEngine(cc)) { install(cc.assetManager, cc.js); return; }
        if (cc && typeof cc === 'object') {
            armAssetManager(cc);
        } else if (cc === undefined) {
            // 引擎还没把 cc 挂出来：拦住 window.cc 的赋值
            try {
                let current;
                Object.defineProperty(root, 'cc', {
                    configurable: true,
                    enumerable: true,
                    get: function () { return current; },
                    set: function (v) {
                        current = v;
                        Object.defineProperty(root, 'cc', { value: v, writable: true, configurable: true, enumerable: true });
                        if (v && typeof v === 'object') { armAssetManager(v); }
                    },
                });
            } catch (e) {
                // 定义不了就算了，还有轮询兜底
            }
        }
        pollUntilReady(60000);
    })();
})(typeof window !== 'undefined' ? window : globalThis);
