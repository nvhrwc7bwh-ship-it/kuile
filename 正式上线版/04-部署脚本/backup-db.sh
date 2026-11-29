#!/bin/bash
# ============================================================================
# 亏了 · 正式上线版 · 数据库备份脚本
# ----------------------------------------------------------------------------
# 【小白须知】这个脚本做一件事：把 MySQL 的数据导出成一个 .sql.gz 文件，
#   存到本地，并【可选】上传到腾讯云 COS（异地）。
#
# 【为什么必须备份到「异地」】
#   自建 MySQL 的数据就在这台服务器的硬盘上。
#   如果备份也只存在这台机器上，那「盘坏了」= 数据和备份一起没了 = 备份白做。
#   所以备份必须多存一份到别的地方（这里用 COS —— 你已经有 COS 了，顺手）。
#
# 【怎么用】
#   1. chmod +x backup-db.sh
#   2. 手动跑一次测试：bash backup-db.sh
#   3. 加到定时任务（每天凌晨 3:17 自动跑）：
#      crontab -e
#      17 3 * * * /bin/bash /var/www/kuile/kuile/正式上线版/04-部署脚本/backup-db.sh >> /var/log/kuile-backup.log 2>&1
#
#      ⚠️ 路径里的 kuile 可能有两层（/var/www/kuile/kuile/...），
#         取决于当初 git clone 时在哪一层执行的。
#         用下面这行命令确认你机器上的真实路径：
#           ls -d /var/www/kuile/*/正式上线版/04-部署脚本/backup-db.sh
#
#      💡 前面加 /bin/bash 是因为定时任务的环境变量比你在终端里少，
#         不加的话可能找不到 mysqldump 命令。
#
#      【⚠️ 没验证过的备份等于没有备份】
#   跑通本脚本后，务必做一次【恢复演练】：
#   把备份文件恢复到一台临时机器上，跑几个 SELECT 确认数据完整。
#   见《上线执行清单》第 4 章「4.7 备份与恢复演练」。
#
# 【⚠️ 本脚本【只增不删】，唯一会删的是过期备份】
#   删除前会经过 assert_safe_to_delete 检查：
#   路径为空 / 是根目录 / 缺少标志文件 —— 任何一条不满足就拒绝执行。
#   备份文件本身永远不会被本脚本删掉（只删超过 KEEP_DAYS 天的旧文件）。
# ============================================================================

set -euo pipefail

# ---------------------------------------------------------------------------
# 环境识别（路径自动定位 + 安全校验）
# ---------------------------------------------------------------------------
source "$(cd "$(dirname "$0")" && pwd)/kuile-env.sh"
assert_env

# ---------------------------------------------------------------------------
# 配置区
# ---------------------------------------------------------------------------
DB_NAME="${DB_NAME:-kuile}"
DB_USER="${DB_USER:-kuile}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"

# COS 上传配置（留空则只做本地备份）
COS_REGION="${COS_REGION:-ap-guangzhou}"
COS_BUCKET="${COS_BUCKET:-}"
COS_SECRET_ID="${COS_SECRET_ID:-}"
COS_SECRET_KEY="${COS_SECRET_KEY:-}"
COS_BACKUP_PREFIX="${COS_BACKUP_PREFIX:-backups/}"

# 本地保留天数（超过就删掉旧备份，避免磁盘被撑满）
KEEP_DAYS="${KEEP_DAYS:-7}"

STAMP="$(date -u +%Y%m%d-%H%M%S)"
BACKUP_FILE="$BACKUP_DIR/${DB_NAME}-${STAMP}.sql.gz"

# ---------------------------------------------------------------------------
# 准备
# ---------------------------------------------------------------------------
echo "▶ 亏了 · 数据库备份  $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
echo "  · 后端目录：$BACKEND_DIR"

if [ ! -f "$ENV_FILE" ]; then
  echo "✗ 找不到 .env：$ENV_FILE"
  exit 1
fi

# 从 .env 里提取 DB_PASSWORD（避免密码出现在 ps 命令行里）
DB_PASSWORD="$(read_env_value DB_PASSWORD || true)"
if [ -z "$DB_PASSWORD" ]; then
  echo "✗ .env 里没有 DB_PASSWORD"
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
# 打上标记（后续所有删除操作都会检查这个标记 —— 防止路径写错一个字母就删错地方）
mark_backup_dir

