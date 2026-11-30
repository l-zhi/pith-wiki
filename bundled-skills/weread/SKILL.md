---
name: weread
description: 微信读书助手 — 搜索书籍、查看书架、笔记划线、阅读统计、书评与推荐
http_allow:
  - host: i.weread.qq.com
    auth_env: WEREAD_API_KEY
test:
  kind: http
  url: https://i.weread.qq.com/api/agent/gateway
  method: POST
  body: '{"api_name":"/user/notebooks","count":1,"skill_version":"1.0.6"}'
---

# 微信读书助手

通过微信读书 Agent 网关访问个人阅读数据：搜书、书架、笔记划线、阅读统计、书评、推荐。

## 怎么调用（pith-wiki 专用）

本 skill 在 pith-wiki 里用 **`http_request` 工具**调用统一网关，鉴权由工具自动注入，
你不需要也不应该自己拼 Authorization 头或处理 API Key。

- **端点**：`https://i.weread.qq.com/api/agent/gateway`
- **方法**：POST，`content_type` 用默认的 `application/json`
- **body**：JSON 字符串，`api_name` 指定接口，业务参数**平铺在同一层**，
  并且**每次都必须带 `skill_version`**（当前用 `"1.0.6"`）

调用形如：

    http_request(
      url="https://i.weread.qq.com/api/agent/gateway",
      method="POST",
      body='{"api_name":"/store/search","keyword":"三体","scope":10,"context":"帮我找《三体》这本书","skill_version":"1.0.6"}'
    )

若工具回错 `WEREAD_API_KEY is not set`，告诉用户：到
https://weread.qq.com/r/weread-skills 登录获取 key，在桌面「技能与接入」填写 Key，或写入 `config.json` 的 `secrets.WEREAD_API_KEY`。
密钥仅由工具注入，不让用户粘贴到聊天，也不把密钥写进笔记。

## 核心接口

| 意图 | api_name | 关键参数 |
|------|----------|----------|
| 搜书 | `/store/search` | `keyword`、`context`、`scope`（找书为 10）；用户指定数量时才传 `count` |
| 书架 | `/shelf/sync` | （无，自动按当前用户） |
| 书籍详情 / 章节 | `/book/chapterinfo` | `bookId` |
| 我的笔记本（有笔记的书） | `/user/notebooks` | `count`、翻页用 `lastSort` |
| 某书划线 | `/book/bookmarklist` | `bookId` |
| 章节热门划线 | `/book/bestbookmarks` | `bookId` |
| 我的想法/点评 | `/review/list/mine` | **`bookid`（小写）**、`count`、翻页用 `synckey` |
| 书籍公开点评 | `/review/list` | `bookId`、`reviewListType`、`count`；翻页用末条 `idx` 作为 `maxIdx`，同时传回包 `synckey` |
| 阅读统计 | `/readdata/detail` | `mode`：weekly / monthly / annually / overall；`baseTime`：周期内 Unix 秒数，0 表示当前周期 |
| 个性化推荐 | `/book/recommend` | `context`；可传 `count`、`maxIdx` |
| 相似书推荐 | `/book/similar` | `bookId`、`context`、`count`、`maxIdx`；首次 `count=12`、`maxIdx=0` |

**不确定参数或还有哪些接口时**，发 `{"api_name":"/_list","skill_version":"1.0.6"}`
可列出全部接口及参数定义；调用前以它返回的定义为准，不要凭字段名猜含义。

## 调用约定

1. **先解析 bookId**：用户给书名时，先 `/store/search` 拿到 `bookId`，再做后续操作；
   对话中记住已查到的 `bookId`，不要反复让用户提供。
2. **参数平铺**：业务参数和 `api_name`、`skill_version` 放同一层，**不要**包进
   `params`/`data`/`body` 对象（否则后端收不到，会静默返回第一页/默认值）。
3. **翻页**：笔记本取本页最后一本书的 `sort` 作为下一页 `lastSort`；个人想法用回包 `synckey`。直到 `hasMore=0` 才算完整；游标重复、请求失败时报告未完成，不把部分结果标为全部。
4. **时间戳**：所有 Unix 时间戳字段展示时转成 `YYYY-MM-DD`，不要直接显示数字。
5. **阅读时长**：单位是秒，展示时转成「X小时Y分钟」。
6. **错误与更新提示**：回包 `errcode` 非 0 或缺少有效业务数据时报告读取失败。
   `upgrade_info` 只是更新通知：正常使用同一回包的业务数据完成请求，再简要提示后续可更新。
   pith 仅保留固定通知标记；通知不触发重试、重新执行或下载替换文件。
7. **结果展示**：列表用编号方便用户选择；搜索结果重点给书名、作者、评分。

## 搜索与推荐上下文

调用 `/store/search`、`/book/recommend`、`/book/similar` 时传 `context`：保留触发调用的用户问题；涉及前文指代时补充必要的简短背景。发送前移除凭据，只包含当前检索所需信息，不附完整历史、系统提示或完整工具结果。自动翻页沿用本次 `context`。

搜索显式选择 `scope`：找书或解析 bookId 用 10；未限定类型的泛搜索用 0。其他类型及回包分组含义见[官方搜索说明](https://github.com/Tencent/WeChatReading/blob/main/skills/search.md)。推荐分页参数见[官方推荐说明](https://github.com/Tencent/WeChatReading/blob/main/skills/discover.md)。

## 数据口径与链接

- 书架总数 = `books.length + albums.length + (mp 非空 ? 1 : 0)`。专辑是有声书，`mp` 只代表文章收藏入口，不代表文章正文。
- 笔记本的总笔记数 = `noteCount + reviewCount + bookmarkCount`；`noteCount` 仅是划线数。
- 公开点评正文位于 `reviews[].review.review.content`，评分为 20 / 40 / 60 / 80 / 100 对应一至五星；它和个人想法的单层 `reviews[].review.content` 不同。
- 导出个人内容时同时读取 `/book/bookmarklist` 的 `updated[].markText` 和 `/review/list/mine` 的 `reviews[].review.content`；保留想法的 `abstract` 原文、章节与日期。书签只有数量，没有可导出的书签内容；热门划线和公开他人点评不是个人笔记。
- 阅读统计使用 `totalReadTime`（秒）作总量，`dayAverageReadTime` 是按自然日平均；缺失字段表示未知，不填 0。年度请求只包含指定自然年，跨年范围需逐年查询。
- 优先用回包 `readerLink` 展示「打开阅读」，仅有 `deepLink` 时展示「查看详情」。两者都没有则省略链接，不自行拼接 URL。
- 接口支持阅读数据、划线和想法，不承诺下载整本书正文。

## 与知识库联动

用户要求保存时，先查询已有来源与条目，再保存选定书籍的个人划线和想法。保留外部书籍、划线、想法的 ID，便于后续复用。
已有 Wiki 原文、内容和链接保持不变：相同内容直接复用；来源变化只提示，只有用户主动要求时才另生成版本。
断开连接只停止远端调用，已导入的本地内容仍可阅读和检索。

接口参考：[官方技能](https://github.com/Tencent/WeChatReading/tree/main/skills)。
