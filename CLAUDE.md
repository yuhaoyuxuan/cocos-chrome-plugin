# CLAUDE.md — 项目上下文记忆

> 本文件是给 AI 助手（和新人）的项目脉络速查。新会话请**先读本文件**，
> 再读 `README.md` 和源码，可快速接手。本项目所有重要决策、踩过的坑、
> 演进历史都在这里。

## 一句话简介

Chrome DevTools 扩展，调试 **Cocos Creator 3.x** 网页游戏。三个 Tab：
「节点树」（查看并编辑场景节点树）、「资源缓存」（查看/释放 assetManager 缓存的资源）、
「加载溯源」（查某个资源是被哪次请求、经哪条依赖链加载的）。

- 目标引擎：Cocos Creator **3.x**（用户实际用 3.5.2，引擎源码在 `D:\wzy\client\3.5.2-client\creator-engine`）
- 技术栈：TypeScript + Vite + Chrome MV3，无第三方 UI 库
- 构建：`npm run build` → 产物在 `dist/`，到 `chrome://extensions` 加载 `dist/`

## 架构核心（最重要的 6 件事）

### 1. 跨世界访问 window.cc：用 inspectedWindow.eval
Content script 在隔离世界，**无法**访问页面 `window.cc`。本扩展用
`chrome.devtools.inspectedWindow.eval()`——它天然在被检查页面的**主世界**执行，
直接访问 `window.cc`，无需 background / 跨世界消息。
返回值必须可 JSON 序列化，所以注入脚本里把节点树/资源"拍平"成纯对象。
这是 React/Vue DevTools 的同一套机制。
唯一的例外是「加载溯源」：它另有一个 `world: "MAIN"` 的 content script（见第 6 条），
因为 eval 只能在 DevTools 打开之后执行，赶不上页面启动期的加载。

### 2. 两个数据视图共享同一套基础设施
- `cocos-inspector.ts`：节点序列化脚本（遍历 `cc.director.getScene()`）+ 字段写回脚本
  + 存为全局变量脚本（按 uuid 找到节点 / 按下标取它上面的组件，挂到页面的 `window.tempN`）
- `assets-inspector.ts`：资源序列化脚本（遍历 `cc.assetManager.assets`）+ 释放脚本
- 两者都用 `inspectedWindow.eval`，UI 都用左右分栏 + 搜索 + 轮询，复用 panel.ts 的状态管理

### 3. 字段编辑器注册表（节点属性可编辑的核心设计）
节点详情面板（`details.ts`）顶部有一个 `EDITABLE_FIELDS` 注册表：
```ts
const EDITABLE_FIELDS: Record<string, FieldSpec[]> = { Sprite:[...], Label:[...], ... }
```
- 声明"组件 → 可编辑字段（控件类型+选项）"
- `renderComponent` 按注册表自动渲染控件，未登记字段退回只读表格
- 写回脚本 `handleComponentPath` 通用化：按 `<类名小写>.<字段>` 路径自动找到组件并赋值
- **给任何组件加可编辑属性只需在注册表加一行**，无需改写回脚本

### 4. 树默认全折叠 + 选中路径自动展开
节点树不是默认展开根+一层，而是**默认全折叠**。选中节点时自动展开从根到它的祖先链。
用户手动展开的节点记入 `expanded` 集合，跨刷新保持。

### 5. 两种刷新路径分离
- 手动刷新（按钮/R）：重置选中，全新状态
- 轮询刷新（可选开关 + 间隔档位）：**智能保留状态**——保留选中、保留展开（节点树 `expanded` Set +
  详情面板 `expandedComps` Set）、保留滚动位置、用户正在编辑输入框时跳过本次详情刷新
- 轮询按**当前激活 Tab** 工作

### 6. 加载溯源：同一份钩子源码、两条注入路径
钩子源码只有一份：`src/inject/load-trace.js`（真实的 JS 文件，**不是**模板字符串，所以里面的正则不用双写反斜杠）。
- **面板注入**：`load-trace-inspector.ts` 用 `?raw` 把它读成字符串，经 `inspectedWindow.eval` 执行。
  切到「加载溯源」Tab 时装上，只能记到之后的加载
- **content script**：`vite.config.ts` 在它外面套一层判断后输出成 `dist/load-trace.js`，
  manifest 里声明 `run_at: document_start` + `world: MAIN`，在页面脚本之前执行，能记到启动期的加载
- **默认不启用**：只有页面地址带 `loadtrace` 标记（如 `…/#loadtrace`）才布防，否则每次打开页面都在后台记录，
  会干扰性能和内存测量。面板的「从头记录」按钮负责加上标记并刷新
- **任意时机执行都行**：引擎已就绪就立即装；没就绪就拦住 `window.cc` 的赋值，再拦 `cc.assetManager` 的赋值，
  在 `new AssetManager()` 那一刻同步装好，一定早于任何加载调用；另有轮询兜底。重复执行没有副作用
- 钩子原理（三个钩子都挂在引擎公开对象上）：`assetManager.loadAny/preloadAny` 入口记调用栈、往 options 里塞
  `__loadTraceId__`（引擎会把自定义 options 分发给每个 RequestItem，依赖资源也带着根请求的 id）；
  `pipeline/fetchPipeline` 的第 2 节记每个 item 的父资源；`parser.parse` 标记哪份真正解析了
