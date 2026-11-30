/* 内置工具库：命令执行（cmd 用，受设置开关与超时约束） */
'use strict';

const { spawn } = require('node:child_process');

function decodeCmdOutput(buf) {
  if (!buf.length) return '';
  let utf8 = '', gbk = '';
  try { utf8 = new TextDecoder('utf-8').decode(buf); } catch {}
  try { gbk = new TextDecoder('gbk').decode(buf); } catch {}
  const bad = (s) => (s.match(/\uFFFD/g) || []).length;
  return bad(utf8) > bad(gbk) ? gbk : utf8;
}

/* Windows 走 cmd.exe；其它平台固定 sh -c（Docker 镜像里同样只有 sh） */
const IS_WIN = process.platform === 'win32';

/** 本机命令执行：直接 spawn shell，不走沙箱；有超时与输出上限，防止卡死/撑爆。 */
function runCommand({ command, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const shellExe = IS_WIN ? 'cmd.exe' : 'sh';
    const shellArgs = IS_WIN ? ['/d', '/s', '/c', command] : ['-c', command];
    let child;
    try {
      child = spawn(shellExe, shellArgs, {
        cwd: cwd || process.cwd(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, text: `启动 ${shellExe} 失败：` + e.message });
      return;
    }
    const MAX = 60000; // 字节上限，解码后约 2 万字符
    const outChunks = [], errChunks = [];
    let outBytes = 0, errBytes = 0, truncated = false;
    const eat = (chunk, which) => {
      const bucket = which === 'out' ? outChunks : errChunks;
      const used = which === 'out' ? outBytes : errBytes;
      if (used + chunk.length > MAX) {
        bucket.push(chunk.subarray(0, Math.max(0, MAX - used)));
        if (which === 'out') outBytes = MAX; else errBytes = MAX;
        truncated = true;
      } else {
        bucket.push(chunk);
        if (which === 'out') outBytes += chunk.length; else errBytes += chunk.length;
      }
    };
    child.stdout.on('data', (b) => eat(b, 'out'));
    child.stderr.on('data', (b) => eat(b, 'err'));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, timeoutMs);
    const done = (code, signal) => {
      clearTimeout(timer);
      const out = decodeCmdOutput(Buffer.concat(outChunks));
      const err = decodeCmdOutput(Buffer.concat(errChunks));
      const head = `退出码：${code === null ? '—' : code}${signal ? '（信号 ' + signal + '）' : ''}${timedOut ? ' · 已超时终止' : ''}${truncated ? ' · 输出已截断' : ''}`;
      const body = [
        out ? '--- stdout ---\n' + out.trimEnd() : '',
        err ? '--- stderr ---\n' + err.trimEnd() : '',
      ].filter(Boolean).join('\n\n');
      resolve({
        ok: !timedOut && code === 0,
        text: head + (body ? '\n\n' + body : '\n\n（无输出）'),
        data: { code, signal, timedOut, truncated, stdout: out, stderr: err },
      });
    };
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, text: '命令执行出错：' + e.message }); });
    child.on('close', done);
  });
}

module.exports = { decodeCmdOutput, runCommand };
