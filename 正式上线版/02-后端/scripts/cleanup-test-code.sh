#!/usr/bin/env bash
# ============================================================================
# 亏了 · 正式上线版 · 测试代码一键清理
# ============================================================================
# 【这个脚本做什么】
#   上线前，把「测试账号」这一整套东西从代码库里彻底拿掉：
#     · 后端：3 个新增文件 + 2 个脚本 + 4 个测试文件
#     · 前端：登录页测试面板 + api.js 拦截段 + store.js 常量 + adapter 样式
#
# 【安全第一】
#   · 默认是【演练模式】—— 只告诉你将要删什么，不会真的删
#   · 加上 --apply 才真的动手
#   · 每删一个文件都会先备份到 .cleanup-backup/ —— 删错了能找回来
#   · 只删本脚本【明确列出来】的文件，不做任何通配符式的批量删除
#
# 【怎么用】
#   bash scripts/cleanup-test-code.sh            # 演练：看看会删什么
#   bash scripts/cleanup-test-code.sh --apply    # 真删（会先备份）
# ============================================================================

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKUP="$ROOT/.cleanup-backup"
FRONT="$ROOT/../03-小程序前端"

APPLY=0
if [ "${1:-}" = "--apply" ]; then
  APPLY=1
fi

# ---------------------------------------------------------------------------
# 一、要删的文件（相对 02-后端）
# ---------------------------------------------------------------------------
BACKEND_FILES="
src/routes/test.js
src/middleware/testAuth.js
src/services/testUserService.js
scripts/seed-test-users.js
scripts/seed-witness-pool.js
scripts/backfill-interactions.js
scripts/cleanup-test-users.js
tests/test-account.test.js
tests/cn-param.test.js
tests/e2e-test-account.js
tests/seed-witness-pool.test.js
tests/interaction-count.test.js
tests/mockdb-inject.js
"

# ---------------------------------------------------------------------------
# 二、要删的文件（相对 03-小程序前端）
# ---------------------------------------------------------------------------
FRONTEND_FILES="
utils/api.js
utils/store.js
pages/login/index.js
pages/login/index.wxml
styles/adapter.wxss
tools/test-api-param.js
"

echo ""
echo "════════════════════════════════════════════"
echo "  亏了 · 测试代码清理"
echo "════════════════════════════════════════════"
echo ""

if [ "$APPLY" -eq 1 ]; then
  echo "  模式：【真删】（会先备份到 .cleanup-backup/）"
else
  echo "  模式：【演练】—— 只报告，不删任何东西"
  echo "        确认无误后加 --apply 再跑一次。"
fi
echo ""

count=0
skipped=0

echo "【要删的文件】"
for rel in $BACKEND_FILES; do
  src="$ROOT/$rel"
  if [ ! -f "$src" ]; then
    echo "  - $rel  （本来就不存在，跳过）"
    skipped=$((skipped + 1))
    continue
  fi
  if [ "$APPLY" -eq 1 ]; then
    mkdir -p "$BACKUP/backend/$(dirname "$rel")"
    cp "$src" "$BACKUP/backend/$rel"
    rm -f "$src"
    echo "  ✓ 已备份并删除  $rel"
  else
    echo "  · 将删除          $rel"
  fi
  count=$((count + 1))
done

for rel in $FRONTEND_FILES; do
  src="$FRONT/$rel"
  if [ ! -f "$src" ]; then
    echo "  - 03-小程序前端/$rel  （本来就不存在，跳过）"
    skipped=$((skipped + 1))
    continue
  fi
  if [ "$APPLY" -eq 1 ]; then
    mkdir -p "$BACKUP/frontend/$(dirname "$rel")"
    cp "$src" "$BACKUP/frontend/$rel"
    rm -f "$src"
    echo "  ✓ 已备份并删除  03-小程序前端/$rel"
  else
    echo "  · 将删除          03-小程序前端/$rel"
  fi
  count=$((count + 1))
done

echo ""
echo "  共处理 $count 个文件（跳过 $skipped 个不存在的）"

# ---------------------------------------------------------------------------
# 三、还要手工改的地方（脚本不碰，避免误伤业务代码）
# ---------------------------------------------------------------------------
echo ""
echo "【还要手工改的地方】"
echo "  1. src/server.js —— 删掉「测试账号通道」那一段挂载"
echo "     （app.use('/api', require('./middleware/testAuth').testAuth);"
echo "       app.use('/api/test', require('./routes/test'));）"
echo "  2. src/config.js —— 删掉 test 配置块（test: { enabled: ... }）"
echo "  3. .env          —— 确认 TEST_MODE=false（或者整行删掉）"
echo "  4. package.json  —— 删掉 seed:test / cleanup:test / test:account /"
echo "                     test:cnparam / test:e2e 这几条 script"
echo "  5. 前端 pages/login/index.js —— 删掉「测试账号」那一段方法"
echo "     （loadTestAccounts / onTestAccountChange / onTestLogin / onClearTest）"
echo "  6. 前端 pages/login/index.wxml —— 删掉 .test-box 那一整块"
echo "  7. 前端 styles/adapter.wxss —— 删掉「十二、登录页 · 测试账号面板」整段"
echo "  8. 前端 utils/api.js —— 删掉 withTestParam + testLogin + testAccounts +"
echo "     request()/uploadPhoto() 里的 withTestParam(...) 调用"
echo "  9. 前端 utils/store.js —— 删掉 TEST_USER_KEY 常量及其导出"
echo " 10. 前端 app.wxss —— 跑一次 npm run build 重新生成"
echo ""

if [ "$APPLY" -eq 1 ]; then
  echo "  备份在：$BACKUP"
  echo "  确认没问题后，可以把 .cleanup-backup 一起删掉。"
else
  echo "  （以上都是【手工确认】项 —— 本脚本不碰它们，避免误伤业务代码）"
fi

echo ""