- 面板通过 `window.__loadTrace` 的 `query()/recent()/status()/clear()/on()/off()` 读写，回传的都是纯 JSON；
  调用栈在一次结果里去重放在 `stacks` 数组，各行只带下标

## 文件结构与职责

```
根目录：
  devtools.html / devtools.ts   DevTools 入口，注册"Cocos"面板
  panel.html                    面板页（工具条 + Tab 条 + 三视图）
  vite.config.ts                多 HTML 入口构建，base:'./'；另输出 dist/load-trace.js（content script）
  package.json                  vite + typescript + @types/chrome
public/
  manifest.json                 MV3 清单；content_scripts 声明加载溯源的 content script
                                （matches 决定哪些页面能记到启动期，默认 localhost / 127.0.0.1 / file）
src/
  vite-env.d.ts                 vite/client 类型（?raw 导入）
  types.ts                      所有类型：SerializedNode/ComponentInfo/
                                FieldSpec/AssetSnapshot/AssetPreview/NodeFieldPath/Load* 等
  inject/load-trace.js          ★加载溯源钩子源码（纯 JS，一份源码两条注入路径）
  devtools/devtools.ts          chrome.devtools.panels.create 注册面板
  panel/
    panel.ts                    ★入口：Tab切换/刷新/搜索/选中/编辑写回/存为全局变量/轮询/预览缓存/动态图集/加载溯源
    panel.css                   深色主题 + Tab + 分栏 + Inspector 控件 + 预览图 + 加载溯源
    tree.ts                     节点树渲染（选中/过滤/折叠保持/选中路径展开）
    details.ts                  节点详情：EDITABLE_FIELDS注册表 + 通用renderComponent
                                + 组件展开状态持久化(expandedComps Set, 轮询刷新保持)
                                + 节点头部和每个组件头部的「存储为全局变量」按钮、已存变量名
                                （面板状态 storedVars 在 panel.ts，key 见 details.ts 的 storeKey）
    cocos-inspector.ts          节点序列化脚本 + 字段写回脚本(setNodeField) + 存为全局变量脚本(storeAsGlobal)
    assets-view.ts              资源视图：分组树(类型/bundle/远程/动态图集)+详情+预览图+释放按钮+「谁加载的」
    assets-inspector.ts         资源序列化脚本(含远程资源识别) + 释放脚本 + 预览图提取脚本
                                (Texture/SpriteFrame/ImageAsset 预览 fetchAssetPreview
                                + 动态图集预览 fetchAtlasPreview) + 动态图集序列化/重置脚本
    load-trace-inspector.ts     加载溯源的 eval 封装：安装钩子 / query / recent / 状态 / 暂停恢复 / 清空 /
                                带标记刷新 / 判断页面在不在 content script 匹配范围
    load-trace-view.ts          加载溯源视图：状态栏 + 按 token / 资源分组的记录行 + 可展开的调用栈
```

## 关键技术陷阱（踩过的坑，别再踩）

### ⚠️ Cocos 3.x 引擎 API 细节
1. **节点子项字段双保险**：用 `n.children || n._children`。3.x 公开是 `children`，
   部分场景能见到私有 `_children`。
2. **3.8.4+ setter 陷阱**：必须把新值传给 setter（`setPosition`/`setScale`/
   `setRotationFromEuler`），**不能**修改 readonly 返回的 Vec3 再赋值，否则不触发
   dirty flag、渲染不更新。本扩展每次都构造新值传给 setter。
3. **资源引用计数字段是 `_ref`，不是 `_reference`**。公开 getter 是 `refCount`。
   `addRef()`/`decRef()` 操作的就是 `_ref`。曾因读 `_reference`（不存在）导致永远显示 0。
4. **资源的 `name` 通常为空**：资源用 `_uuid` 标识，`_name` 不参与序列化，加载时
   引擎不赋值。显示可读名要用 uuid 反查 bundle config 的 `path`。
5. **rotation 是 Quat**：序列化时用 `node.eulerAngles` 转欧拉角，写回时 `setRotationFromEuler`。
6. **bundle 归属判定**：单个 Asset 不记录所属 bundle。要遍历每个 bundle 的
   `config.assetInfos`（uuid→info）建倒排索引来判定。`bundle.getAssetInfo(uuid)` 查这个。
7. **资源释放**：`cc.assetManager.releaseAsset(asset)` 需传 asset 实例，eval 时只有
   uuid，脚本里先 `assets.get(uuid)` 取出再 release。
8. **组件序列化**：用 `n.components || n._components`，类名取
   `constructor.name || __classname__`，去掉 `cc.` 前缀。
