#!/bin/bash
# ============================================================================
# 亏了 · 正式上线版 · 一键更新脚本
# ----------------------------------------------------------------------------
# 【小白须知】这个脚本把你每次更新要敲的 6 行命令合成 1 行。
#
#   之前的流程（第 5 章）：
#     git pull → npm install → npm run migrate → pm2 restart → curl 健康检查
#   漏掉任何一步都可能出事：
#     · 忘了 migrate → 数据库缺字段 → 接口 500（这次第二阶段就踩过）
#     · 忘了 restart → 服务还跑着老代码 → 「我明明改了怎么没变」
#
#   所以做了这个脚本，顺序是【固定的】，且每一步失败都会立刻停下。
#
# 【怎么用】
#   第一次：chmod +x update.sh
#   以后每次： bash /var/www/kuile/kuile/正式上线版/04-部署脚本/update.sh
#
#   【⚠️ 首次使用前，务必确认服务器上的 git 配好了这两条】
#     git config --global http.version HTTP/1.1
#     git config --global http.postBuffer 524288000
#   你的网络对小请求正常、对大流量传输会中断 —— 不设的话可能拉到一半断掉。
#
# 【脚本做了什么（按顺序）】
#   ① 环境识别 + 安全校验（不对就退出，绝不猜路径）
#   ② 备份数据库（永远在改代码之前先备份）
#   ③ 拉最新代码
#   ④ 装依赖（只改了 package.json 才需要）
#   ⑤ 跑数据库迁移（新增了 migrations/*.sql 才需要）
#   ⑥ 重启服务
#   ⑦ 健康检查 + 看错误日志
#   ⑧ 打印本次改了什么（省得你再去翻 GitHub）
#
# 【失败了怎么办】
#   脚本会打印「怎么回滚」，照着做就行。核心就一句：
#     git checkout <上一个提交号> && npm run migrate && pm2 restart kuile-api
# ============================================================================

set -euo pipefail

# ---------------------------------------------------------------------------
# 0. 环境识别
# ---------------------------------------------------------------------------
source "$(cd "$(dirname "$0")" && pwd)/kuile-env.sh"
assert_env

echo ""
echo "════════════════════════════════════════"
echo "  亏了 · 一键更新"
echo "════════════════════════════════════════"
print_env
echo ""

# ---------------------------------------------------------------------------
# 1. 备份数据库（永远在改代码之前）
# ---------------------------------------------------------------------------
# 【⚠️ 为什么必须放在最前面】
#   迁移脚本会 ALTER TABLE 加字段 —— 数据库结构变了就回不去了。
#   备份是唯一的退路，所以它必须在任何改动【之前】完成。
echo "▶ 第 1 步：备份数据库"
BACKUP_SCRIPT="$SCRIPT_DIR/backup-db.sh"
if [ -f "$BACKUP_SCRIPT" ]; then
  if bash "$BACKUP_SCRIPT"; then
    echo "  ✓ 数据库已备份"
  else
    echo ""
    echo "✗ 数据库备份失败 —— 已停止更新"
    echo "  不备份就改数据库结构，等于没有退路。"
    echo "  请先解决备份问题，或确认后手动跳过（不建议）。"
    exit 1
  fi
else
  echo "  ⚠ 找不到 backup-db.sh，跳过备份（不建议）"
fi
echo ""

# ---------------------------------------------------------------------------
# 2. 记录当前版本（回滚要用）
# ---------------------------------------------------------------------------
OLD_COMMIT="$(cd "$REPO_DIR" && git rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
echo "▶ 第 2 步：拉取最新代码"
echo "  · 当前版本：$OLD_COMMIT"

cd "$REPO_DIR"

# 【为什么先检查有没有本地改动】
#   服务器上如果有人手工改过代码，git pull 会直接报错拒绝。
#   与其让它报一个看不懂的错，不如提前查清楚并说清楚。
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  echo ""
  echo "✗ 服务器上的代码有本地改动，git pull 会拒绝执行："
  git status --short | head -10
  echo ""
  echo "  两种处理办法："
  echo "  ① 确认这些改动没用，丢弃它："
  echo "       cd $REPO_DIR && git checkout -- . && git clean -fd"
  echo "  ② 确认要保留，先提交或 stash："
  echo "       cd $REPO_DIR && git stash"
  echo ""
  exit 1
fi

if ! git fetch origin 2>/dev/null; then
  echo "✗ git fetch 失败 —— 可能是网络问题"
  echo "  排查：见《更新部署教程-新手版》7.5 节「网络中断」"
  exit 1
fi

git checkout "$BRANCH" 2>/dev/null || true
git pull origin "$BRANCH"
NEW_COMMIT="$(git rev-parse --short HEAD)"

if [ "$OLD_COMMIT" = "$NEW_COMMIT" ]; then
  echo "  · 已经是最新版本（$NEW_COMMIT），无需更新"
  echo ""
  echo "✅ 无需更新，服务保持原样"
  exit 0
fi

echo ""
echo "  ✓ 已更新：$OLD_COMMIT → $NEW_COMMIT"
echo ""
echo "  本次改动的文件："
git -C "$REPO_DIR" diff --stat "$OLD_COMMIT".."$NEW_COMMIT" | tail -30
echo ""

