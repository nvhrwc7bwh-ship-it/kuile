#!/bin/bash
set -e
cd "/var/www/kuile/kuile/正式上线版/02-后端"
node -e 'require("./src/services/supportTicket"); console.log("mod_ok")'
test -f migrations/018_support_ticket.sql && echo files_ok
node - <<'JS'
const config = require('./src/config');
const mysql = require('mysql2/promise');
(async () => {
  const c = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
  });
  const [r] = await c.query("SHOW TABLES LIKE 'support_ticket'");
  console.log('table', r.length ? 'ok' : 'MISSING');
  const [n] = await c.query('SELECT COUNT(*) AS n FROM support_ticket');
  console.log('rows', n[0].n);
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
JS
pm2 list | head -20
curl -s http://127.0.0.1:3000/api/me/tickets | head -c 120; echo
curl -s http://127.0.0.1:3011/admin/api/tickets | head -c 120; echo
rm -f scripts/_verify_ticket.js scripts/_verify_ticket.sh