9. **资源内存估算无官方 API**：Cocos 资源不暴露"占用字节"。扩展按 `constructor.name` 分发
   估算（见 assets-inspector.ts 的 `getMemory`）：Texture 优先用引擎 `cc.gfx.FormatSize(format,w,h,1)`
   （正确处理压缩纹理块大小），不可用回退 `width×height×bytesPerPixel(format)`；`bytesPerPixel` 查引擎
   内置 `cc.gfx.FormatInfos[format].size`（数组索引=gfx.Format 枚举值，从 UNKNOWN=0 起）。
   AudioBuffer 用 `length×声道×4`；Material/JSON/Font/Mesh 等无法可靠估算返回 0（前端显示 `—`）。
   **⚠️ 切勿硬编码 gfx.Format 枚举值**：曾因把 RGB16F(=21) 的 size 6 错填到枚举值 35（实为 RGB5A1），
   导致 RGBA8 纹理按 6 字节算偏大 50%（1450×1622 显示 13.5MB 而非 8.96MB）。一律用 `cc.gfx.FormatInfos`
   或 `cc.gfx.FormatSize`，枚举值以引擎源码 cocos/core/gfx/base/define.ts 为准。不含 mipmap 链占用。
   **⚠️ 取纹理 format 用公开 `getPixelFormat()`，不要用 `getGFXFormat()`**：引擎 TextureBase 只暴露
   `protected _getGFXFormat()`（运行时未必可访问），曾误用导致 DynamicAtlasTexture 算成 RGB32F(size=12)，
   2048×2048 显示 48MB（应为 16MB）。正确做法：调公开的 `tex.getPixelFormat()`（= `_format`，PixelFormat 枚举），
   再传给 `cc.gfx.FormatSize`。
10. **纹理预览取图（Texture2D → dataURL）**：Texture2D 无 `exportToDataUrl`/`getImageData` 方法。
    取 HTML 图像源走多条路径兜底（见 assets-inspector.ts 的 `EXTRACT_PREVIEW_SCRIPT`）：
    `getHtmlElementObj()`（deprecated 但 web 端从图片加载的纹理 level-0 通常是 HTMLImageElement）
    → `texture.image.data`（ImageAsset 持有的 HTML 元素）→ `mipmaps[0].data`。拿到后画到 maxDim=256
    的临时 canvas 再 `toDataURL('image/png')`（控制体积）。**压缩纹理 level-0 非 HTML 元素**（纯 ArrayBuffer），
    所有路径拿不到 src，返回 `dataUrl:null` 由前端显示「无法提取预览」。**SpriteFrame** 需先经
    `texture` getter 取底层 Texture2D，再用 `_rect` 做 9 参 drawImage 裁剪只显示帧区域。
    **必须懒加载**：预览不进 `SerializedAsset` 快照（否则每次轮询都全量 toDataURL，量大爆炸），
    由 panel.ts 的 `previewCache`（Map）缓存，选中时按 uuid 单次 eval；手动刷新清空（纹理可能已变），
    轮询不清空。**防竞态**：eval 完成后要校验 `selectedAssetUuid === uuid` 再重渲染，避免用户切换选中后渲染陈旧预览。
    MV3 默认 CSP 只限制 script/object，img 的 dataURL 不受影响，无需改 manifest。
11. **动态图集预览必须走 GPU 回读**：动态图集纹理（`DynamicAtlasTexture`）是 GPU 端动态合成的
    （`drawTextureAt` → `copyTexImagesToTexture`），**没有 HTML 图像源**（`getHtmlElementObj()` 返回 null），
    无法复用普通纹理预览路径。必须走 GFX 层：`tex.getGFXTexture()` 拿 GFX 纹理 →
    `cc.director.root.device.copyTextureToBuffers(gfxTex, [Uint8Array], [region])` 回读 RGBA8 →
    `new ImageData(new Uint8ClampedArray(buf.buffer), w, h)` → 临时 canvas `putImageData`（原图）→
    缩放 canvas `drawImage`（256px）→ `toDataURL`。`BufferTextureCopy` region 字段：
    `{ texOffset:{x,y}, texExtent:{width,height}, texSubres:{mipLevel,faceIndex} }`。
    **独立于 `fetchAssetPreview`**（见 assets-inspector.ts 的 `EXTRACT_ATLAS_PREVIEW_SCRIPT`），
    因为取图原理不同。**回读失败兜底**：`copyTextureToBuffers` 在个别 WebGL 环境/纹理格式会抛错，
    try/catch 返回 `dataUrl:null` 由前端显示「GPU 回读失败」。缓存 key 用图集 index（非 uuid），
    手动刷新/reset 清空。
12. **远程加载的资源怎么存**（3.5.2 源码在 `cocos/core/asset-manager/`——注意是 core 下，不是 asset 下）：
    分两种形态。① **远程 Bundle**：构建时勾选"配置为远程包"的名字记在
    `assetManager.downloader.remoteBundles`，实际地址 = `remoteServerAddress + 'remote/' + 名字`；
    或者 `loadBundle` 直接传了完整地址。`bundle.base`（= `config.base`）是它的加载根目录，取值为
    绝对地址 / `remote/<名字>/` /（本地的）`assets/<名字>/`。判定"远程"三条任一满足：名字在
    `remoteBundles` 里、`base` 是绝对地址、`base` 以 `remote/` 开头。Bundle 里的资源照常按真实 uuid
    缓存，和本地资源没区别。② **URL 直载**：`assetManager.loadRemote(url)` 的资源以 **URL 本身做缓存
    key 和 `_uuid`**（`factory.create` 里 `result._uuid = id`），不属于任何 Bundle（Bundle 维度里落到
    `(unbundled)`）。图片进缓存的是 **`ImageAsset`**（不是 Texture/SpriteFrame），图源在 `asset.data`；
    内存按 宽×高×4 估算，压缩格式（`isCompressed`）交给 `FormatSize`。注意 `(unbundled)` ≠ 远程
    （用户脚本手动 `assets.add` 的也在里面），所以 URL 直载的判定是"不属于任何 Bundle + 不是标准 uuid
    + 形如地址"。这类资源没有可读名，显示名取 URL 的文件名（去掉 query/hash）；过长的地址
    （data: 内联图的 base64）必须截短，否则快照体积膨胀。

