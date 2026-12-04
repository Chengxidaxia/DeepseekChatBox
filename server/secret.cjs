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

let _dpapiOk = null;        // true = 确认可用（此后直接复用）；false/null = 未确认，过一会儿可重试
let _lastProbeAt = 0;       // 上次探测时间：只用来避免频繁起外部进程，不用来否决解密
const PROBE_RETRY_MS = 60 * 1000;

/* 强制指定加密方式，排查问题用：CHATBOX_SECRET=dpapi|aes */
const FORCED = String(process.env.CHATBOX_SECRET || '').toLowerCase();

/**
 * 探测本机能不能用 DPAPI（要靠外部 PS 进程起 .NET 的 ProtectedData）。
 *
 * 注意：**探测失败不等于解不开**。这台机器冷启动一次要 2~3 秒，机器一忙就可能撞超时；
 * 早先版本把这次失败缓存成 false 并沿用到进程结束，结果整个会话都认为「DPAPI 不可用」，
 * 把好好的密文当成解不开 —— 2026-12-04 那次 API Key 失效就是这么来的。
 * 现在：只缓存成功；失败记个时间戳，一分钟后再试；解密路径根本不等这个探测。
 */
function dpapiSupported({ force = false } = {}) {
  if (FORCED === 'aes') return false;
  if (process.platform !== 'win32') return false;
  if (_dpapiOk === true) return true;
  const now = Date.now();
  if (!force && _lastProbeAt && now - _lastProbeAt < PROBE_RETRY_MS) return false;
  _lastProbeAt = now;
  try {
    const r = spawnSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '$PSVersionTable.PSVersion.Major'],
      { encoding: 'utf8', timeout: 20000, windowsHide: true });
    _dpapiOk = r.status === 0 && /^\d+/.test(String(r.stdout || '').trim());
  } catch { _dpapiOk = false; }
  return _dpapiOk === true;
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
      // 「能不能尝试解」而不是「探测结论」：探测会误判，真正的判据是解一次
      if (s.startsWith(DPAPI_PREFIX)) return FORCED !== 'aes' && process.platform === 'win32';
      if (s.startsWith(AES_PREFIX)) return true;
      return false;
    },

    encrypt(text) {
      if (dpapiSupported({ force: true })) {
        return DPAPI_PREFIX + dpapiTransform('protect', Buffer.from(text, 'utf8').toString('base64'));
      }
      return aesEncrypt(text);
    },

    decrypt(stored) {
      const s = String(stored || '');
      if (s.startsWith(DPAPI_PREFIX)) {
        if (FORCED === 'aes') throw new Error('当前强制 AES 模式（CHATBOX_SECRET=aes），解不开 Windows DPAPI 密文');
        if (process.platform !== 'win32') throw new Error('这是 Windows DPAPI 密文，当前不是 Windows（换机器了），请重新填写 API Key');
        // 不先问探测结果：直接解，解开就说明本机可用（顺带把探测标记置为可用）
        try {
          const out = Buffer.from(dpapiTransform('unprotect', s.slice(DPAPI_PREFIX.length)), 'base64').toString('utf8');
          _dpapiOk = true;
          return out;
        } catch (e) {
          const why = dpapiSupported({ force: true })
            ? '本机 DPAPI 拒绝解这段密文（多半换了 Windows 账户 / 机器）'
            : '本机调不到 DPAPI（powershell 不可用或超时）';
          throw new Error(why + '，请重新填写 API Key（' + String(e.message || e).slice(0, 120) + '）');
        }
      }
      if (s.startsWith(AES_PREFIX)) return aesDecrypt(s);
      throw new Error('未知的密文前缀');
    },
  };
}

module.exports = { createSecretBox, DPAPI_PREFIX, AES_PREFIX };
