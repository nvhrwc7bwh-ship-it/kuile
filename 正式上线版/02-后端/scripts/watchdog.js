#!/usr/bin/env node
/**
 * 亏了 · 本地环境看门狗
 * ---------------------------------------------------------------------------
 * 【为什么需要它】
 *   现在的「开机自启」靠两个计划任务跑两个 .bat：
 *     · 亏了 - 隧道      → 1-开隧道.bat
 *     · 亏了 - 本地后端  → 2-开后端.bat
 *
 *   但 .bat 跑的是【命令行窗口】，一旦那个窗口被关掉（或者注销、或者
 *   计划任务被系统判为异常终止），服务就跟着没了 ——
 *   小程序立刻就报「ERR_CONNECTION_REFUSED 127.0.0.1:3000」。
 *
 *   2026-12-07 实测：两个计划任务的上次运行结果是 3221225786
 *   （0xC000013A = STATUS_CONTROL_C_EXIT，被外部终止），
 *   而 3000 / 13306 两个端口当时都是空的 —— 服务早就没了，
 *   小程序一打开就连不上。
 *
 * 【看门狗做什么】
 *   每 5 分钟跑一次，检查两个关键端口：
 *     · 13306  隧道（连线上 MySQL）
 *     · 3000   本地后端（小程序接口）
 *   缺哪个就悄悄把哪个拉起来（隐藏窗口），全程无感。
 *
 *   —— 跟 0-一键启动.bat 的区别：
 *      那个是【手动】点一下；这个是【自己盯着】，掉了就补。
 *
 * 【怎么用】
 *   手动跑一次看看：  node scripts/watchdog.js
 *   注册成计划任务：  powershell -File scripts/register-watchdog.ps1
 *   撤销：            powershell -File scripts/unregister-watchdog.ps1
 *
 * 【安全】
 *   只看端口、只补自己那两个服务，不碰别的进程。
 *   不会重复拉起 —— 端口在监听就什么都不做。
 * ========================================================================== */

'use strict';

const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');

/* ---------------------------------------------------------------------------
 * 一、配置
 * ------------------------------------------------------------------------- */

/** SSH 客户端（Git 自带的那个，带 -N 参数支持纯隧道） */
const GIT_SSH = 'D:\\1、Software\\Git\\usr\\bin\\ssh.exe';
const SSH_KEY = path.join(process.env.USERPROFILE || '', '.ssh', 'id_ed25519');

/** 隧道参数（跟 1-开隧道.bat 一致） */
const TUNNEL_ARGS = [
  '-i', SSH_KEY,
  '-o', 'IdentitiesOnly=yes',
  '-o', 'ServerAliveInterval=30',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'StrictHostKeyChecking=accept-new',
  '-N',
  '-L', '13306:127.0.0.1:3306',
  'ubuntu@203.195.180.12',
];

/** 后端工作目录 */
const BACKEND_DIR = path.resolve(__dirname, '..');

/* ---------------------------------------------------------------------------
 * 二、端口探测
 * ------------------------------------------------------------------------- */

/**
 * 某个端口本机有没有在监听
 *
 * @param {number} port
 * @param {number} timeoutMs 超时（连不上就算没监听）
 * @returns {Promise<boolean>}
 */
function isPortAlive(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;

    const done = (alive) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (e) { /* ignore */ }
      resolve(alive);
    };

    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, '127.0.0.1');
  });
}

/* ---------------------------------------------------------------------------
 * 三、拉起服务
 * ------------------------------------------------------------------------- */

/**
 * 杀掉占着 3000 端口的【孤儿进程】
 *
 * ⚠️【为什么需要】
 *   后端被强杀（Ctrl+C / 任务管理器结束进程）时，
 *   node 有时会留下一个还占着 3000 的孤儿。
 *   这时候再拉起新进程会报 EADDRINUSE，
 *   看门狗就会陷入「一直拉、一直失败」的死循环。
 *
 *   所以拉起之前先清一遍：谁占着 3000 就先请谁走。
 *
 * ⚠️【为什么不用 cmd 的 for /f】
 *   批处理里的 %%p 在不同代码页下会乱码报错，
 *   而 netstat 的输出还得按行解析 —— 纯 Node 更稳。
 *
 * @returns {number} 清掉的进程数
 */
