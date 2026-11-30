import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * 根 vitest 配置。只做一件事：把桌面端 engine 用的 `@core/*` 别名指到仓库根 `src/`。
 *
 * 为什么需要：`desktop/src/engine/*` 通过 `@core/*` import 核心层（别名定义在
 * electron.vite.config.ts + tsconfig.node.json 里，vitest 看不到）。以前桌面端测试能过是
 * 因为那些 import 都是 `import type`（运行期被擦掉）；一旦 engine 模块有**运行期**的
 * `@core` import（piCoreAgent 需要核心层的消息映射器），不给别名就会解析失败。
 * 真实子进程、OCR 和文件持久化用例共享宿主资源；限制文件并行度，
 * 避免把进程启动的资源争用误判为取消／功能超时。include/exclude 不动。
 */
export default defineConfig({
  test: { maxWorkers: 4, minWorkers: 1 },
  resolve: {
    alias: { '@core': resolve(__dirname, 'src') },
  },
});
