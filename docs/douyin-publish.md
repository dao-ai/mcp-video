# 抖音开放平台自动发布：接到什么程度、还差什么

结论先说：**代码这边已经能跑，卡的是开放平台的权限审批**。脚本 `scripts/douyin-publish.mjs` 把「扫码授权 → 上传视频 → 创建作品」全串好了，缺的只是两样东西：应用的 `client_key/client_secret`，和「代替用户发布内容到抖音」这个能力的审批通过。

## 一、官方接口长什么样

| 步骤 | 接口 | 说明 |
|---|---|---|
| 换令牌 | `POST https://open.douyin.com/oauth/access_token/` | `client_key + client_secret + code + grant_type=authorization_code`，返回 `access_token`（有效期约 15 天）、`refresh_token`（约 30 天）、`open_id`、`scope` |
| 上传视频 | `POST /api/douyin/v1/video/upload_video/?open_id=` | `multipart/form-data`，字段名 `video`，请求头带 `access-token`，返回加密的 `video_id` |
| 创建作品 | `POST /api/douyin/v1/video/create_video/?open_id=` | JSON：`video_id`、`text`（作品描述，可带 `#话题`）、`cover_tsp`（取第几秒作封面）、`at_users`、`poi_id` 等 |

Scope 是 **`video.create.bind`**，权限路径在控制台：应用详情 → 能力管理 → 能力实验室 → **代替用户发布内容到抖音**。没有这个权限，`upload_video` 会直接返回无权限错误，跟代码写错无关。

限制：视频 4GB 以内；超过 50MB 官方建议分片（我们这条 7.86MB，单片直接传）；`code` 只能用一次、5 分钟内有效；`access_token` 过期要用 `refresh_token` 续，`refresh_token` 过期只能重新扫码。

## 二、脚本怎么用

```powershell
# 1. 配凭据：config/douyin.json（不入库）或三个环境变量
#    {"client_key":"awxxxx","client_secret":"xxxx","redirect_uri":"https://你的回调域/cb"}

# 2. 拿授权链接，浏览器打开、抖音扫码授权
node scripts/douyin-publish.mjs auth-url

# 3. 把回调地址里的 code 贴回来换令牌（存 config/douyin-token.json）
node scripts/douyin-publish.mjs auth --code <code>

# 4. 看看授权到的 scope 和账号
node scripts/douyin-publish.mjs whoami

# 5. 发布：直接读发布包，不用再抄标题和简介
node scripts/douyin-publish.mjs upload --from-pack publish/2026-12-18-douyin

# 也可以手动指定
node scripts/douyin-publish.mjs upload --video renders/x.mp4 --text "标题 #AI #科技资讯" --cover-at 1.5

# 只想看要发什么、不真发
node scripts/douyin-publish.mjs upload --from-pack publish/2026-12-18-douyin --dry-run
```

`upload` 会先检查令牌，快过期就自动用 `refresh_token` 续；上传成功返回 `video_id`，创建成功返回 `item_id`。

## 三、审批通过前能测到什么

- `auth-url`：已验证能生成正确的授权链接（`client_key`、`scope`、`redirect_uri`、`state` 都对）。
- `upload --dry-run`：已验证会把发布包的 `title.txt` + `desc.txt` 拼成 `text`，读出视频大小和 `cover-at`，不触碰网络。
- 真上传/真创建：**必须在有权限的应用下才能验证**，这一步目前跑不通，不装作跑通了。

## 四、还差的申请动作（只有你能做）

1. 登录 [抖音开放平台](https://developer.open-douyin.com/)，创建「移动应用」或「网站应用」。
2. 应用详情里配置**授权回调域**（网页授权必须与之一致）。
3. 能力管理 → 能力实验室 → 申请 **代替用户发布内容到抖音**（`video.create.bind`）；个人开发者通常需要应用信息、场景说明，审核周期几天。
4. 审核通过后，把 `client_key / client_secret` 给我，或者自己填进 `config/douyin.json`，我这边直接跑 `auth-url` 出二维码链接。
5. 注意：开放平台发布出来的作品，部分账号类型在发布后仍需在抖音端二次确认；这条链路不上传草稿箱，是直接创建作品。

## 五、和整条流水线怎么接

出片脚本已经能一键生成发布包（成片 + 封面 + 标题 + 简介 + 标签）。抖音权限下来后，最省事的接法是给 `render-brief.ps1` 加一个 `-Douyin` 开关，出完包直接调 `upload --from-pack`，也就是「10:30 出片 → 飞书推送 → 抖音自动发布」全程无人值守。

在此之前，`publish/<date>-douyin.zip` 就是手动发布的最短路径。