### ⚠️ Chrome 扩展 / TypeScript 细节
1. **vite base 必须 `./`**：否则 chrome-extension:// 协议下资源路径错误。
2. **视图切换 CSS 特异性**：`.view{display:none}` 会被同特异性的 `.layout{display:flex}`
   覆盖。要用 `.view.layout`（双类，特异性更高）确保 display:none 生效。
3. **联合类型 keydown 监听器**：`HTMLInputElement|HTMLTextAreaElement` 联合上
   addEventListener('keydown') 会退化为 Event 参数，需 `as HTMLElement` 窄化。
4. **叶子节点也要绑事件**：树渲染时无子节点不能 `return` 早退，否则行没绑定点击事件
   无法选中——选中和折叠逻辑要解耦。
5. **详情面板组件展开状态必须持久化到模块级集合**：`details.ts` 的 `renderComponent` 里
   组件展开/折叠状态如果只存在 DOM 的 `body.hidden` 上，轮询刷新时 `rerenderDetails()` →
   `renderDetails()` → `container.replaceChildren()` 整体重建 DOM，每个组件都以 `body.hidden=true`
   重新创建，刚展开的组件会被重新折叠。`isDetailsEditing()` 只挡 input 获焦的情况，点组件头部
   （仅展开、无 input 获焦）挡不住。正确做法：用一个模块级 `expandedComps: Set<string>`（key=组件名）
   持久化展开状态，初始 `body.hidden` 读自该集合，点击头部时同步 add/delete。**切换到不同节点时
   要 `expandedComps.clear()`**（用 `lastRenderedUuid` 守卫），否则上一节点展开的组件会串到新节点
   （节点 A 的 Sprite 展开了，选节点 B 的 Sprite 不该被自动展开）。与节点树的 `expanded` Set 同理。
6. **注入脚本是 TS 模板字符串，正则里的反斜杠要特别小心**：单写 `\.`、`\/`、`\d` 会被模板字符串
   当成转义序列吃掉（`\.` 变成 `.`），正则含义悄悄改变且**不报错**。两种正确写法：双反斜杠
   （`cocos-inspector.ts` 里的 `/^comp\\.(.+?)\\.enabled$/`），或者干脆不用反斜杠
   （`assets-inspector.ts` 远程判定里的 `[.]`、`indexOf('/')`、`indexOf('://')`）。
7. **左侧栏宽度目前由内容撑开**（分隔条拖拽不生效的原因，见"已知限制"）：改左栏里的内容
   （如加宽分组切换条）会直接改变左栏宽度，验证布局时别以为左栏是固定 45%。
8. **`chrome.devtools.inspectedWindow` 没有 `onReload` / `onNavigated`**（@types 里也没有）。要知道被检查页面
   刷新或跳转了，用 `chrome.devtools.network.onNavigated`。
9. **只改 hash 的 `location.replace` / `location.href = '…#x'` 是同文档跳转，不会刷新页面**。「从头记录」要先
   `history.replaceState` 把标记写进地址栏，再 `location.reload()`。
10. **用 `?raw` 把真实 JS 文件当注入脚本**：`src/inject/load-trace.js` 走这条路，正则按平常写法即可，
    不受第 6 条转义问题的影响；同一份文件再由 vite 插件输出成 content script。需要 `src/vite-env.d.ts`。
11. **content script 外壳是 `vite.config.ts` 里拼出来的字符串，里面不能有反斜杠**：地址标记的正则写成
    `/(?:^|[?#&])loadtrace(?:[&#=]|$)/` 这种不含反斜杠的形式。
12. **点完会整体重绘的行，别用 Playwright 定位器去点**（自动化验证时）：行被 `replaceChildren` 换掉后，定位器的
    点击后置检查会超时，但点击其实已经生效。改用坐标点击（`tab.cua.click`）或在页面里派发事件。
    另外 `locator.fill('')` 是空操作，清空输入框要全选后删除。
13. **详情面板里要跨轮询保留的反馈，必须记在模块级状态里**：轮询每轮 `rerenderDetails()` 都会 `replaceChildren`
    重建详情 DOM，只写在 DOM 上的反馈（如按钮旁的「已存为 temp1」）下一轮就没了，状态栏文案也会被「轮询中」覆盖。
    「存储为全局变量」的变量名记在 panel.ts 的 `storedVars`（key → 变量名；节点和每个组件各一个 key，
    见 details.ts 的 `storeKey`），由 `renderDetails` 画到对应按钮旁；
    存成功后主动 `rerenderDetails()` 一次让它立刻出现。**页面刷新/跳转时要清空**（挂了 `network.onNavigated`）：
    重进同一个场景时节点的 uuid 不变，不清会显示已经失效的变量名。