# ---------------------------------------------------------------------------
# 1. 检查 mysqldump 是否存在
# ---------------------------------------------------------------------------
if ! command -v mysqldump >/dev/null 2>&1; then
  echo "✗ 没找到 mysqldump，请先安装：sudo apt-get install -y mysql-client"
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. 导出并压缩
# ---------------------------------------------------------------------------
# 【为什么用 mysqldump 而不是直接 cp 数据文件】
#   mysqldump 不是复制二进制文件，而是把数据翻译成 SQL 语句
#   （CREATE TABLE + 一串 INSERT INTO）。
#   优点：可读、可跨版本、可以只导部分表、恢复时不会因为版本差异出问题。
#   缺点：数据量大时慢（而且导出期间若有写入，可能导出到「半个事务」的状态）。
#   本项目数据量小（内测期几十条），速度完全不是问题。
#
# 【--single-transaction 的作用】
#   InnoDB 引擎下，这个参数会用一个一致性快照导出，
#   **不会锁表**，导出期间线上照常读写。对生产库很重要。
#
# 【--routines --triggers --events】
#   一起导出存储过程、触发器、事件。本项目目前没用，但加上更保险。
echo "  · 导出数据库 $DB_NAME…"
mysqldump \
  --host="$DB_HOST" \
  --port="$DB_PORT" \
  --user="$DB_USER" \
  --password="$DB_PASSWORD" \
  --single-transaction \
  --routines --triggers --events \
  --default-character-set=utf8mb4 \
  --set-gtid-purged=OFF \
  "$DB_NAME" | gzip -9 > "$BACKUP_FILE"

# ---------------------------------------------------------------------------
# 3. 校验备份文件（空文件是失败的备份）
# ---------------------------------------------------------------------------
FILE_SIZE=$(stat -c%s "$BACKUP_FILE")
if [ "$FILE_SIZE" -lt 1024 ]; then
  echo "✗ 备份文件异常小（${FILE_SIZE} 字节），可能是空的，保留以便排查：$BACKUP_FILE"
  exit 1
fi
chmod 600 "$BACKUP_FILE"
echo "  ✓ 备份完成：$BACKUP_FILE（$(du -h "$BACKUP_FILE" | cut -f1)）"

# ---------------------------------------------------------------------------
# 4. 上传到 COS（异地）
# ---------------------------------------------------------------------------
if [ -n "$COS_BUCKET" ] && [ -n "$COS_SECRET_ID" ] && [ -n "$COS_SECRET_KEY" ]; then
  if command -v coscmd >/dev/null 2>&1; then
    echo "  · 上传到 COS…"
    coscmd config -a "$COS_SECRET_ID" -s "$COS_SECRET_KEY" -r "$COS_REGION" >/dev/null 2>&1 || true
    if coscmd upload "$BACKUP_FILE" "${COS_BUCKET}/${COS_BACKUP_PREFIX}" >/dev/null 2>&1; then
      echo "  ✓ 已上传到 COS：${COS_BUCKET}/${COS_BACKUP_PREFIX}"
    else
      echo "  ⚠ COS 上传失败（本地备份已生成，请检查 coscmd 配置）"
    fi
  else
    echo "  ⚠ 没装 coscmd，跳过 COS 上传"
    echo "    安装：pip3 install coscmd"
  fi
else
  echo "  · 未配置 COS，跳过异地上传（⚠️ 这样备份只在本机，不够安全）"
fi

# ---------------------------------------------------------------------------
# 5. 清理过期本地备份
# ---------------------------------------------------------------------------
# 【⚠️ 这是本脚本唯一会「删」的动作，所以必须过安全检查】
#   find ... -delete 看着无害，但路径写错就会删掉不该删的东西。
#   所以先过 assert_safe_to_delete —— 它会拦住：
#     · 路径为空
#     · 路径是 / /root /home /var/www 这类危险位置
#     · 路径下没有预期的标志文件
#   另外还限定了 -name "${DB_NAME}-*.sql.gz" —— 只删本项目的备份文件，
#   就算路径算错了，也不会误伤别的 .gz 文件。
echo "  · 清理 ${KEEP_DAYS} 天前的本地备份…"

# 两道检查：
#   ① assert_safe_to_delete —— 路径非空、不是危险位置
#   ② assert_is_backup_dir  —— 目录里有我们的标记文件（防止路径写错一个字母）
if assert_safe_to_delete "$BACKUP_DIR" && assert_is_backup_dir "$BACKUP_DIR"; then
  find "$BACKUP_DIR" -name "${DB_NAME}-*.sql.gz" -type f -mtime +"$KEEP_DAYS" -delete 2>/dev/null || true
else
  echo "  ⚠ 跳过清理（安全检查未通过）"
fi

echo ""
echo "✅ 备份流程结束"
echo "  · 本次备份：$BACKUP_FILE"
echo "  · 恢复演练（强烈建议至少做一次）："
echo "      gunzip -c $BACKUP_FILE | mysql -u $DB_USER -p $DB_NAME"
echo ""
echo "  💡 想加每天自动备份："
echo "      crontab -e"
echo "      然后加一行："
echo "      17 3 * * * /bin/bash $SCRIPT_DIR/backup-db.sh >> /var/log/kuile-backup.log 2>&1"
