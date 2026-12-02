# 亏了 · 开发工具面板（内部测试用）

> 一个**独立进程**的内部 Web 面板，用来批量生成测试账号、传素材、建局、
> 手动打卡（过 AI 判定）、编排见证席、清理测试数据。
>
> **对既有业务零影响** —— 押金逻辑、状态机、登录鉴权、接口、数据库业务逻辑、
> 小程序前端，**一行都没有改动**。

---

## 一、怎么跑

### 前置条件

| 条件 | 说明 |
|---|---|
| SSH 隧道已开 | 双击 `05-上线执行清单/1-开隧道.bat` |
| 业务后端已跑 | 双击 `05-上线执行清单/2-开后端.bat`（监听 3000） |
| `.env` 已配置 | 见下面「环境变量」 |

### 启动面板

双击 `02-后端/scripts/start-devtool.bat`

然后浏览器打开 **http://127.0.0.1:3010**

> 面板跑在 **3010**，业务后端跑在 **3000**。两个进程互不干扰，
> 面板关掉不影响小程序。

### 环境变量（`.env`）

```ini
DEVTOOL_ENABLED=true        # 不为 true 时面板整个不可用
DEVTOOL_PASSWORD=你的密码    # 建议改掉示例值
DEVTOOL_PORT=3010
DEVTOOL_TARGET_PORT=3000
```

---

## 二、面板能干什么

| 页面 | 作用 |
|---|---|
| **总览** | 测试账号 / 局 / 打卡 / 见证 / 素材 的数量统计 |
| **账号** | 一键生成 50 个测试账号（编号 01~50），改资料、换头像、单个删除 |
| **素材** | 上传图片到 COS（`devtool/` 前缀），配体重 / 留言 / 手写词 |
| **建局** | 用测试账号建局，可回溯若干天造历史打卡 |
| **打卡** | 手动打卡，**走真实 AI 判定链路**；判定为存疑时可手动强制通过 |
| **见证席** | 一键编排见证席（邀请 → 接受 → 结束筹备期 → 判定） |
| **清理** | 一键清空全部测试数据 |

---

## 三、几个关键设计（为什么不会影响线上）

### 1. 独立进程，不挂载到主服务

`src/server.js` **一个字都没改**。面板有自己的入口 `devtool/server.js`。

删掉 `devtool/` 文件夹 = 面板彻底消失，业务代码零残留。

### 2. 见证席流程走既有接口，不重写规则

面板用测试账号的真实 session token，通过 HTTP 调本机业务后端的
`/api/witness/*` 接口 —— 所以「5 位上限 / 48h 有效期 / 不能邀请自己 /
不能判定自己的局 / 通知写入」这些规则 **100% 原样生效**，
不用在面板里抄一遍，也不用改 `witness.js` 一个字。

### 3. 打卡走既有业务链路

`flagService.submitCheckin` → 参数校验、提前打卡拦截、打卡词口径、
补充照片整份替换、**同步 AI 判定** —— 与小程序打卡完全一致。

⚠️ 2026-12-02：判定改成同步后，面板这边也跟着改了 ——
以前是「提交完轮询数据库等结果」，现在直接读 `submitCheckin` 的返回值
（`ok` / `issues` / `code`）。判定不通过时照片不落 COS、不落库，
面板会显示具体是哪个问题不合格。

历史补齐（造氛围）走 `flagService.applyVerdict` 官方写回函数，
`checked_days` / `streak` 的算法与业务完全相同。

### 4. 测试账号是三重条件判定

```
user_type = 'test'
AND id LIKE 'usr_test_%'
AND openid LIKE 'test_openid_%'
```

三个条件同时成立才算测试账号。真实用户三个全不满足，
**任何一条判定失效都不会误伤真实用户**。

### 5. COS 用独立前缀

面板上传的图片存在 COS 的 `devtool/photo/`、`devtool/avatar/` 下，
跟真实用户的 `checkin/`、`avatar/` 完全分开 —— 上线前在 COS 控制台
按 `devtool/` 前缀批量删即可，不会误删真实打卡照。

---

## 四、⚠️ 业务顺序：见证席不能乱来

既有业务的顺序是**不能颠倒**的：

```
① 筹备期才能邀请见证席
      ↓
② 见证人接受邀请
      ↓
③ 结束筹备期（冻结名单：还没回应的 → 已移除）
      ↓
④ 见证席才能判定
```

所以面板的「一键编排」按钮就是按这个顺序把 ①②③ 连着做完。
如果你只发邀请就结束筹备期，见证人会全部变成「已移除」，局只能算 T0 档。

---

## 五、上线前清理

### 一键清理

双击 `02-后端/scripts/cleanup-devtool.bat`

它会：
1. 清空全部测试账号及其名下所有数据（Flag / 打卡 / 见证 / 通知 / 会话 …）
2. 删掉 `test_account` / `test_asset` 两张表
3. 删掉 `user.user_type` 列
4. 删掉整个 `devtool/` 文件夹

### 还需要你手动做的

| 事项 | 怎么做 |
|---|---|
| COS 图片 | 腾讯云 COS 控制台，按 `devtool/` 前缀批量删 |
| `.env` 配置 | 删掉 `DEVTOOL_ENABLED` / `DEVTOOL_PASSWORD` / `DEVTOOL_PORT` / `DEVTOOL_TARGET_PORT` 四行 |
| 重启后端 | `pm2 restart kuile-api` |
| 迁移文件 | 删掉 `migrations/004_devtool.sql`（清理脚本已同步清掉 `schema_migrations` 里的记录） |

### 清理后应该是什么样

- `git status` 里没有任何 devtool 相关文件
- `src/server.js`、`src/` 下所有文件、`03-小程序前端/` 全部未改动
- 数据库里没有 `user_type` 列、没有 `test_account` / `test_asset` 表
- `SELECT COUNT(*) FROM user` = 真实用户数（测试账号全清）

---

## 六、文件清单

```
02-后端/
├─ devtool/                       ← 面板（整个删掉即可）
│  ├─ server.js                   独立启动入口（3010 端口）
│  ├─ routes.js                   HTTP 路由
│  ├─ service.js                  业务编排（调用既有 service，不重写规则）
│  ├─ auth.js                     独立密码鉴权（内存会话，不入库）
│  └─ index.html                  单文件 Web 面板（无框架、无构建）
├─ migrations/
│  └─ 004_devtool.sql             user_type 列 + test_account + test_asset
└─ scripts/
   ├─ start-devtool.bat           启动面板
   ├─ cleanup-devtool.bat         一键清理
   ├─ cleanup-devtool.js          数据库清理脚本
   └─ cleanup-devtool-users.sql   手工清理 SQL（等价版）
```

---

## 七、安全说明

- 面板只绑 `127.0.0.1`，局域网访问不到
- 鉴权用**独立的密码机制**，跟小程序的 token 鉴权完全隔离
- 密码错 5 次锁 10 分钟
- 会话在进程内存里，2 小时过期，服务重启即失效
- 没配 `DEVTOOL_PASSWORD` 时面板**进不去**（不是默认密码）
- 密码比对用 `timingSafeEqual`（恒定时间，防时序侧信道）
