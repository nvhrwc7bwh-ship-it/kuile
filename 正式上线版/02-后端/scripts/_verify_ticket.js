require('dotenv').config();
const mysql = require('mysql2/promise');
(async () => {
  require('../src/services/supportTicket');
  console.log('mod_ok');
  const c = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  const [r] = await c.query("SHOW TABLES LIKE 'support_ticket'");
  console.log('table', r.length ? 'ok' : 'MISSING');
  const [n] = await c.query('SELECT COUNT(*) AS n FROM support_ticket');
  console.log('rows', n[0].n);
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
