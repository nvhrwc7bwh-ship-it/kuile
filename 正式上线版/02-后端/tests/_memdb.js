/**
 * 亏了 · 正式上线版 · 内存数据库替身（测试用）
 * ===========================================================================
 * 【小白须知】
 *   这是一个「假数据库」—— 不需要装 MySQL 就能跑测试。
 *   它只支持本项目代码里实际用到的几种 SQL（增删改查）。
 *
 * 【谁在用】tests/flow.test.js 与 tests/beta-deposit.test.js 共用。
 * ===========================================================================

 * 内存数据库替身
 * ------------------------------------------------------------------------ */
function makeMemDb() {
  const tables = {};
  let seq = 0;

  function rowsOf(name) {
    if (!tables[name]) tables[name] = [];
    return tables[name];
  }

  /**
   * 从 start 位置（某个左括号之后）取出括号配平的内容
   */
  function extractParenContent(str, start) {
    let depth = 1;
    let i = start;
    while (i < str.length && depth > 0) {
      if (str[i] === '(') depth++;
      else if (str[i] === ')') depth--;
      i++;
    }
    return str.slice(start, i - 1);
  }

  /**
   * 极简 SQL 执行器
   * 只支持代码里实际用到的语句形态。
   */
  function exec(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    let m;

    /* ---- SHOW TABLES ---- */
    /* 列出所有表 —— 用来测「自动适配表名」的探测逻辑 */
    if (/^SHOW\s+TABLES/i.test(s)) {
      return Object.keys(tables).map(function (t) {
        /* MySQL 的列名是 Tables_in_<库名>，这里给一个通用名字 */
        const o = {};
        o['Tables_in_db'] = t;
        return o;
      });
    }

    /* ---- SHOW COLUMNS FROM `x` ---- */
    /* 列出某张表的列 —— 同上 */
    if (/^SHOW\s+COLUMNS\s+FROM/i.test(s)) {
      const cm = s.match(/^SHOW\s+COLUMNS\s+FROM\s+`?(\w+)`?/i);
      if (!cm) return [];
      const rows = rowsOf(cm[1]);
      /* 列名从第一行的键里推断；空表就返回空 */
      if (!rows.length) return [];
      const cols = Object.keys(rows[0]);
      return cols.map(function (c) {
        const o = {};
        o.Field = c;
        o.Type = 'varchar(255)';
        o.Null = 'YES';
        o.Key = '';
        o.Default = null;
        o.Extra = '';
        return o;
      });
    }

    /* ---- INSERT ---- */
    if ((m = s.match(/^INSERT INTO `?(\w+)`?\s*\(/i))) {
      const table = m[1];
      const rows = rowsOf(table);

      /* 列名列表（括号配平提取） */
      const colList = extractParenContent(s, s.indexOf('(') + 1);
      const cols = colList.split(',').map((c) => c.trim().replace(/`/g, ''));

      /* VALUES 元组（括号配平提取） */
      const vIdx = s.search(/VALUES\s*\(/i);
      if (vIdx < 0) return { affectedRows: 0 };
      const vContent = extractParenContent(s, s.indexOf('(', vIdx) + 1);
      const values = splitTop(vContent, ',').map((v) => v.trim());

      /* 把 values 与 params 按 ? 占位对齐 */
      const p = (params || []).slice();
      const resolved = values.map((v) => {
        if (v === '?') return p.shift();
        if (/^'(.*)'$/.test(v)) return v.replace(/^'(.*)'$/, '$1');
        if (/^JSON_ARRAY\(\)$/i.test(v)) return '[]';
        if (/^NOW\(\)$/i.test(v)) return new Date().toISOString();
        return v;
      });

      /* Date 参数保持 Date 对象（真实 MySQL 会存 DATETIME） */
      cols.forEach((c, i) => {
        if (resolved[i] instanceof Date) resolved[i] = resolved[i].toISOString();
      });

      const obj = {};
      cols.forEach((c, i) => { obj[c] = resolved[i] !== undefined ? resolved[i] : null; });
      obj.id = obj.id || ('id_' + (++seq));
      obj.created_at = obj.created_at || new Date().toISOString();

      /* 个别表的列默认值（真 MySQL 靠 DEFAULT，这个替身不读建表语句）
       * ⚠️ 2026-12-07：objection.status 默认 'pending' —— 人工审核按它找待处理的异议 */
      if (table === 'objection' && (obj.status === null || obj.status === undefined)) {
        obj.status = 'pending';
      }
      /* ⚠️ 2026-12-16：notification 的 is_read / dismissed 默认 0、read_key 默认 ''
       *   （001_init / 002 / 007 迁移）—— 标已读时插的 read_mark 行不写这几列，
       *   不补默认值的话 readKeysOf 的 `dismissed = 0` 永远匹配不上。 */
      if (table === 'notification') {
        if (obj.is_read === null || obj.is_read === undefined) obj.is_read = 0;
        if (obj.dismissed === null || obj.dismissed === undefined) obj.dismissed = 0;
        if (obj.read_key === null || obj.read_key === undefined) obj.read_key = '';
      }

      /* ON DUPLICATE KEY UPDATE 分支 */
      if (/ON\s+DUPLICATE\s+KEY\s+UPDATE/i.test(s)) {
        const updPart = s.match(/ON\s+DUPLICATE\s+KEY\s+UPDATE\s+([\s\S]+)$/i)[1];
        const updCols = [];
        const updVals = [];
        const upRe = /`?(\w+)`?\s*=\s*VALUES\s*\(\s*`?(\w+)`?\s*\)/gi;
        let um;
        while ((um = upRe.exec(updPart)) !== null) {
          updCols.push(um[1]);
          updVals.push(um[2]);
        }
        if (updCols.length) {
          const exist = rows.find((r) => updCols.every((c) => r[c] === obj[updVals[updCols.indexOf(c)]]));
          if (exist) {
            updCols.forEach((c, i) => { exist[c] = obj[updVals[i]]; });
            return { insertId: 0, affectedRows: 1 };
          }
        }
      }

      rows.push(obj);
      return { insertId: obj.id, affectedRows: 1 };
    }

    /* ---- UPDATE ---- */
    if ((m = s.match(/^UPDATE `?(\w+)`?/i))) {
      const table = m[1];
      const rows = rowsOf(table);
      const whereIdx = s.indexOf('WHERE');
      const setPart = whereIdx > 0 ? s.slice(s.indexOf('SET') + 3, whereIdx) : '';
      const wherePart = whereIdx > 0 ? s.slice(whereIdx) : '';

      const setCols = splitTop(setPart, ',').map((c) => c.trim().split('=')[0].trim().replace(/`/g, ''));
      const setOps = splitTop(setPart, ',').map((c) => c.trim().split('=').slice(1).join('=').trim());

      /* ⚠️ 顺序很重要：SET 里的 ? 在前，WHERE 里的 ? 在后。
       *   所以先把参数按【占位符出现顺序】切成两段 —— SET 一段、WHERE 一段。 */
      const setCount = (setPart.match(/\?/g) || []).length;
      const setParamsAll = (params || []).slice(0, setCount);
      const whereParamsAll = (params || []).slice(setCount);

      /* 每个 setOp 里的 ? 从第几个参数开始取 —— 按出现顺序数 */
      const opParamStart = [];
      let pcursor = 0;
      setOps.forEach(function (op) {
        opParamStart.push(pcursor);
        pcursor += (op.match(/\?/g) || []).length;
      });

      const where = parseWhere(wherePart, whereParamsAll, 0);
      let n = 0;
      for (const r of rows) {
        if (!matchWhere(r, where)) continue;
        /* ⚠️ setValues 必须【按行】算，不能提前算好 ——
         *   SET x = x + 1 这种自增语句依赖【该行当前的值】。
         *   之前是在循环外用空 row {} 算的，
         *   于是每次自增都变成「0 + 1 = 1」——
         *   累加计数永远停在 1，看起来像「计数没涨」。
         *
         *   真实 MySQL 的语义就是【逐行按当前值计算】，这里要跟它一致。
         *
         * ⚠️ 但参数值【每行都一样】（同一个 ? 绑定同一个值）——
         *   所以不能靠 shift() 顺序消费参数（那样第二行就没参数了），
         *   也不能给每个 op 同一份参数副本（那样三个 ? 会都取到第一个值）。
         *   正确做法：按 op 预先算好它该取哪几个参数，逐行只重算列引用。 */
        const setValues = setOps.map(function (op, i) {
          const start = opParamStart[i];
          const cnt = (op.match(/\?/g) || []).length;
          return evalExpr(op, setParamsAll.slice(start, start + cnt), r);
        });
        setCols.forEach((c, i) => { r[c] = setValues[i]; });
        n++;
      }
      return { affectedRows: n };
    }

    /* ---- DELETE ---- */
    if ((m = s.match(/^DELETE FROM `?(\w+)`?/i))) {
      const table = m[1];
      const rows = rowsOf(table);
      const whereIdx = s.indexOf('WHERE');
      const wherePart = whereIdx > 0 ? s.slice(whereIdx) : '';
      const where = parseWhere(wherePart, params, 0);
      const keep = rows.filter((r) => !matchWhere(r, where));
      const n = rows.length - keep.length;
      tables[table] = keep;
      return { affectedRows: n };
    }

      /* ---- SELECT ---- */
      if ((m = s.match(/^SELECT /i))) {
        /* ⚠️ 2026-12-04：找【括号外的】SQL 关键字
         *
         * 【为什么不能用 s.match(/\bFROM\s+.../) / s.indexOf(' WHERE ')]
         *   那两个都会匹配到【第一个】出现的关键字 ——
         *   而 `SELECT f.*, (SELECT COUNT(*) FROM flag_witness fw WHERE ...) AS witness_count
         *      FROM flag f JOIN user u ON ... WHERE f.user_id = ?`
         *   里子查询的 FROM / WHERE 都排在主表的前面，
         *   于是：
         *     · 主表被认成了 flag_witness（子查询的表）→ 查错表
         *     · WHERE 被截成了子查询的 WHERE → 主表的过滤条件丢失 → 查空
         *
         * 【症状】
         *   ① rows[0].id 是 undefined
         *   ② rows.length = 0（WHERE 条件失效，字段全丢）
         *   → 首页四格的 applyCount / pendingCount 永远是 0
         *
         * 【怎么修】
         *   子查询里的关键字一定在【括号内】，
         *   所以只认【括号外】的那些。
         *   （顶层 FROM / WHERE / ORDER BY 各只有一个 —— 主查询的。） */
        function findTopLevel(text, keyword) {
          let depth = 0;
          let lastTop = -1;
          const up = text.toUpperCase();
          const kw = keyword.toUpperCase() + ' ';
          for (let i = 0; i < up.length; i++) {
            const ch = text[i];
            if (ch === '(') { depth++; continue; }
            if (ch === ')') { depth--; continue; }
            if (depth === 0 && up.startsWith(kw, i)) {
              /* ⚠️ 返回的是【关键字之后】的位置（跳过关键字和它后面的空格）——
               *   这样调用方直接 slice(whereIdx) 就能拿到条件部分，
               *   不用再自己数要跳过几个字符
               *   （早先写的是 s.indexOf(' WHERE ')，返回的是【空格】的位置，
               *    所以调用方要 +7；换成 findTopLevel 后统一成直接 slice）。 */
              lastTop = i + kw.length;
              i += kw.length - 1;
            }
          }
          return lastTop;
        }

        /* 提取主表
         * ⚠️ topFrom 指向的是「FROM 」之后 —— 主表名从那儿开始 */
        const topFrom = findTopLevel(s, 'FROM');
        const fromM = topFrom >= 0
          ? s.slice(topFrom - 5).match(/\bFROM\s+`?(\w+)`?(?:\s+(?:AS\s+)?(\w+))?/i)
          : null;
        const table = fromM ? fromM[1] : null;
        const tableAlias = fromM && fromM[2] ? fromM[2] : null;
        let rows = table ? rowsOf(table).slice() : [];

        /* JOIN 进来的表：合并字段（按别名归属）
         *
         * ⚠️ 早先这里是「把 JOIN 表的所有行都合并进来」——
         *    于是 `FROM session s JOIN user u ON u.id = s.user_id WHERE s.token = ?`
         *    会把【所有用户】的字段都灌到 session 行上，
         *    结果不管 token 是谁的，读出来的 user 永远是「最后一个用户」。
         *    —— 真 MySQL 是按 ON 条件关联的，不会这样。
         *    现在改成：按 ON 条件逐行匹配，只合并【真正关联上】的那些行。 */
        const joinRe = /\bJOIN\s+`?(\w+)`?(?:\s+(?:AS\s+)?(\w+))?\s+ON\s+([\s\S]*?)(?=\s+(?:JOIN|WHERE|ORDER|GROUP|LIMIT)\s|$)/gi;
        let jm;
        const joined = [];
        while ((jm = joinRe.exec(s)) !== null) {
          joined.push({ table: jm[1], alias: jm[2] || jm[1], on: jm[3] });
        }

        /* ⚠️ 2026-12-04 修：JOIN 关联必须在【WHERE 之前】做完
         *
         * 【原来错在哪】
         *   顺序是「先按 WHERE 过滤主表行 → 再合并 JOIN 表的字段」，
         *   于是 WHERE 里引用【JOIN 表】的列时拿不到值：
         *     SELECT ... FROM flag_witness fw
         *       JOIN flag f ON f.id = fw.flag_id
         *      WHERE fw.user_id = ? AND f.status = 'running'
         *   `f.status` 被当成了主表 flag_witness 的 status 列 → 永远不等 → 查空。
         *
         * 【症状】
         *   见证席「打卡状态守卫」专项测试里，
         *   buildNotifs 一条 verdict_todo 都算不出来（真实 MySQL 上是正常的）。
         *
         * 【怎么修】
         *   先把 JOIN 表按 ON 条件关联到每一行主表行上（attachJoins），
         *   过滤时让 matchWhere 能按【别名】找到 JOIN 表的列。
         *   （真 MySQL 的 JOIN 是在 WHERE 之前执行的，顺序本来就是这样。） */
        function attachJoins(r) {
          const extra = {};
          joined.forEach(function (j) {
            const jrows = rowsOf(j.table);
            jrows.forEach(function (jr) {
              /* ⚠️ 链式 JOIN：ON 条件可能引用【前面已经 JOIN 进来的别名】——
               *   `JOIN flag f ON f.id = fw.flag_id JOIN user u ON u.id = f.user_id`
               *   第二个 JOIN 的 ON 引用了 f（第一个 JOIN 的别名），
               *   所以要把已经关联好的 extra 一起传进去。 */
              if (!matchJoinOn(j.on, jr, r, tableAlias, joined, extra, j.alias)) return;
              if (!extra[j.alias]) extra[j.alias] = {};
              Object.assign(extra[j.alias], jr);
            });
          });
          return extra;
        }

        const rowExtras = rows.map(function (r) { return attachJoins(r); });

        /* WHERE
         * ⚠️ 用 findTopLevel 找【括号外的】WHERE ——
         *   早先这里用 s.indexOf(' WHERE ')，会截到子查询里的 WHERE，
         *   主查询的过滤条件就整段丢了（查出来是空表）。
         *   （详见上面 findTopLevel 的注释。） */
        const whereIdx = findTopLevel(s, 'WHERE');
        if (whereIdx > 0) {
          const wherePart = s.slice(whereIdx);
          const where = parseWhere(wherePart, params, 0);
          const kept = [];
          const keptExtras = [];
          rows.forEach(function (r, i) {
            if (!matchWhere(r, where, rowExtras[i], tableAlias)) return;
            kept.push(r);
            keptExtras.push(rowExtras[i]);
          });
          rows = kept;
          rowExtras.length = 0;
          keptExtras.forEach(function (e) { rowExtras.push(e); });
        }

        /* ORDER BY
         * ⚠️ 同样要用顶层的 ORDER BY（子查询里也可能有 ORDER BY）。 */
        const orderIdx = findTopLevel(s, 'ORDER BY');
        if (orderIdx > 0) {
          const orderPart = s.slice(orderIdx);
          const limitM = orderPart.match(/\sLIMIT\s+(\d+)/i);
          const orderPartClean = limitM ? orderPart.slice(0, limitM.index) : orderPart;
          const orderSpecs = orderPartClean.split(',').map((spec) => {
            const sp = spec.trim().split(/\s+/);
            return { col: sp[0].replace(/`/g, ''), desc: /desc/i.test(sp[1] || '') };
          });
          rows.sort((a, b) => {
            for (const o of orderSpecs) {
              const av = toComparable(a[o.col]);
              const bv = toComparable(b[o.col]);
              if (av < bv) return o.desc ? 1 : -1;
              if (av > bv) return o.desc ? -1 : 1;
            }
            return 0;
          });
          if (limitM) rows = rows.slice(0, Number(limitM[1]));
        }

      /* SELECT 列表
       * ⚠️ topFrom 指向「FROM 」之后 —— 往前找主表 FROM 的起点，
       *   再截出 SELECT 列表。
       *   早先这里用 s.indexOf('FROM ')，会截到子查询里的 FROM，
       *   导致 selPart 里混进 `COUNT(`，被误判成聚合查询，
       *   f.* 的字段全丢。
       *   （详见上面 findTopLevel 的注释。） */
      const selPart = topFrom > 5 ? s.slice(7, topFrom - 5) : s.slice(7);

        /* ---- 聚合函数 ----
         * ⚠️ 这里必须【永远返回一行】——
         *    真 MySQL 里 `SELECT SUM(x) FROM t` 即使表是空的也返回一行（值为 0），
         *    而 `SELECT COUNT(*) FROM t` 也是一行。
         *    早先只处理了 COUNT(*)，
         *    于是 `SELECT COALESCE(SUM(like_count), 0) AS c FROM flag` 在空表上
         *    返回了 0 行 → 上层读 `.c` 直接抛
         *    "Cannot read properties of null (reading 'c')" → 接口 500。
         *    —— 这是【内存替身的局限】，真库不会有这个问题。 */
        const aggMatch = selPart.match(/^\s*(COALESCE\s*\(\s*)?(SUM|COUNT|MAX|MIN|AVG)\s*\(([^)]*)\)/i);
        if (aggMatch) {
          const fn = aggMatch[2].toUpperCase();
          const arg = aggMatch[3].trim();
          let value = 0;

          if (fn === 'COUNT') {
            if (arg === '*' || arg === '') {
              value = rows.length;
            } else {
              /* COUNT(DISTINCT col) / COUNT(col) —— 忽略 null */
              const col = arg.replace(/DISTINCT\s+/i, '').replace(/`/g, '');
              const seen = new Set();
              rows.forEach(function (r) {
                if (r[col] !== null && r[col] !== undefined) seen.add(r[col]);
              });
              value = seen.size;
            }
          } else {
            /* SUM / MAX / MIN / AVG —— 取某列的值 */
            const col = arg.replace(/`/g, '');
            const vals = rows
              .map(function (r) { return Number(r[col]); })
              .filter(function (v) { return !Number.isNaN(v); });
            if (fn === 'SUM') value = vals.reduce(function (a, b) { return a + b; }, 0);
            else if (fn === 'AVG') value = vals.length ? vals.reduce(function (a, b) { return a + b; }, 0) / vals.length : 0;
            else if (fn === 'MAX') value = vals.length ? Math.max.apply(null, vals) : 0;
            else if (fn === 'MIN') value = vals.length ? Math.min.apply(null, vals) : 0;
          }

          /* 别名：AS c 之类；没有就用函数名 */
          const aliasM = selPart.match(/\bAS\s+(\w+)\s*$/i);
          const o = {};
          o[aliasM ? aliasM[1] : 'c'] = value;
          return [o];
        }

        /* ⚠️ 2026-12-04 修：只有【整个 SELECT 列表就是 COUNT(*)】才算聚合
         *
         * 【原来的 bug】
         *   `const isCount = /COUNT\(\*\)/i.test(selPart);`
         *   没有行首锚定 —— 于是
         *     SELECT f.*, u.nickname, (SELECT COUNT(*) FROM flag_witness ...) AS witness_count
         *   里的【子查询】里的 COUNT(*) 也被算上了，
         *   走进这个分支直接 `return [{ c: rows.length }]`，
         *   f.* 的所有字段（包括 id）全部丢失。
         *
         * 【症状】
         *   rows[0].id 是 undefined → 拿 id 做后续查询的地方全都查空
         *   （首页四格的 applyCount / pendingCount 永远是 0）
         *
         * 【怎么修】
         *   要求 COUNT(*) 前面没有别的字段 ——
         *   即去掉空白后，SELECT 列表就是 `COUNT(*)` 本身。
         *   （上面那个带行首锚点的 aggMatch 已经覆盖了
         *     `COALESCE(SUM(x),0) AS c` 这种写法。） */
        const isCount = /^\s*COUNT\s*\(\s*\*\s*\)\s*(AS\s+\w+\s*)?$/i.test(selPart);
        if (isCount) return [{ c: rows.length }];

        /* 提取字段别名
         *
         * ⚠️ 默认别名要取【列名】，不能取「表别名.列名」——
         *    真 MySQL 里 `SELECT u.credit_score FROM ...` 返回的键是
         *    `credit_score`，不是 `u.credit_score`。
         *    早先这里保留了前缀，于是上层读 row.credit_score 读不到，
         *    表现成「字段都是 undefined」。
         */
        const fields = [];
        const hasStar = /\*/.test(selPart);
        const fRe = /(?:^|,)\s*([\w.]+)\s*(?:AS\s+(\w+))?(?=\s*,|$)/gi;
        let fm;
        while ((fm = fRe.exec(selPart)) !== null) {
          if (!fm[1] || fm[1].toUpperCase() === 'COUNT') continue;
          /* 有 AS 用 AS 的名字；没有就用列名（去掉表前缀） */
          const alias = fm[2] || fm[1].split('.').pop();
          fields.push({ src: fm[1], alias: alias });
        }

        /* 把 JOIN 表的字段并进来
         *
         * ⚠️ 这里是【逐主表行】做的 ——
         *    早先是把 JOIN 表的所有行都合并进来，于是
         *    FROM session s JOIN user u ON u.id = s.user_id WHERE s.token = ?
         *    会把【所有用户】的字段灌到 session 行上，
         *    结果不管 token 是谁的，读出来的 user 永远是「最后一个用户」。
         *    —— 真 MySQL 按 ON 条件逐行关联，不会这样。
         *    现在改成按 ON 条件逐行匹配。 */
        return rows.map((r, ri) => {
          const o = {};
          /* 有通配符时先铺开主表整行 */
          if (hasStar) Object.assign(o, r);

          /* ⚠️ 2026-12-04：复用【WHERE 阶段】算好的 JOIN 关联结果 ——
           *   关联只算一次，两处用同一份数据，
           *   不会出现「WHERE 里能匹配、SELECT 里取不到」的不一致。 */
          const extra = rowExtras[ri] || {};

          for (const f of fields) {
            if (f.src === '*') {
              Object.assign(o, r);
            } else if (f.src.includes('.')) {
              const [maybeAlias, maybeCol] = f.src.split('.');
              const col = maybeCol || maybeAlias;
              const owner = maybeCol ? maybeAlias : null;
              if (owner && extra[owner]) {
                o[f.alias] = extra[owner][col];
              } else {
                o[f.alias] = r[col];
              }
            } else {
              o[f.alias] = r[f.src];
            }
          }
          return o;
        });
      }

    return { affectedRows: 0 };
  }

  /**
   * 判断 JOIN 表的一行 jr 是否与主表当前行 r 满足 ON 条件
   *
   * 【支持的写法】
   *   u.id = s.user_id      —— 等号两边各是一个「表别名.列」
   *   u.id = ?              —— 等号右边是占位符
   *   多条件用 AND 连接
   *
   * 【怎么判断哪边是 JOIN 表、哪边是主表】
   *   靠【表别名】，不靠列名 ——
   *   列名不可靠（user 表和 session 表都有 id，user_stat 也有 user_id），
   *   而且内存替身会给每行自动补一个 id 列，更不能靠列名猜。
   *   所以：ON 条件里出现的「别名.列」，
   *   别名等于 JOIN 表的别名 → 取 JOIN 表这一行的值；
   *   别名等于主表别名（或没写别名）→ 取主表当前行的值。
   *
   * @param {string} on ON 条件文本
   * @param {object} jr JOIN 表的一行
   * @param {object} r  主表当前行
   * @param {string} mainAlias 主表别名
   * @param {Array} joined 所有 JOIN 表（含 alias）
   * @param {object} extra 已经关联好的别名 → 行（链式 JOIN 用）
   * @param {string} selfAlias 当前正在关联的这个 JOIN 表的别名
   * @returns {boolean} 是否关联得上
   */
  function matchJoinOn(on, jr, r, mainAlias, joined, extra, selfAlias) {
    if (!on) return true;

    const extras = extra || {};

    /* 取某一侧的值：
     *   ① 别名是【当前 JOIN 表自己】→ 取 jr
     *   ② 别名是【前面已 JOIN 的表】→ 取 extras[alias]
     *   ③ 别名是【主表】或没写别名 → 取主表当前行 r
     *   ④ 别名是【后面才 JOIN 的表】（还没关联）→ 拿不到 → undefined（不匹配） */
    function sideValue(alias, col) {
      if (!alias) return r[col];
      if (alias === selfAlias) return jr[col];
      if (alias === mainAlias) return r[col];
      if (extras[alias]) return extras[alias][col];
      return undefined;
    }

    const parts = on.split(/\s+AND\s+/i);
    for (const part of parts) {
      const m = part.match(/([\w.]+)\s*=\s*([\w.?]+)/);
      if (!m) continue;

      const left = m[1];
      const right = m[2];

      /* 拆成「别名」和「列」 */
      const lp = left.split('.');
      const rp = right.split('.');
      const lAlias = lp.length > 1 ? lp[0] : null;
      const lCol = lp[lp.length - 1];
      const rAlias = rp.length > 1 ? rp[0] : null;
      const rCol = rp[rp.length - 1];

      /* 取值 —— sideValue 已经能区分「自己 / 前面 JOIN 的 / 主表」*/
      const lval = sideValue(lAlias, lCol);
      const rval = sideValue(rAlias, rCol);

      /* 占位符 ? —— 直接当作「一定不等」处理不了（内存库不传参），跳过这条 */
      if (lCol === '?' || rCol === '?') continue;

      if (String(lval) !== String(rval)) return false;
    }
    return true;
  }

  /** 把 "a = ?, b = ?" 拆成列数组和值数组 */
  function parseWhere(wherePart, params, skip) {
    const cols = [];
    const vals = [];
    /* ⚠️【字面量也要认】—— 2026-12-01 修的既有缺陷
     *   原来这条正则只匹配「运算符后面跟一个 ?」，
     *   于是 `WHERE status = 'accepted'` 这种【写死值的条件】
     *   被整个忽略 —— 条件不生效，查询返回的��比应该的多。
     *   （真 MySQL 里字面量条件是正常工作的。）
     *
     *   现在两种都认：
     *     · `col = ?`        → 值从 params 里取
     *     · `col = 'accepted'` → 值从字面量里取
     *
     *   ⚠️ 为什么之前没被发现：
     *     业务代码里 WHERE 大多用 ? 占位符（安全、参数化），
     *     偶尔用字面量（status='accepted' 这种）就悄悄失灵。
     *     —— 见证席的档位测试就是被这个绊住的。
     */
    const re = /`?([\w.]+)`?\s*(>=|<=|<>|!=|=|>|<)\s*(\?|'[^']*'|"[^"]*"|\d+)/gi;
    let m;
    while ((m = re.exec(wherePart)) !== null) {
      /* ⚠️ 表别名要剥掉 ——
       *   `ra.user_id <> ?` 里的列名是「ra.user_id」，
       *   但行里的列名是「user_id」。
       *   真 MySQL 里 `ra.user_id` 和 `user_id` 指的是同一列，
       *   内存替身也得一样，否则这条条件永远不成立。
       *
       * ⚠️ 2026-12-04：但【别名本身要留着】——
       *   `f.status = 'running'` 里的 status 属于 JOIN 表 flag（别名 f），
       *   不属于主表。剥掉别名会把它错当成主表的列 → 条件永远不成立。
       *   所以这里把「别名」和「列名」分开存。 */
      const rawCol = m[1].split('.');
      const hasAlias = rawCol.length > 1;
      cols.push({
        col: rawCol[rawCol.length - 1],
        alias: hasAlias ? rawCol[0] : null,
        op: m[2],
      });
      /* 值：? → 从 params 取；字面量 → 去掉引号直接用 */
      const raw = m[3];
      if (raw === '?') {
        vals.push(params.shift());
      } else if (raw.charAt(0) === "'" || raw.charAt(0) === '"') {
        vals.push(raw.slice(1, -1));
      } else {
        vals.push(Number(raw));
      }
    }

    /* ---- IN (...) ----
     * ⚠️ 为什么这里要单独处理 ——
     *   真 MySQL 的 `col IN (?, ?, ?)` 是最常见的写法之一，
     *   但上面那条正则只认「运算符后面跟一个 ?」，
     *   于是 IN 列表被整体忽略 —— WHERE 条件看起来没生效，
     *   查出来的行比应该的多（或者少）。
     *   见证席召集令的报名名单查询就用了
     *   `ra.status IN ('applied','accepted','declined')`。
     *
     *   这里补上：列名 + IN + 括号里的值列表（字面量或 ?）。 */
    const inRe = /`?([\w.]+)`?\s+IN\s*\(([^)]*)\)/gi;
    let im;
    while ((im = inRe.exec(wherePart)) !== null) {
      const rawCol = im[1].split('.');
      const hasAlias = rawCol.length > 1;
      const col = rawCol[rawCol.length - 1];
      const list = splitTop(im[2], ',')
        .map(function (x) { return x.trim(); })
        .filter(Boolean)
        .map(function (x) {
          if (x === '?') return params.shift();
          /* 去掉引号 —— 'applied' → applied */
          return x.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
        });
      cols.push({
        col: col,
        alias: hasAlias ? rawCol[0] : null,
        op: 'IN',
        list: list,
      });
    }

    return { cols, vals };
  }

  function matchWhere(row, where, extra, mainAlias) {
    const aliases = extra || {};
    for (let i = 0; i < where.cols.length; i++) {
      const c = where.cols[i];
      const v = where.vals[i];
      /* ⚠️ 2026-12-04：列名可能带【表别名】——
       *   · `WHERE f.status = 'running'` 里的 status 属于 JOIN 表 flag（别名 f）
       *   · `WHERE fw.user_id = ?` 里的 user_id 属于【主表】flag_witness（别名 fw）
       *   取不到就当成不匹配（真 MySQL 也一样：列不存在 → 报错/不匹配）。 */
      let rv;
      if (c.alias) {
        if (aliases[c.alias]) rv = aliases[c.alias][c.col];
        else if (mainAlias && c.alias === mainAlias) rv = row[c.col];
        else rv = undefined;
      } else {
        rv = row[c.col];
      }

      /* IN：值在列表里才匹配 */
      if (c.op === 'IN') {
        const hit = c.list.some(function (x) { return String(x) === String(rv); });
        if (!hit) return false;
        continue;
      }

      if (c.op === '=' && String(rv) !== String(v)) return false;
      if ((c.op === '!=' || c.op === '<>') && String(rv) === String(v)) return false;
      /* 日期/数值比较：把两边都转成可比较的数值 */
      const nv = toComparable(rv);
      const mv = toComparable(v);
      if (c.op === '>' && !(nv > mv)) return false;
      if (c.op === '<' && !(nv < mv)) return false;
      if (c.op === '>=' && !(nv >= mv)) return false;
      if (c.op === '<=' && !(nv <= mv)) return false;
    }
    return true;
  }

  /**
   * 把值转成可比较的数值
   * Date 对象、ISO 日期字符串、日期型字符串都能转
   */
  function toComparable(v) {
    if (v === null || v === undefined) return NaN;
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number') return v;
    const s = String(v);
    /* ISO8601 或 'YYYY-MM-DD HH:mm:ss' 形式 */
    if (/^\d{4}-\d{2}-\d{2}[T ]/.test(s)) {
      const t = Date.parse(s.replace(' ', 'T'));
      if (!Number.isNaN(t)) return t;
    }
    const n = Number(s);
    if (!Number.isNaN(n) && s.trim() !== '') return n;
    return NaN;
  }

  function evalExpr(expr, params, row) {
    const e = expr.trim();
    if (e === '?') return params.shift();
    if (/^NOW\(\)/i.test(e)) return new Date().toISOString();
    if (/^JSON_ARRAY\(/i.test(e)) {
      /* JSON_ARRAY(?) 之类：把 ? 取出来，其余忽略 */
      while (params.length && /\?/.test(e)) {
        e = e.replace(/\?/, "'" + String(params.shift()).replace(/'/g, '') + "'");
      }
      return e;
    }
    if (/^\w+\s*\+\s*\?/i.test(e)) {
      const col = e.match(/^(\w+)/)[1];
      return Number(row[col] || 0) + Number(params.shift());
    }
    /* 自增自减：col + 1 / col - 1（字面量形式） */
    if (/^(\w+)\s*\+\s*(\d+(?:\.\d+)?)$/i.test(e)) {
      const g = e.match(/^(\w+)\s*\+\s*(\d+(?:\.\d+)?)$/i);
      return Number(row[g[1]] || 0) + Number(g[2]);
    }
    if (/^(\w+)\s*-\s*(\d+(?:\.\d+)?)$/i.test(e)) {
      const g = e.match(/^(\w+)\s*-\s*(\d+(?:\.\d+)?)$/i);
      return Number(row[g[1]] || 0) - Number(g[2]);
    }
    if (/^\w+\s*-\s*\?/i.test(e)) {
      const col = e.match(/^(\w+)/)[1];
      return Number(row[col] || 0) - Number(params.shift());
    }
    if (/^GREATEST\(/.test(e)) {
      const g = e.match(/GREATEST\(([^,]+),\s*(\w+)\s*-\s*(\d+)\)/i);
      if (g) {
        const cur = Number(row[g[2]] || 0);
        return Math.max(cur - Number(g[3]), 0);
      }
    }
    if (/^VALUES\(/i.test(e)) return e;
    /* 字面量：去掉引号 */
    if (/^'.*'$/.test(e)) return e.replace(/^'(.*)'$/, '$1');
    /* 数字 */
    if (/^-?\d+(\.\d+)?$/.test(e)) return Number(e);
    return e;
  }

  function splitTop(str, sep) {
    const out = [];
    let depth = 0;
    let cur = '';
    for (const ch of str) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out;
  }

  return {
    tables,
    rowsOf,
    exec,
    async query(sql, params) { return exec(sql, (params || []).slice()); },
    async queryOne(sql, params) {
      const r = await exec(sql, (params || []).slice());
      return r.length ? r[0] : null;
    },
    async execute(sql, params) { return exec(sql, (params || []).slice()); },
    async transaction(fn) {
      return fn({
        query: async (sql, p) => exec(sql, (p || []).slice()),
        queryOne: async (sql, p) => { const r = await exec(sql, (p || []).slice()); return r.length ? r[0] : null; },
        execute: async (sql, p) => exec(sql, (p || []).slice()),
      });
    },
    async ping() { return true; },
    async close() {},
  };
}

module.exports = { makeMemDb };