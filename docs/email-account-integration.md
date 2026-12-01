# Pith 桌面端邮箱账号接入方案

2026-12-01 · 开发基线 v0.7.1 · 测试租户 `pith-test`

## 首版范围

邮箱是 Pith 账号的用户名。登录为可选操作，首启、升级、离线读取资料和本地工作区沿用现有流程。运营统计注册总人数和每日新增注册人数。仅使用本地功能的访客不在这两个指标内。

账号入口放在「设置 → 个人资料」，左侧栏底部的用户入口可直达。页面显示服务端返回的规范化邮箱。本机昵称和头像继续作为外观偏好。同一系统用户退出或更换 Pith 账号后仍能读取原来的本地资料库。

## 邮箱验证与会话

用户输入邮箱并点击「获取验证码」，再在同一张表单中提交六位数字。首次验证自动注册，以后验证同一邮箱即可登录已有账号。验证码用字符串传递，以保留前导零。发码失败、验证码过期、请求过于频繁和账号停用分别提示。

测试 HTTPS 基址为 `https://cloudbase-4gb36ptu13ae704a-1255367299.ap-shanghai.app.tcloudbase.com/v1/auth`。以下路径接在该基址后，请求使用 POST 和 JSON。

| 动作 | 路径 | 请求与响应 |
| --- | --- | --- |
| 获取验证码 | `/code` | 发送 `tenant_id, email`。202 表示已接受发信，响应中的 `expires_in` 为验证码有效期，当前为 300 秒。服务默认重发间隔为 60 秒。 |
| 登录或首次注册 | `/login` | 发送 `tenant_id, email, code`。200 返回 `access_token, expires_in, user`，用户对象包含 `id, tenant_id, email, role`。会话有效期为 7 天。 |
| 退出当前会话 | `/logout` | 请求体传 `tenant_id`，请求头带本次会话的 Bearer token。成功返回 204。 |
| 校验业务权限 | `/check` | 可信业务后端使用自己的租户密钥，传入用户 token 和路由所需权限。将来付费服务可用 `tenant_id + user.id` 关联权益。 |

目前服务端支持重新收码登录。客户端可在重启后恢复有效期内的本机会话，到期后提示重新验证。服务端撤销状态由业务后端在访问受保护资源时校验。断网退出可清除本机状态，远端撤销结果需如实提示。

## 桌面接入边界

- 在 Electron 主进程处理认证 HTTPS 请求、超时和会话。preload 仅向普通主窗口提供发码、登录、读取展示状态和退出操作。
- 用 Electron safeStorage 加密会话后写入账号专用文件。系统安全存储不可用时使用进程内会话。验证码、令牌和租户服务密钥均不进入渲染层持久化、模型输入或知识库备份。恢复副本窗口仅供本地阅读。
- 测试账号仅在测试入口启用，页面标明测试环境。生产接入需要独立的正式 HTTPS 基址、租户 ID 和本机会话存储范围。生产报表须限定正式环境和正式租户。

### 在开发版试用

在本分支运行 `npm run dev`，从左下角用户入口进入「设置 → 个人资料 → Pith 测试账号」。输入可收件的邮箱并获取验证码，首次验证后即可在该页看到已登录的邮箱。开发和本地预览连接 `pith-test`。当前打包版本隐藏测试入口，发布时需要单独配置生产服务。

## 注册人数统计

邮箱首次在指定租户内验证成功时，服务端会在同一事务里创建 `auth_users` 记录和登录会话。该集合的 `tenant_email` 唯一索引包含 `tenant_id` 和规范化后的 `email`，所以同一邮箱在同一租户注册一次，重复登录、换设备、登出均不会增加人数。以下统计包含停用账号。

| 指标 | 集合与筛选 |
| --- | --- |
| 当前累计注册人数 | 在指定环境的 `auth_users` 中按 `tenant_id` 筛选并计数。 |
| 每日新增注册人数 | 在同一过滤条件下，增加 `created_at >= 当日零点` 和 `created_at < 次日零点`。字段为数据库日期类型，统计日按 `Asia/Shanghai` 划分。 |

在受信任的服务端运维环境中使用已认证的 CloudBase Node SDK 数据库实例 `db`。以下是针对测试租户的只读查询。示例统计 2026 年 12 月 1 日，替换日期时要同时给出次日的零点。两条查询分别读取执行时的注册总数和所选日期的新增数。

```js
const tenant = 'pith-test'
const start = new Date('2026-12-01T00:00:00+08:00')
const end = new Date('2026-12-02T00:00:00+08:00')
const users = db.collection('auth_users')
const command = db.command

const [registered, added] = await Promise.all([
  users.where({ tenant_id: tenant }).count(),
  users.where({
    tenant_id: tenant,
    created_at: command.gte(start).and(command.lt(end)),
  }).count(),
])
for (const result of [registered, added]) {
  if (result.code) throw new Error(result.code)
}
console.log({ tenant, registered: registered.total, added: added.total })
```

当前建库脚本为 `auth_users` 配置了租户与邮箱的唯一索引。统计使用集合侧计数，只返回聚合数字。桌面端无需额外上报，也无需接触管理员数据库凭据。测试联调产生的注册记录留在 `pith-test`；按其他产品或生产租户查询时单独指定相应的环境与租户。

## 验收

1. 使用本地替身测试发码、同一邮箱首次与再次登录、前导零、重发、过期、限流、断网退出、重启恢复和并发请求。隔离的 Electron profile 应覆盖游客离线使用和原库可读。
2. 真实邮件联调使用 `pith-test` 和获准收件的测试邮箱。验证邮件到达、六位验证码登录，以及退出后的服务端会话撤销。服务目录内 15 项本地测试已通过，真实收件需单独验收。
3. 在没有其他新增账号的测试时段，记录查询基线，首次验证一个新邮箱后，当日新增和累计各加一；再用同一邮箱登录，两项计数应与首次验证后相同。
