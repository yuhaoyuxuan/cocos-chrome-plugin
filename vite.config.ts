import fs from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

/**
 * 把加载溯源钩子（src/inject/load-trace.js）输出成 dist/load-trace.js，供 manifest 的 content_scripts 使用。
 *
 * 钩子源码只有一份：面板侧用 ?raw 把它读成字符串、经 inspectedWindow.eval 注入（见 load-trace-inspector.ts）；
 * 这里在它外面套一层判断后原样输出，让它在页面主世界、document_start 执行，能记到启动期的加载
 * （eval 只能在 DevTools 打开之后跑，赶不上那一段）。
 *
 * 默认不启用：只有页面地址带 loadtrace 标记（如 …/#loadtrace）才布防，避免每次打开页面都在后台记录、
 * 干扰性能和内存的测量。面板「加载溯源」Tab 的「从头记录」按钮负责加上标记并刷新。
 * iframe 自己的地址没带标记时，看顶层地址。
 *
 * 注意：这段是拼进生成文件里的字符串，里面不能出现反斜杠。
 */
const LOAD_TRACE_ON = `(function () {
  if (/(?:^|[?#&])loadtrace(?:[&#=]|$)/.test(location.href)) return true;
  try { return top !== window && /(?:^|[&#])loadtrace(?:[&#=]|$)/.test(top.location.href); } catch (e) { return false; }
})()`;

function emitLoadTraceContentScript(): Plugin {
  const source = fileURLToPath(new URL('./src/inject/load-trace.js', import.meta.url));
  return {
    name: 'emit-load-trace-content-script',
    apply: 'build',
    generateBundle() {
      // 每次构建都重新读文件，`vite build --watch` 下改了钩子源码也会跟着更新
      const core = fs.readFileSync(source, 'utf8');
      this.emitFile({
        type: 'asset',
        fileName: 'load-trace.js',
        source: `// 由 vite.config.ts 生成，不要手改。源码：src/inject/load-trace.js\nif (${LOAD_TRACE_ON}) {\n${core}\n}\n`,
      });
    },
  };
}

// 两个 HTML 入口都构建到 dist/ 根目录，manifest.json 只引用 devtools.html，
// devtools.ts 再以相对路径 panel.html 注册面板。
// base: './' 保证 chrome-extension:// 页面里所有资源引用是相对路径。
export default defineConfig({
  base: './',
  plugins: [emitLoadTraceContentScript()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2020',
    rollupOptions: {
      input: {
        devtools: fileURLToPath(new URL('./devtools.html', import.meta.url)),
        panel: fileURLToPath(new URL('./panel.html', import.meta.url)),
      },
    },
  },
});