14. **往注入脚本的模板里塞 JSON，`String.replace` 的替换值要用函数给**（`str.replace('__PAYLOAD__', () => json)`）：
    替换值是字符串时，里面的 `$$` / `$&` / `` $` `` / `$'` 会被 `replace` 当成特殊模式改写，不报错。
    （`buildSetFieldScript` 仍是字符串替换的写法：往 Label/RichText 里写含 `$$`、`$&` 的文本会被改掉，尚未修。）
15. **组件靠下标定位，不靠类名**：`ComponentInfo.index` 是它在节点 `components` 数组里的位置（序列化脚本下发），
    「存储为全局变量」按下标取，再核对类名（面板里的下标是上次刷新时的，期间增删过组件就会错位）。
    类名核对只能挡住"指到了别的类"，挡不住"指到了同类的另一个实例"。`getComponent('cc.X')` / `node.getComponent(cc.X)`
    只按类名找，节点上有同类的多个组件时只会拿到第一个——写回脚本目前就是这样（已知限制）。

### ⚠️ 加载溯源钩子的引擎依据（3.5.2 源码 + 真实引擎包核实过）
1. **引擎包里 `_global.cc = legacyCC` 在前**（`cocos/core/global-exports.ts`，预览用的 bundled/index.js 第 6465 行），
   **`legacyCC.assetManager = new AssetManager()` 在后**（`core/asset-manager/asset-manager.ts`，第 87379 行）。
   所以在 document_start 拦住 `window.cc` 的赋值、再拦 `assetManager` 的赋值，就能在引擎模块求值期间同步装好钩子。
2. **所有加载 API 汇入 `assetManager.loadAny / preloadAny`**：bundle.load / loadDir / loadScene / preload*、
   loadRemote、loadBundle、director.loadScene 最后都调它们。`preloadAny` 走 fetchPipeline，只下载不解析。
3. **自定义 options 会一路分发给每个 `RequestItem.options`**（preprocess → url-transformer 的 `js.addon` →
   loadDepends 复用 task.options），`parser.parse` 的第 4 参就是它。钩子靠它把根请求 id 带到依赖资源上。
4. **依赖子任务进第 2 节管道时，父资源已经登记在 `task.options.__exclude__`**（load 管线里值是
   `{content, finish, callbacks}`，fetch 管线里是 `true`），`dependUtil.getDeps(父)` 含子 uuid——靠这两点反查父资源。
   `task.progress` 只有根任务进第 2 节时为空，可用来区分根请求和依赖。
5. **同一次请求里，一个依赖会被多个父资源各带出一份**（每个 `loadDepends` 用全新的 exclude），引擎让后到的并入
   先到的。所以记父资源必须"先到为准"，解析状态也要挂在先到的那份 item 上，否则依赖链会挂到后一个父资源上。
6. **找父资源时要保留 `@f9941` / `@6c48a` 子资源后缀做精确比较**：引用了某张图的 SpriteFrame ≠ 引用了这张图本体，
   否则原生文件（`@native`）会错挂到同一张图的 SpriteFrame 下。
7. **编辑器预览里同一个资源有两种 uuid 写法**：`processOptions` 在 EDITOR 下直接返回，按路径加载的 item 用配置里的
   22 位压缩写法，作为依赖加载的被 `decodeUuid` 成完整写法（原生文件的 uuid 也会被 decode）。引擎因此会把同一个
   资源按两种写法各解析一次（引擎行为，不是钩子的问题）。钩子里比较 uuid 一律先去掉 `@native/@import`、还原 22 位、
   转小写；报告按显示名归组。构建产物里全是完整写法，没有这个现象。
8. **`loadRemote` 命中缓存时引擎直接返回，不经过 `loadAny`**，钩子看不到（那也不是一次真正的加载）。
9. **`loadAny` 的参数重载**：调用方没传 options 时，补一个对象、后面的参数整体后移一位；但实参 ≥ 4 个且第 2 个是
   null 时必须原位替换（那是 progress / complete 的位置，不能后移）。

## 已实现能力清单（当前状态）

### 节点树 Tab
- 场景节点树（默认全折叠 + 选中路径自动展开）
- 可编辑 Node 属性：active/name/layer/position/rotation/scale（失焦/Enter 写回）
- 可编辑 UITransform：ContentSize/AnchorPoint
- 可编辑组件属性（EDITABLE_FIELDS 注册表）：
  - Sprite：color(拾色器+Alpha)/type/sizeMode(下拉)/trim(复选框)
  - Label：string/fontSize/color/lineHeight/HAlign/VAlign/Overflow
  - RichText：string(多行)/fontSize/maxWidth/lineHeight
  - Widget：四边距离 + 四对齐开关
  - Layout：type/spacing/padding
  - UIOpacity：opacity
- 每个组件头部 enable 复选框
- **组件展开/折叠跨轮询刷新保持**（模块级 `expandedComps` Set，切换节点清空避免串台）
- 资源引用字段(spriteFrame/font)只读
- **存储为全局变量**：节点头部 + 每个组件头部都有按钮，一键把该节点 / 该组件实例存成页面的 `window.temp1` / `temp2` …
  （命名规则同 DevTools 的 Store as global variable；用 `in window` 判断占用，不覆盖已有的 `tempN`），Console 打一行提示，
  之后可在 Console 里直接用；变量名显示在对应按钮旁，轮询刷新保持，页面跳转后清空