# ---------------------------------------------------------------------------
# 3. 装依赖（只在 package.json 变了才需要）
# ---------------------------------------------------------------------------
echo "▶ 第 3 步：安装依赖"
cd "$BACKEND_DIR"

# 【判断依据】
#   只看 dependencies 有没有变 —— scripts 段变了（比如加了个测试命令）
#   不影响运行时，装了也是白装，还占时间。
#
# ⚠️ 路径必须用「相对仓库根」的形式，且 git 命令要加 -C "$REPO_DIR" ——
#    因为此刻 cwd 已经是 02-后端 了，
#    这时再写 "正式上线版/02-后端/package.json" 会匹配不到任何东西。
if git -C "$REPO_DIR" diff "$OLD_COMMIT".."$NEW_COMMIT" --name-only -- \
      "$APP_REL/02-后端/package.json" | grep -q .; then
  echo "  · package.json 有改动，安装依赖…"
  npm ci --omit=dev 2>/dev/null || npm install --omit=dev
  echo "  ✓ 依赖已安装"
else
  echo "  · package.json 没改动，跳过"
fi
echo ""

# ---------------------------------------------------------------------------
# 4. 数据库迁移
# ---------------------------------------------------------------------------
# 【⚠️ 这一步是第二阶段最大的坑】
#   第二阶段给 user 表加了 user_code / gender / age / province，
#   给 notification 表加了 icon / cat / act / dismissed 等 8 个字段。
#   不跑迁移 → 后端 SELECT 这些列时报 "Unknown column" → 接口 500。
#
#   迁移脚本本身是幂等的（按文件名记录已执行过的），重复跑安全。
echo "▶ 第 4 步：数据库迁移"
if git -C "$REPO_DIR" diff "$OLD_COMMIT".."$NEW_COMMIT" --name-only -- \
      "$APP_REL/02-后端/migrations/" | grep -q .; then
  echo "  · 有新的迁移文件，执行…"
  if npm run migrate; then
    echo "  ✓ 数据库结构已更新"
  else
    echo ""
    echo "✗ 数据库迁移失败 —— 已停止，【服务没有重启】"
    echo "  线上服务还在跑老代码，没有被这次失败影响。"
    echo ""
    echo "  排查命令："
    echo "    cd $BACKEND_DIR && npm run migrate"
    echo "    pm2 logs $APP_NAME --err --lines 50"
    echo ""
    exit 1
  fi
else
  echo "  · 没有新的迁移文件，跳过"
fi
echo ""

# ---------------------------------------------------------------------------
# 5. 重启服务
# ---------------------------------------------------------------------------
echo "▶ 第 5 步：重启服务"
pm2 restart "$APP_NAME"
sleep 3
echo "  ✓ 服务已重启"
echo ""

# ---------------------------------------------------------------------------
# 6. 健康检查
# ---------------------------------------------------------------------------
echo "▶ 第 6 步：健康检查"
if ! curl -m 10 -sf "$HEALTH_URL" > /tmp/kuile_health.json; then
  echo "✗ 健康检查失败"
  echo ""
  echo "  回滚命令（照抄执行）："
  echo "    cd $REPO_DIR && git checkout $OLD_COMMIT"
  echo "    cd $BACKEND_DIR && npm run migrate && pm2 restart $APP_NAME"
  echo ""
  echo "  看错误日志：pm2 logs $APP_NAME --err --lines 50"
  exit 1
fi

echo "  ✓ 健康检查通过："
cat /tmp/kuile_health.json
echo ""
echo ""

# ---------------------------------------------------------------------------
# 7. 看错误日志
# ---------------------------------------------------------------------------
# 【为什么要看】
#   健康检查只证明「服务活着」，不证明「没有新的报错」。
#   比如某个接口报 500，健康检查照样是绿的 —— 但用户点那个页面就是白屏。
ERR_COUNT=$(pm2 logs "$APP_NAME" --err --lines 30 --nostream 2>/dev/null | grep -c "Error\|error\|ERROR" || true)
if [ "${ERR_COUNT:-0}" -gt 0 ]; then
  echo "⚠ 最近的错误日志里有 $ERR_COUNT 条异常，请看一眼："
  pm2 logs "$APP_NAME" --err --lines 30 --nostream 2>/dev/null | tail -30
  echo ""
  echo "  （如果是老日志里的历史错误，可以忽略）"
  echo ""
fi

# ---------------------------------------------------------------------------
# 8. 完成
# ---------------------------------------------------------------------------
echo "════════════════════════════════════════"
echo "  ✅ 更新完成"
echo "════════════════════════════════════════"
echo ""
echo "  本次更新：$OLD_COMMIT → $NEW_COMMIT"
echo ""
echo "  还没做的："
echo "    ① 小程序端要重新上传版本才生效"
echo "       （微信开发者工具 → 上传 → 微信公众平台 → 提交审核）"
echo "    ② 如果本次改了前端样式，记得先在开发者工具里预览一遍"
echo ""
echo "  常用命令："
echo "    看日志：   pm2 logs $APP_NAME"
echo "    重启：     pm2 restart $APP_NAME"
echo "    回滚：     cd $REPO_DIR && git checkout $OLD_COMMIT && cd $BACKEND_DIR && npm run migrate && pm2 restart $APP_NAME"
echo ""
echo "════════════════════════════════════════"
echo ""
