'use strict';
/* ---------------------------------------------------------------------------
 * API Key 静态加密（跨平台）
 *
 * - Windows：DPAPI（CurrentUser 范围，Bottom line 是 CryptProtectData）。
 *   密文只能被同一个 Windows 账户解开，拷到别的机器/别的账户、误传进备份或
 *   压缩包时泄漏的只是密文。前缀 dpapi:（与历史版本一致，旧密文照旧能读）。
 * - 其它平台（Linux / macOS / 容器）：AES-256-GCM，密钥由 data/.key 派生。
 *   密钥文件首次启动随机生成，权限 0600。前缀 aes:。
 *
 * 两种密文按前缀路由，互不干扰：把 Windows 的 data/ 搬到 Linux 时，dpapi:
 * 密文解不开（会明确报「请在设置里重新填写」），新写入的走 aes:。
 * 没有可用加密手段时抛错，由调用方回退明文并告警。
 * ------------------------------------------------------------------------- */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DPAPI_PREFIX = 'dpapi:';
const AES_PREFIX = 'aes:';
const KEY_FILE = '.key';
const AAD = Buffer.from('deepseek-chatbox/api-key/v1', 'utf8');

let _dpapiOk = null;

/* 强制指定加密方式，排查问题用：CHATBOX_SECRET=dpapi|aes */
const FORCED = String(process.env.CHATBOX_SECRET || '').toLowerCase();

function dpapiSupported() {
  if (FORCED === 'aes') return false;
  if (process.platform !== 'win32') return false;
  if (_dpapiOk !== null) return _dpapiOk;
  try {
    const r = spawnSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '$PSVersionTable.PSVersion.Major'],
      { encoding: 'utf8', timeout: 10000, windowsHide: true });
    _dpapiOk = r.status === 0 && /^\d+/.test(String(r.stdout || '').trim());
  } catch { _dpapiOk = false; }
  return _dpapiOk;
}

function dpapiTransform(mode, b64) {
  const body = mode === 'protect'
    ? "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());$e=[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser');[Console]::Out.Write([Convert]::ToBase64String($e))"
    : "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());$d=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');[Console]::Out.Write([Convert]::ToBase64String($d))";
  const script = "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" + body;
  const r = spawnSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { input: b64, encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.status !== 0 || !String(r.stdout || '').trim()) {
    const err = String(r.stderr || 'powershell 返回空').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
    throw new Error(err.slice(0, 300));
  }
  return String(r.stdout).trim();
}

/**
 * @param {{dataDir: string, log?: (s: string) => void}} opt
 */
function createSecretBox({ dataDir, log = () => {} }) {
  const keyFile = path.join(dataDir, KEY_FILE);
  let cachedKey = null;

  function loadKey() {
    if (cachedKey) return cachedKey;
    try {
      const raw = fs.readFileSync(keyFile);
      if (raw.length === 32) { cachedKey = raw; return cachedKey; }
      log('[secret] ' + KEY_FILE + ' 长度异常，重新生成');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const k = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, k, { mode: 0o600 });
    try { fs.chmodSync(keyFile, 0o600); } catch { /* Windows 上 chmod 基本无效，无妨 */ }
    cachedKey = k;
    log('[secret] 已生成密钥文件 ' + keyFile + '（权限 600，别外传；丢了要重填 API Key）');
    return cachedKey;
  }

  function aesEncrypt(text) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
    c.setAAD(AAD);
    const body = Buffer.concat([c.update(Buffer.from(text, 'utf8')), c.final()]);
    return AES_PREFIX + [iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join('.');
  }

  function aesDecrypt(stored) {
    const parts = String(stored).slice(AES_PREFIX.length).split('.');
    if (parts.length !== 3) throw new Error('aes 密文格式不对');
    const [iv, tag, body] = parts.map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', loadKey(), iv);
    d.setAAD(AAD);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString('utf8');
  }

  return {
    /* 当前机器的加密方式，仅用于日志与界面提示 */
    kind() { return dpapiSupported() ? 'dpapi' : 'aes'; },
    /* 强制模式的说明文本，写进日志方便排查 */
    forced() { return FORCED === 'aes' || FORCED === 'dpapi' ? FORCED : ''; },

    /** 是否还能解开某段已存密文（跨平台搬移时用来决定要不要让用户重填） */
    canDecrypt(stored) {
      const s = String(stored || '');
      if (s.startsWith(DPAPI_PREFIX)) return dpapiSupported();
      if (s.startsWith(AES_PREFIX)) return true;
      return false;
    },

    encrypt(text) {
      if (dpapiSupported()) {
        return DPAPI_PREFIX + dpapiTransform('protect', Buffer.from(text, 'utf8').toString('base64'));
      }
      return aesEncrypt(text);
    },

    decrypt(stored) {
      const s = String(stored || '');
      if (s.startsWith(DPAPI_PREFIX)) {
        if (!dpapiSupported()) throw new Error('这是 Windows DPAPI 密文，本机解不开（换机器/换账户了），请重新填写 API Key');
        return Buffer.from(dpapiTransform('unprotect', s.slice(DPAPI_PREFIX.length)), 'base64').toString('utf8');
      }
      if (s.startsWith(AES_PREFIX)) return aesDecrypt(s);
      throw new Error('未知的密文前缀');
    },
  };
}

module.exports = { createSecretBox, DPAPI_PREFIX, AES_PREFIX };