### 资源缓存 Tab
- 遍历 cc.assetManager.assets，按类型/Bundle/**动态图集**/**远程**四种分组维度切换
- 资源名用 uuid 反查 bundle config path（不显示 unnamed）；URL 直载的资源显示地址里的文件名
- 引用计数(refCount)、依赖数、bundle 归属
- **估算占用内存（memory）**：按 constructor.name 分发——Texture=FormatSize(format,w,h)（format 取
  公开 `getPixelFormat()`）、RenderTexture=宽×高×4、ImageAsset=宽×高×4（压缩格式走 FormatSize）、
  AudioBuffer=length×声道×4、AudioClip 汇总 _buffers；其余返回 0
- **按内存排序**：工具条「排序」段控件切「默认（加载顺序）/ 内存（组内降序）」
- **分组行汇总**：数量后追加该组总内存（如 `· 8.3 MB`）
- **纹理预览（懒加载）**：选中 Texture/Texture2D/TextureCube/SpriteFrame/ImageAsset 时详情顶部显示缩略图
  （棋盘格背景看清 alpha）；SpriteFrame 按 `_rect` 裁剪只显示帧区域；ImageAsset 取 `asset.data`；
  压缩纹理显示「无法提取预览」
- **动态图集维度**：遍历 `cc.internal.dynamicAtlasManager._atlases`，两级树 atlas→frames（_innerSpriteFrames），
  按内存降序；未启用显示占位；切到该维度懒拉取；整包 reset 释放（引擎无法单个释放）
- **动态图集预览（GPU 回读）**：选中图集时详情顶部显示合并大纹理预览；走 `getGFXTexture()` →
  `device.copyTextureToBuffers` 回读 RGBA8 → ImageData → canvas；独立于普通纹理预览（HTML 源）；
  回读失败显示提示；面板级 `Map<index>` 缓存，手动刷新清空
- **远程维度**（和类型/Bundle 共用 `AssetSnapshot`，不额外 eval）：只列远程加载的资源——
  🌐 远程 Bundle 每个一组（已加载的都列出，哪怕还没缓存资源），展开后首行是加载根地址
  `bundle.base`；🔗 URL 直载（loadRemote）归入最后一组。详情里 `source` 行标明来源，
  URL 直载显示完整地址，远程 Bundle 显示加载根地址。没有远程资源时显示占位
- 资源详情面板（含 memory 行 + 预览图；uuid 显示完整值，窄面板下自动折行）+ 释放资源按钮(releaseAsset)
- 搜索/轮询/分栏与节点树一致

### 加载溯源 Tab
查"某个资源是被哪次请求、经哪条依赖链加载的"（排查"这张图为什么在内存里""这个预制是谁加载的"）
- 查询框输入资源路径 / 目录 / uuid（完整、22 位压缩、带 `@f9941` 后缀都认）/ URL，多个用空格或换行分隔；
  一张图的 SpriteFrame / Texture2D / ImageAsset / 图片文件算一族，给任意一个都能查到
- 留空回车 = 最近 50 次请求（新的在前）
- 每条记录：时间 · 根请求序号 · 状态徽标 · 请求写法（`load(hall:prefab/X)` / `loadDir(…)` / `preloadDir(…)` /
  `loadScene(…)` / `loadRemote(…)`）→ 依赖链 → 目标资源；点行展开入口调用栈（可选中复制）
- 状态五种：解析 / 并入在途的加载 / 复用已解析结果 / 命中缓存(未解析) / 预加载(只下载)
- 路径不存在、加载失败的请求走不到管线，但会在「请求参数里含有它的请求」里列出来，能看到是谁发的
- 状态栏：是否在记录、起始时间、根请求 / 资源条数、最早被淘汰的条数；以及"从页面脚本执行前就开始记录"
  还是"从面板打开时开始记录"
- **暂停 / 恢复**、**清空**（清空后起始时间重置）、**从头记录**（地址加 `#loadtrace` 后刷新，见架构第 6 条）
- 资源缓存 Tab 的资源详情里多了「谁加载的」按钮：带着 uuid 跳到本 Tab 并清掉顶部搜索词
- 顶部搜索框在本 Tab 过滤加载记录（请求写法 / 依赖链 / 状态）；展开状态、滚动位置在轮询和重新查询时保持
- 页面刷新或跳转后自动重新连接（新页面的引擎要过几秒才就绪，隔 1 / 3 / 6 / 10 秒各试一次）

### 通用
- 左右分栏可拖拽（各视图独立记忆宽度；加载溯源是单栏，没有分隔条）
- 搜索（按 Tab 分别过滤）
- 手动刷新 + 智能轮询（按当前 Tab 刷新）
- 快捷键：R刷新 / /搜索 / Enter提交 / ←→折叠

## 演进历史（版本脉络）