function killPortHolder(port) {
  try {
    const { execSync } = require('child_process');
    const out = execSync('netstat -ano -p tcp', {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    /* 只认「本机 LISTENING 且端口号完全匹配」的行 */
    const re = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`, 'gmi');
    const pids = [...new Set(
      [...out.matchAll(re)].map((m) => Number(m[1])).filter((n) => n > 0),
    )];
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (e) { /* 已经没了就算了 */ }
    }
    return pids.length;
  } catch (e) {
    return 0;
  }
}

/**
 * 拉起 SSH 隧道（隐藏窗口）
 *
 * ⚠️ 用 detached + unref，让它脱离本进程独立活着 ——
 *    看门狗自己退出后，隧道不能跟着死。
 */
function startTunnel() {
  if (!fs.existsSync(GIT_SSH)) {
    console.error(`  [跳过] 找不到 SSH 客户端：${GIT_SSH}`);
    return false;
  }
  if (!fs.existsSync(SSH_KEY)) {
    console.error(`  [跳过] 找不到私钥：${SSH_KEY}`);
    return false;
  }
  const child = spawn(GIT_SSH, TUNNEL_ARGS, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return true;
}

/**
 * 拉起本地后端（隐藏窗口）
 *
 * ⚠️【为什么不用 node --watch】
 *   2026-12-07 实测踩到的坑：
 *   --watch 模式下，父进程（watcher）和子进程（真正跑 server 的）
 *   分开，watcher 退出时子进程会【变成孤儿继续占着 3000 端口】。
 *   于是看门狗看到「3000 没在监听」→ 拉起新的 → 新的报 EADDRINUSE
 *   → 端口其实被旧的孤儿占着 → 看门狗永远觉得不通。
 *
 *   所以这里【不用 --watch】，直接跑 src/server.js：
 *     · 只有一个进程，父子关系干净
 *     · 退出时端口一定释放
 *   —— 代码改完手动重启一下就行（或者用 npm run dev）。
 */
function startBackend() {
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: BACKEND_DIR,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, TZ: 'UTC' },
  });
  child.unref();
  return true;
}

/* ---------------------------------------------------------------------------
 * 四、主流程
 * ------------------------------------------------------------------------- */

async function main() {
  const tunnelOk = await isPortAlive(13306);
  const backendOk = await isPortAlive(3000);

  const actions = [];

  if (!tunnelOk) {
    console.log('[隧道] 13306 没在监听 → 拉起隧道');
    if (startTunnel()) actions.push('隧道');
  } else {
    console.log('[隧道] 13306 正常');
  }

  /* 后端必须等隧道 —— 隧道没通的话后端起来也会立刻退出，
     报 ECONNREFUSED 127.0.0.1:13306。 */
  if (!backendOk) {
    if (!tunnelOk) {
      console.log('[后端] 3000 没在监听 → 先等隧道就绪（3 秒）');
      await new Promise((r) => setTimeout(r, 3000));
    }
    /* 先清掉占着 3000 的孤儿，再拉起 —— 避免 EADDRINUSE 死循环 */
    const killed = killPortHolder(3000);
    if (killed) {
      console.log(`[后端] 清掉 ${killed} 个占着 3000 的孤儿进程`);
      await new Promise((r) => setTimeout(r, 1500));
    }
    console.log('[后端] 3000 没在监听 → 拉起后端');
    if (startBackend()) actions.push('后端');
  } else {
    console.log('[后端] 3000 正常');
  }

  if (actions.length) {
    console.log(`[看门狗] 已拉起：${actions.join('、')}`);
    console.log('[看门狗] 等 6 秒后复查 ...');
    await new Promise((r) => setTimeout(r, 6000));
    const t2 = await isPortAlive(13306);
    const b2 = await isPortAlive(3000);
    console.log(`[看门狗] 复查结果：13306=${t2 ? '通' : '不通'} 3000=${b2 ? '通' : '不通'}`);
    if (!t2 || !b2) {
      console.error('[看门狗] ⚠️ 还有端口不通，看后台端日志：logs/_local.err.log');
      process.exitCode = 1;
    }
  } else {
    console.log('[看门狗] 本地环境一切正常，不用管');
  }
}

main().catch((e) => {
  console.error('[看门狗] 出错了：', e && e.message ? e.message : e);
  process.exitCode = 1;
});
