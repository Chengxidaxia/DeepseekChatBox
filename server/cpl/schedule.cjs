'use strict';
/**
 * 插件定时任务。
 *
 * 只允许「延时调用本插件自己的 API」：`schedule.after({ms, name, args})` 到点执行
 * `api.<name>(args)`。不允许跨插件 —— 否则一个插件能借定时器去调别人的能力。
 *
 * 任务落盘到 <dataDir>/cpl/schedule.json，重启后续跑：
 *   - 还没到点的，按原 fireAt 重建 timer
 *   - 已过点但在 1 小时内的，立即执行一次
 *   - 超过 1 小时的，丢弃并记一条日志（避免开机瞬间一次性补跑一堆）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_LATE_MS = 60 * 60 * 1000;
const MAX_JOBS = 200;

function createScheduler({ dataDir, log = console.log, invoke }) {
  const file = path.join(dataDir, 'cpl', 'schedule.json');
  const jobs = new Map();   // jobId -> { jobId, ns, name, args, fireAt, timer }
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    let raw = [];
    try {
      if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, 'utf8')) || [];
    } catch (e) {
      log('[schedule] 读取失败，忽略：' + e.message);
      raw = [];
    }
    if (!Array.isArray(raw)) return;
    const now = Date.now();
    let dropped = 0;
    for (const j of raw) {
      if (!j || !j.jobId || !j.ns || !j.name) continue;
      const remain = Number(j.fireAt || 0) - now;
      if (remain > 0) arm(j);
      else if (-remain <= MAX_LATE_MS) arm({ ...j, fireAt: now + 50 });
      else dropped++;
    }
    if (dropped) log(`[schedule] 有 ${dropped} 个任务错过太久，已丢弃`);
    if (dropped) save();
  }

  function save() {
    const list = [...jobs.values()].map((j) => ({ jobId: j.jobId, ns: j.ns, name: j.name, args: j.args, fireAt: j.fireAt }));
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(list, null, 1), 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) {
      log('[schedule] 写入失败：' + e.message);
    }
  }

  function arm(j) {
    const delay = Math.max(0, Number(j.fireAt) - Date.now());
    const timer = setTimeout(() => fire(j.jobId), Math.min(delay, 2147483647));
    if (typeof timer.unref === 'function') timer.unref();
    jobs.set(j.jobId, { ...j, timer });
  }

  async function fire(jobId) {
    const j = jobs.get(jobId);
    if (!j) return;
    jobs.delete(jobId);
    save();
    try {
      await invoke(j.ns, j.name, j.args || {});
      log(`[schedule] ${j.ns} → ${j.name} 执行完成`);
    } catch (e) {
      log(`[schedule] ${j.ns} → ${j.name} 执行失败：${e.message}`);
    }
  }

  function after(ns, { ms, name, args } = {}) {
    load();
    const delay = Number(ms);
    if (!Number.isFinite(delay) || delay < 0) throw new Error('ms 需要非负数字（毫秒）');
    if (!name || typeof name !== 'string') throw new Error('name 必填：要调用的本插件 API 名');
    if (jobs.size >= MAX_JOBS) throw new Error(`定时任务已达上限 ${MAX_JOBS} 个`);
    const jobId = 'sch_' + crypto.randomBytes(5).toString('hex');
    const job = { jobId, ns, name: String(name), args: args || {}, fireAt: Date.now() + delay };
    arm(job);
    save();
    return { jobId, fireAt: job.fireAt };
  }

  function list(ns = null) {
    load();
    const now = Date.now();
    return [...jobs.values()]
      .filter((j) => !ns || j.ns === ns)
      .sort((a, b) => a.fireAt - b.fireAt)
      .map((j) => ({ jobId: j.jobId, ns: j.ns, name: j.name, fireAt: j.fireAt, remainMs: Math.max(0, j.fireAt - now) }));
  }

  function cancel(ns, jobId) {
    load();
    const j = jobs.get(String(jobId));
    if (!j || (ns && j.ns !== ns)) return { ok: false };
    clearTimeout(j.timer);
    jobs.delete(j.jobId);
    save();
    return { ok: true };
  }

  function clearNs(ns) {
    load();
    let n = 0;
    for (const [id, j] of jobs) {
      if (j.ns !== ns) continue;
      clearTimeout(j.timer);
      jobs.delete(id);
      n++;
    }
    if (n) save();
    return n;
  }

  function shutdown() {
    for (const j of jobs.values()) clearTimeout(j.timer);
    jobs.clear();
  }

  return { after, list, cancel, clearNs, shutdown, load, _jobs: jobs };
}

module.exports = { createScheduler, MAX_JOBS };