- **v0.1** 初始：DevTools 面板 + 节点树（手动刷新，仅展示）
- **v0.2** 节点详情面板 + 组件列表 + 高亮 + 搜索
- **v0.3** 去除高亮；基础属性改为可编辑 Inspector（position/rotation/scale/layer）
- **v0.4** 树默认全折叠+选中路径展开；组件 enable 复选框；Widget/Layout 可编辑
- **v0.5** Widget/Layout 降为普通组件；新增 Sprite/Label/RichText 可编辑（字段编辑器注册表架构）
- **（小迭代）** 刷新机制：手动+轮询（智能保留状态）
- **（修bug）** 叶子节点无法选中（事件未绑定）
- **（修bug）** Tab 切换视图不隐藏（CSS 特异性）
- **（新功能）** 资源缓存 Tab（assetManager.assets）+ 按类型/bundle 分组 + 释放
- **（修bug）** 资源 name 显示 path、refCount 读 _ref（不是 _reference）
- **（新功能）** 资源占用内存估算（Texture/Audio 精确估算）+ 按内存排序 + 分组总内存；
  顺带修正 types.ts 注释 `_reference` → `_ref`
- **（新功能）** Texture/SpriteFrame 预览图（懒加载 + 面板缓存 + 棋盘格背景）；SpriteFrame 按 rect 裁剪；
  压缩纹理显示「无法提取预览」
- **（修bug）** 纹理内存估算偏大：硬编码 gfx.Format 枚举值有误（RGB16F=21 错填到 35），
  改用引擎 `cc.gfx.FormatInfos`/`FormatSize`，压缩纹理也由 FormatSize 按块正确计费
- **（新功能）** 动态图集分组维度（cc.internal.dynamicAtlasManager._atlases）：两级树 atlas→frames，
  按内存降序，整包 reset 释放，懒拉取
- **（修bug）** 动态图集纹理内存 3 倍偏大（2048×2048 显示 48MB 而非 16MB）：误用 `getGFXFormat()`
  （引擎仅有 protected `_getGFXFormat`，返回不可靠），改用公开 `getPixelFormat()` 取 `_format`，
  普通 Texture 也一并统一
- **（新功能）** 动态图集预览图（GPU 回读合并大纹理）：动态图集纹理无 HTML 源，走
  `getGFXTexture` → `copyTextureToBuffers` 回读 RGBA8 → ImageData → canvas；懒加载 + 面板缓存；
  回读失败显示提示
- **（修bug）** 轮询刷新时详情面板组件展开状态丢失：组件展开状态只存在 DOM 的 `body.hidden` 上，
  轮询重建 DOM 后全部折叠。改用模块级 `expandedComps: Set<string>` 持久化（key=组件名），
  切换节点时清空避免串台；与节点树 `expanded` Set 同理
- **（新功能）** 远程加载的资源：「远程」分组维度（远程 Bundle 按组 + URL 直载一组，带加载根地址）；
  URL 直载资源名改显示文件名（原来全是 `https://…`），ImageAsset 补上预览图和内存估算
- **（小修）** 资源行名字过长时类型与引用计数粘在一起（`.asset-sub` 补右间距）；分组切换条在窄窗口下
  被压成竖排文字（改为「标签 + 按钮」整组折行；加了「远程」按钮后更容易出现）
- **（新功能）** 加载溯源 Tab：查某个资源是被哪次请求、经哪条依赖链加载的。钩子源码一份
  （`src/inject/load-trace.js`）、两条注入路径（面板 eval；`world: MAIN` 的 content script 记启动期，地址带
  `#loadtrace` 才启用）。资源缓存详情加「谁加载的」按钮。这是扩展里唯一用 content script 的地方
- **（新功能）** 节点「存储为全局变量」：详情头部按钮，把选中的节点按 uuid 找到后挂到页面 `window.tempN`
  （N 取 `window` 上未占用的最小序号，与 DevTools 同一套命名；`in` 判断，不覆盖已有的），Console 打一行提示。
  变量名记在 panel.ts 的 `storedVars`，轮询重建详情后仍显示；`network.onNavigated` 时清空
- **（新功能）** 组件也能「存储为全局变量」：序列化脚本给每个组件带上 `components` 数组下标（`ComponentInfo.index`），
  存储脚本按下标取组件并核对类名（同名组件不取错、下标错位不存）；每个组件头部右侧一个按钮，变量名各记各的
- **（改进）** 资源缓存详情显示完整 uuid（原来只显示前 8 位 + 后 4 位、完整值藏在悬停提示里）；动态图集子项的
  源纹理 uuid 一并改成完整显示

## 已知限制 / 后续可做

- 不支持 Cocos 2.x（代码保留 `_children`/`_components` 回退而已）
- **左右分栏的分隔条拖了不生效**（原有 bug，尚未修，因为修了会改变布局行为，需先确认）：
  `panel.css` 的 `.tree-pane { flex: 0 0 var(--split) }`，而 `panel.ts` 的 `applySplit` 写入的 `--split` 是
  无单位数字（如 `45`）；`flex-basis: 45` 非法，整条声明失效（计算值回落为 `0 1 auto`），左栏宽度实际
  由内容撑开。修法是改成 `flex: 0 0 calc(var(--split) * 1%)`（实测 `--split=80` 时左栏为 80% 宽），
  但两个视图的左栏都会从"按内容"变成"固定百分比"。
- 资源引用字段(spriteFrame/font)不可编辑（只读）
- **资源内存估算是近似值**：仅 Texture/RenderTexture/ImageAsset/AudioBuffer/AudioClip 精确估算；
  压缩纹理（ASTC/ETC2/PVRTC/DXT）用引擎 `FormatSize` 按块正确计费；Material/JSON/Font/Mesh 等返回 0（显示 `—`）；
  不含 GPU 端 mipmap 链额外占用（mipmap 总量约原图 1.33 倍）。
