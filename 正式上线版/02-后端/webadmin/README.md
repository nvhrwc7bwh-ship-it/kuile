# 亏了 · 网页后台（webadmin）

联网可访问的管理后台。两个模块：**人工审核** + **内测账号管理**。

---

## 一、它是什么

一个独立的 Node 服务，跑在 **3011** 端口，通过 Nginx 反代到
`https://admin.kuile.banshengcomp.com`。

**它和业务后端（3000）完全隔离：**

| | 业务后端 | devtool | **webadmin** |
|---|---|---|---|
| 端口 | 3000 | 3010 | **3011** |
| 绑定 | 127.0.0.1 | 127.0.0.1 | **0.0.0.0** |
| 密码 | 小程序 token | `DEVTOOL_PASSWORD` | **`ADMIN_PASSWORD`** |
| 定位 | 小程序用 | 内部临时工具，**上线前要删** | **长期运营的后台** |
| 生命周期 | 长期 | 短期 | **长期** |

删掉 `devtool/` 不影响 webadmin，反之亦然。

---

## 二、怎么跑

```bash
cd 正式上线版/02-后端
node webadmin/server.js
# 浏览器打开 http://127.0.0.1:3011
```

**必须先配好 `.env`：**

```ini
ADMIN_ENABLED=true        # 不为 true 时整个后台不可用
ADMIN_PASSWORD=你的密码   # 不配就进不去（不是默认密码）
ADMIN_PORT=3011
ADMIN_HOST=0.0.0.0
```

---

## 三、模块 1：人工审核

### 审核时机：先发后审（方案 B）

- 打卡材料：先入库（`checkin.status='pending'`）→ 后台审完才定 `ok` / `rejected`
- 异议：先入库（`objection.status='pending'`）→ 后台审完才定 `upheld` / `rejected`

**用户侧完全无感** —— 审核在后台完成，不需要用户配合。

### 审核记录存在哪

独立的 `audit` 表（迁移 `011_audit.sql`）。**每次审核插一行，历史永久可追溯。**

```
audit
├─ id / biz_type / biz_id
├─ status         pending / approved / rejected
├─ review_note    驳回备注（回写小程序）
├─ pending_key    待审时=biz_id，已审=NULL  ← 靠它做幂等
└─ reviewer / reviewed_at / created_at
```

### ⚠️ 为什么 `pending_key` 要绕这一圈

业务要求：同一对象**待审**只有一条，但**审完后可以再审一次**。
MySQL 不支持条件唯一索引，所以对 `(biz_type, biz_id, status)` 建唯一键会
导致「同一条审通过两次」直接撞键。

解法：`pending_key` 只在待审时有值，已审置 NULL。
MySQL 唯一索引**允许多行 NULL** → 待审不重复 + 已审随便插。

### ⚠️⚠️ 改打卡状态必须走 applyVerdict

```javascript
await flagService.applyVerdict({ ... });   // ✅ 唯一正确的做法
```

`applyVerdict` 是全项目**唯一**写 `checkin.status='ok'` 的地方，带幂等保护：

```sql
UPDATE checkin SET status='ok', ... WHERE id = ? AND status <> 'ok'
-- affectedRows === 0 → 别人已经判过了 → 跳过重复计数
```

后台如果自己写 `UPDATE checkin SET status='ok'`：
→ 绕过打卡天数 +1 / 连续天数重算 → `flag.checked_days` 永远不加
→ 结算时按「打卡天数不够」判失败。

---

## 四、模块 2：内测账号管理

界面逻辑对齐小程序普通用户流程，但**剔除所有无关页面**，追求操作快捷。

- **批量建号**（幂等）—— 重复点不会重复建，已存在的只更新配置
- **账号列表** —— 实时统计（信用分 / 发起局 / 打卡 / 见证 / 候选池）
- **建局** —— 一步建局 + 押金 + 见证席
- **打卡** —— 走既有打卡链路
- **编排见证席** —— 邀请 → 接受 → 结束筹备期

**这些能力直接复用 `devtool/service.js`** —— 不重写一遍建号逻辑，
避免「两套建号逻辑越改越不一样」。

---

## 五、线上部署

### 5.1 Nginx

在现有 `nginx-kuile.conf` 里**新增**一个 server 块（不动 `/api/` 那段）：

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name admin.kuile.banshengcomp.com;

    ssl_certificate     /etc/nginx/ssl/kuile/fullchain.pem;
    ssl_certificate_key /etc/nginx/ssl/kuile/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3011;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

> ⚠️ `admin.` 不在现有证书的 SAN 里 —— 要单独签一张（或重新签一张带两个域名的）。
> ⚠️ 后台域名**不需要**加进小程序白名单 —— 小程序根本不访问它。

### 5.2 PM2

```bash
pm2 start webadmin/server.js --name kuile-admin
pm2 save
```

### 5.3 更新代码

```bash
cd /var/www/kuile/kuile/正式上线版/02-后端
git pull
npm run migrate          # 新增了 011_audit.sql
pm2 restart kuile-admin
```

---

## 六、上线前要改的

| 事项 | 怎么做 |
|---|---|
| **改密码** | 线上 `.env` 里把 `ADMIN_PASSWORD` 改成真密码，别用示例值 |
| 确认已开启 | `ADMIN_ENABLED=true` |
| 确认监听地址 | `ADMIN_HOST=0.0.0.0`（Nginx 在同一台机器） |

---

## 七、安全说明

- 密码登录，**单一管理员账号**，不做多权限
- 密码来自 `.env`（不进版本库，`.gitignore` 已排除）
- 没配密码 → **整个后台不可用**（不是「默认密码」）
- 登录失败 5 次锁 10 分钟
- 会话在**进程内存**里，2 小时过期，服务重启即失效
- 密码比对用 `timingSafeEqual`（恒定时间，防时序侧信道）
- token 走 **请求头 `X-Admin-Token`**，不是 Cookie / query 参数
  —— 避免 token 出现在浏览器历史和服务器访问日志里

---

## 八、下线时

1. 删掉 `webadmin/` 整个目录
2. 删掉 `migrations/011_audit.sql`（并清掉 `schema_migrations` 里的记录）
3. 删掉 `.env` 里 `ADMIN_*` 那四行
4. 删掉 Nginx 的 `admin.` server 块
5. `pm2 delete kuile-admin && pm2 save`
6. 重启业务后端

**既有业务文件一行都不用改。**
