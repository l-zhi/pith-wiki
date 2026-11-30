# 持久任务的直接执行合同

当前实现：`src/wiki/queue/runner.ts`、`store.ts`、`control.ts`。继续使用现有 QueueStore JSON、原子写入及进程锁，不新增任务仓储或步骤实体。

## 入口与所有权

- `executeNext(options)`：获取 worker 锁，核对中断记录，最多执行一项已经到期的任务，然后释放锁。不轮询，不等待未来重试，不在同一次调用中重试失败任务。
- `runQueue(options)`：桌面宿主持有 worker 锁期间运行，保持现有并发、唤醒、退避及退出 drain。调用方负责最终释放锁，不能与其他 worker 共用同一队列。
- `controlJob(store, id, action, runningControllers)`：在实际持锁宿主中执行暂停、继续、取消、重试及明确核对后的重试，保留原任务身份。已经完成的任务不能普通重试。

两个执行入口调用同一个内部执行用例：选取、锁内领取、进度、原文回执、执行身份检查、结果提交和取消清理均共用。单步入口只有一项准入额度；后台入口负责持续准入和等待。没有第二套 `processJob` 或模型路线。

`executeNext` 不应在已运行的桌面 worker 旁调用：包括同进程在内的活跃持锁者都会使其失败。它不启动 Electron、读取用户配置或发现密钥；调用方显式传入服务和路径，并负责确认当前资料库可写。已经取消的请求在获取锁前失败。

## 返回与错误

返回 `{ kind: 'idle' }` 表示本次没有领取任务；可能没有待办、任务未到期／已暂停，或缺少定时执行 handler。启动核对可以把旧 running 转为 completed、dead（定时任务）或 needs_attention（资料处理），但不会把核对冒充一次新的执行。

返回 `{ kind: 'executed', job }` 表示本次领取并结束了一次尝试。`job` 是返回时的持久状态，并不保证成功：可能为 completed、等待重试的 pending、dead、cancelled 或 needs_attention。等待云端原文时，仍为 pending，不消耗解析失败预算。非法状态、日志／仓储失败和锁冲突抛错；已启动任务结束后才释放 worker 锁。

审批等待沿用原执行队列让出名额，答复后重新排队取得名额；取消或退出结束等待。定时任务成功产出即 completed；失败或中断为 dead，保留会话、错误与已有产物，不需要人工核对，不自动重跑同一次执行。旧定时 needs_attention 自动归为失败，不阻塞下一日期；补跑仍仅准入最近一次到期任务。单项“重试”明确重新执行原任务，若同一规则已有排队／运行／暂停记录则拒绝重叠；批量重试仍排除定时任务。普通原文处理在模型前保留解析结果；旧 Wiki 继续复用，不因重试或历史 force 重新生成。

## 直接调用示例

下列变量由调用方提供，`store` 指向隔离或已获写入授权的资料库；示例中的参数和返回分支由 `tests/queue-execute-next.test.ts` 实际调用覆盖。

```ts
import { executeNext } from './src/wiki/queue/runner.js';

const result = await executeNext({
  store, library, hydrator,
  signal: controller.signal,
  maxAttempts: 3,
  backoffMs: [1_000, 5_000],
  logDir,
  log: line => console.log(line),
});
if (result.kind === 'executed') {
  console.log(result.job.id, result.job.status);
}
```

## 验证入口

`queue-execute-next.test.ts` 覆盖单次尝试、立即可重试仍返回、无计时器 idle、活跃进程锁、预取消、等待原文、审批／不明结果、启动对账、取消与后台路径一致，以及执行失败释放锁。`queue-attempt-fencing.test.ts` 验证过期执行不能覆盖新状态；`queue-concurrency.test.ts` 验证真实进程写锁及死亡持锁者恢复；`queue-side-effect-recovery.test.ts` 验证独立 HTTP 服务提交后强杀 worker，新进程不重放。

这些测试验证本地执行合同。真实服务授权、用户旧库接管和 macOS 安装态仍按各自验收项执行。
## 已确认撤权后的资料执行边界（宿主接入中）

资料处理沿用 `processJob` 和现有队列状态，不另建权限任务或执行器。注入来源限制后，在原文可用性检查、读取、图片校验、缓存读取、转换、解析回执、每次整理模型调用及保存结果的边界重新核验。已存在的普通 Wiki 仍通过物理来源复用，不能因为阅读时隐藏就重新生成。被限制的新来源和版本快照停止处理，保留已有文件；来源权限核验本身失败也停止，并使用不包含内部回执内容的提示。

执行返回现有 `blocked` 结果，runner 保存为 `needs_attention`，不会自动重试、消耗失败预算或伪报完成。模型调用前停下仍不增加执行计数；已进入模型调用后被限制则保留此次执行计数。原文或解析副本在撤权前已经保存的，继续保留；不为“回滚权限”删除内容。重新开启 worker 不恢复这些待核对任务。

`HydrationService` 检查真实输入来源，并重新过滤 worker 提前取得的链接候选。长文 plan 结束后、write 结束后、JSON repair 前后都重新核验；已发送的候选被限制时，迟到结果不能作为有效 Wiki 返回。规划的普通失败仍可降级，权限变化不能借降级／修复继续向模型发送内容。`wiki_ingest` 在返回物理旧 Wiki 摘要前核验，`putNew` 对来源与版本父路径做最后检查。

这部分通过隔离 LibraryService 权限回调及真实队列／整理服务测试。已有导入任务的权限回执保存用例已完成隔离验证，正式宿主尚未暴露／启用；不能撤回已经发出的网络请求，主动断开不生成受限来源。定时归档／混合输出及权限提交后的完整联动仍待完成。新增验证入口：`tests/source-access-execution.test.ts`。

仪表盘在返回每个任务前检查来源、结果、版本父项及关联会话。明确受限时保留真实状态和计数，只返回匿名“受限任务”和通用说明；不返回原文路径、标题、错误正文、引用结果、运行会话或核对候选。显示字段 accessRestricted 不持久化，也不替换任务状态；相关操作和旧日志预览不可用。任务日志读取与控制接口复用此检查，批量重试先核验所有候选再开始修改。核验失败返回空列表及通用错误，不暴露前半部分结果。队列原文件不因阅读而变化。