- **纹理预览仅覆盖 HTML 图源**：能从 `getHtmlElementObj()`/`image.data`/`mipmaps[0].data` 拿到
  HTML 元素的纹理可显示预览；**压缩纹理（ASTC/ETC2 等纯 ArrayBuffer 源）无法预览**，会显示「无法提取预览」。
  要支持需在 `EXTRACT_PREVIEW_SCRIPT` 里按 `getPixelFormat()` 解码 ArrayBuffer，较复杂。
- 未做资源快照导出（CSV/对比两次）
- 未做 bundle 层级整包释放
- 未做组件属性的"撤销/重做"
- **同一个节点上有同类的多个组件时（如两个 Label），展开状态会串**：`expandedComps` 按组件类名做 key（见陷阱第 5 条），
  轮询重建详情 DOM 后，展开其中一个，同名的也会一起展开。改成按下标做 key 即可，尚未修
- **加载溯源的启动期记录只对 manifest `content_scripts.matches` 里的页面生效**（默认 localhost / 127.0.0.1 / file，
  且地址要带 `#loadtrace`）。别的域名刷新后要等面板来装钩子，状态栏会提示；要支持就把域名加进 matches。
  状态栏的"在不在匹配范围"是面板按 `chrome.runtime.getManifest()` 里的 matches 自己算的，只支持简单写法
- **加载溯源记录常驻在页面里**（根请求最多保留 5000 条，调用栈按调用点去重）：做内存测量时别开着它。
  点「清空」释放记录；`#loadtrace` 标记留在地址栏里，下次刷新还会记
- **`loadRemote` 命中缓存时引擎不经过 `loadAny`**，钩子看不到这类"加载"（见引擎依据第 8 条）
- 开发时无热重载（改代码后到 chrome://extensions 手动刷新扩展）

## 开发与验证

```bash
npm install        # 装依赖
npm run build      # 构建（产物在 dist/）
npx tsc --noEmit   # 类型检查（strict 模式）
npm run dev        # vite build --watch，文件改动自动重建
```

验证清单：构建后到 `chrome://extensions` 刷新扩展 → 重开 DevTools → 打开 Cocos 游戏页 →
切到"Cocos"面板。三个 Tab：节点树 / 资源缓存 / 加载溯源。
加载溯源要记启动期的加载：页面地址后加 `#loadtrace` 刷新（或点面板的「从头记录」），再打开面板的 Tab。

**改了 manifest（比如 content_scripts）之后**，`chrome://extensions` 上要先同意新增的权限提示，再刷新扩展。

## 给未来接手者的提醒

1. 改注入脚本（cocos-inspector.ts / assets-inspector.ts 里的字符串脚本）时，
   记得那是**纯 JS 字符串**，不能引用外部 TS 变量，返回值必须可 JSON 序列化。
2. 加新可编辑组件属性：只在 `details.ts` 的 `EDITABLE_FIELDS` 注册表加一行，
   写回脚本已通用化（按 `<类名小写>.<字段>` 自动分发），无需改写回。
3. 改 UI 布局注意 CSS 特异性：`.layout` 的 `display:flex` 会覆盖 `.view`，
   视图切换要用 `.view.layout` 组合选择器。
4. 用户引擎版本 3.5.2，引擎源码在 `D:\wzy\client\3.5.2-client\creator-engine\engine`，
   `cocos/` 在这一层；asset-manager 在 `cocos/core/asset-manager/`（不是 `cocos/asset/`），
   2D 文本/动态图集在 `cocos/2d/`。遇到不确定的 API 去那里查，别凭印象写。
5. 手边没有运行中的游戏时也能验证：注入脚本是纯字符串，可以用模拟的 `window.cc`（结构对照引擎
   源码）在 Node 的 `vm` 里直接跑真实的 `fetchAssets()`/`fetchAssetPreview()` 断言输出；UI 可以用
   临时页加载**真实的** `panel.ts` + `panel.css`，页内预先放好模拟 `window.cc` 和
   `chrome.devtools.inspectedWindow.eval` 桩，再用浏览器自动化驱动（派发真实 click/input 事件）、
   读 DOM 和计算样式、截图。临时文件验证完要删掉。
6. **加载溯源钩子**（`src/inject/load-trace.js`）是真实 JS 文件，可以整个读进 Node 的 `vm` 里跑：
   用一个照 `asset-manager` 流程写的引擎替身（`loadAny` 的各重载、preprocess 的 options 分发、
   `__exclude__`、`loadDepends` 递归、`parser.parse` 的参数都要照源码来），在三种 uuid 写法下断言
   `query()` 返回的数据；"引擎还没出现时执行钩子"用先赋 `window.cc` 空壳、再赋 `cc.assetManager` 来模拟。
   面板 UI 用临时页加载真实构建产物时，**临时页必须和产物放在同一目录**（产物里的脚本 / 样式是相对 `dist/` 引用的）。
   要在真实引擎上验证又不想启动游戏：单独一个页面，按预览页的顺序加载器 / import map / 引擎包
   （不加载 settings.js 和 preview-app），只调 `cc.assetManager.init({})` 后发起加载。
