#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Mindwave ChatBox 一键发版

流程：升版本号 → 重建便携 exe → 打两个 zip → 打 Linux 绿色版 tar.gz → 建镜像 tar.gz
      → 提交 & 打 tag → 推送 → 建 GitHub Release（资产名统一 名称-系统-架构-版.后缀）

用法：
    python release.py 1.12.5                    # 网页版：v1.12.5（不带构建号）
    python release.py 1.12.5 --test             # 测试版：标题注明「（测试构建）」
    python release.py 1.12.5 --title "..." --notes .build/notes-x.md
    python release.py 1.12.5 --no-build         # 复用已构建的 exe，只重打 zip
    python release.py 1.12.5 --yes              # 跳过确认

版本号规则：网页版（含 WorkBuddy 专版）只用 vMAJOR.MINOR.PATCH，**不带构建号**。
带 `.buildN` 的是 iOS 原生仓库（deepseek-chatbox-cpp）的口径，见其 docs/版本号与构建计数.md。
根目录 build-count.json 是历史留档，网页版发版不再读写它。
不传 --notes 时，自动用「上个 tag..HEAD」的提交信息生成发布说明。
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
GREEN = os.path.join(ROOT, '.build', 'green', 'MindwaveChatBox')
PORTABLE_EXE = os.path.join(ROOT, 'portable', 'dist', 'MindwaveChatBox.exe')
PORTABLE_MANUAL = os.path.join(ROOT, 'portable', 'dist', '使用说明.txt')
GREEN_MANUAL = os.path.join(GREEN, '使用说明.txt')

# ---------------------------------------------------------------------------
# 产物命名：名称-系统-架构-版.后缀
# 「版」是版别（portable / green / docker），**不是版本号**；版本号只出现在
# tag、Release 标题和程序内部。三格全用 ASCII —— 中文名会被 gh CLI 在 Windows
# 上吞掉（变成 MindwaveChatBox-Windows-x64-.zip，两个包还会互相覆盖）。
# ---------------------------------------------------------------------------
NAME = 'MindwaveChatBox'


def asset(system: str, arch: str, edition: str, ext: str) -> str:
    return os.path.join(ROOT, f'{NAME}-{system}-{arch}-{edition}{ext}')


ZIP_PORTABLE = asset('Windows', 'x64', 'portable', '.zip')
ZIP_GREEN = asset('Windows', 'x64', 'green', '.zip')
# 架构目前只出 x64；加别的架构是明确指令才做
TAR_GREEN = {'x64': asset('Linux', 'x64', 'green', '.tar.gz')}
TAR_DOCKER = {'x64': asset('Linux', 'x64', 'docker', '.tar.gz')}

OK = '  ✓'
WARN = '  !'


def sh(cmd: list[str], check=True, quiet=True) -> subprocess.CompletedProcess:
    r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True,
                       encoding='utf-8', errors='replace')
    if check and r.returncode != 0:
        print(f'\n✗ 命令失败：{" ".join(cmd)}')
        print((r.stdout or '')[-3000:])
        print((r.stderr or '')[-3000:])
        sys.exit(1)
    if not quiet:
        print((r.stdout or '').strip())
    return r


def read(p: str) -> str:
    with open(p, encoding='utf-8') as f:
        return f.read()


def write(p: str, s: str) -> None:
    with open(p, 'w', encoding='utf-8', newline='') as f:
        f.write(s)


def node_bin() -> str:
    return shutil.which('node') or 'node'


# --------------------------------------------------------------------------- #
# 1. 版本号
# --------------------------------------------------------------------------- #
VER_CORE = r'\d+\.\d+\.\d+'
BUILD_COUNT_FILE = os.path.join(ROOT, 'build-count.json')  # 历史留档，网页版不再读写


def read_build_count() -> int:
    """读取累计构建次数（含测试构建）。文件不存在时回退到已有 tag 数。"""
    if os.path.exists(BUILD_COUNT_FILE):
        try:
            with open(BUILD_COUNT_FILE, encoding='utf-8') as f:
                data = json.load(f)
            n = int(data.get('build', data.get('count', 0)))
            if n > 0:
                return n
        except (ValueError, TypeError, OSError, json.JSONDecodeError):
            pass
    # 兜底：兼容早期没有计数器的版本，按已有 tag 数估算
    tags = sh(['git', 'tag', '-l'], check=False).stdout.splitlines()
    return max(1, len([t for t in tags if t.strip()]))


def write_build_count(n: int) -> None:
    with open(BUILD_COUNT_FILE, 'w', encoding='utf-8', newline='') as f:
        json.dump({
            'build': n,
            'meaning': '自初版以来的累计构建次数（含正式版与测试构建）',
            'updatedAt': time.strftime('%Y-%m-%d %H:%M:%S %z'),
        }, f, ensure_ascii=False, indent=2)
        f.write('\n')
    print(OK, f'构建计数器 → {n}')


def resolve_version(raw: str) -> str:
    """网页版版本号只有 x.y.z，不带构建号（构建号是 iOS 仓库的口径）。"""
    v = raw.lstrip('v')
    if not re.fullmatch(VER_CORE, v):
        print('✗ 网页版版本号格式应为 x.y.z（不带构建号；.buildN 是 iOS 仓库的事）')
        sys.exit(1)
    return v


def bump(ver: str) -> None:
    print('1. 版本号')
    pkg = os.path.join(ROOT, 'package.json')
    s = read(pkg)
    n = re.sub(r'"version":\s*"[^"]*"', f'"version": "{ver}"', s, count=1)
    if n != s:
        write(pkg, n)
        print(OK, 'package.json')

    # 唯一版本号（uniqueVersion）随 version 重新生成：定宽拼接 MAJOR 1 位 + MINOR 3 位 + PATCH 2 位，
    # 1.16.6 → 101606（主版本不补零）。插件依赖里写 cdcp@>=101606:current_time 这种条件时靠它比较，
    # 忘了改会让新版本「版本条件不满足」。
    gen_uv = os.path.join(ROOT, 'scripts', 'gen-unique-version.mjs')
    if os.path.exists(gen_uv):
        r = sh([node_bin(), 'scripts/gen-unique-version.mjs'])
        for l in (r.stdout or '').splitlines():
            if 'uniqueVersion' in l:
                print(OK, l.strip())
    else:
        print(WARN, 'scripts/gen-unique-version.mjs 不存在，跳过 uniqueVersion 生成')

    # 接口文档（docs/*.md）里的版本号、接口数量都是从源码派生的，升完版本必须重生成，
    # 否则发出去的文档会停在上一版。
    gen_docs = os.path.join(ROOT, 'scripts', 'gen-docs.mjs')
    if os.path.exists(gen_docs):
        r = sh([node_bin(), 'scripts/gen-docs.mjs'], check=False)
        if r.returncode == 0:
            print(OK, 'docs/ 已按新版本重生成')
        else:
            print(WARN, 'docs 生成失败，稍后手动跑 node scripts/gen-docs.mjs')

    # 前端 public/js/version.js 不再硬编码版本号：版本真源只在后端
    # （package.json + 便携版 sea-main.cjs），前端运行时经 /api/version 读取。

    sea = os.path.join(ROOT, 'portable', 'sea-main.cjs')
    if os.path.exists(sea):
        s = read(sea)
        n = re.sub(r"const VERSION = '[^']*';", f"const VERSION = '{ver}';", s, count=1)
        if n != s:
            write(sea, n)
            print(OK, 'portable/sea-main.cjs')

    if os.path.exists(PORTABLE_MANUAL):
        s = read(PORTABLE_MANUAL)
        n = re.sub(r'版本 \d+\.\d+\.\d+(?:\.build\d+)?', f'版本 {ver}', s)
        if n != s:
            write(PORTABLE_MANUAL, n)
            print(OK, '便携版使用说明')

    if os.path.exists(GREEN_MANUAL):
        with open(GREEN_MANUAL, encoding='utf-8-sig') as f:
            s = f.read()
        # 标题「绿色版 vX」+ 正文「本包是 vX 的源码快照」两处都要改，
        # 以前只改标题，导致正文长期残留旧版本号（v1.11.0）
        n = re.sub(r'(绿色版 v)\d+\.\d+\.\d+(?:\.build\d+)?', rf'\g<1>{ver}', s, count=1)
        n = re.sub(r'(本包是 v)\d+\.\d+\.\d+(?:\.build\d+)?( 的源码快照)', rf'\g<1>{ver}\g<2>', n, count=1)
        if n != s:
            with open(GREEN_MANUAL, 'w', encoding='utf-8-sig', newline='') as f:
                f.write(n)
            print(OK, '绿色版使用说明')
    else:
        print(WARN, '绿色版使用说明不存在，稍后会用便携版说明代替')


# --------------------------------------------------------------------------- #
# 2. 构建 exe + 打 zip
# --------------------------------------------------------------------------- #
def build_exe() -> None:
    print('2. 重建便携版 exe（约 40 秒）')
    t = time.time()
    r = sh([node_bin(), 'portable/build.mjs'])
    tail = [l for l in (r.stdout or '').splitlines() if l.startswith(('assets:', 'DONE', 'size:'))]
    for l in tail:
        print(OK, l)
    print(f'{OK} 耗时 {time.time() - t:.0f}s')
    if not os.path.exists(PORTABLE_EXE):
        print('✗ 没找到 exe：', PORTABLE_EXE)
        sys.exit(1)


def sync_green() -> None:
    print('3. 同步绿色版目录 + 打两个 zip')
    if not os.path.isdir(GREEN):
        print('✗ 绿色版目录不存在：', GREEN)
        sys.exit(1)
    for name in ('public', 'server'):
        dst = os.path.join(GREEN, name)
        src = os.path.join(ROOT, name)
        # 不先 rmtree：批量删除会被沙箱安全策略拦下，直接覆盖复制即可
        shutil.copytree(src, dst, dirs_exist_ok=True)
    for f in ('server.mjs', 'package.json', '启动.bat', 'README.md'):
        src = os.path.join(ROOT, f)
        if os.path.exists(src):
            shutil.copy2(src, os.path.join(GREEN, f))
    if not os.path.exists(GREEN_MANUAL) and os.path.exists(PORTABLE_MANUAL):
        shutil.copy2(PORTABLE_MANUAL, GREEN_MANUAL)
        print(WARN, '绿色版说明取自便携版（内容会提到 exe，注意）')

    with zipfile.ZipFile(ZIP_PORTABLE, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.write(PORTABLE_EXE, 'MindwaveChatBox.exe')
        if os.path.exists(PORTABLE_MANUAL):
            zf.write(PORTABLE_MANUAL, '使用说明.txt')

    order = ['node.exe', 'package.json', 'server.mjs', '使用说明.txt', '启动.bat', 'README.md']
    files = [f for f in order if os.path.exists(os.path.join(GREEN, f))]
    for dirpath, dirnames, filenames in os.walk(GREEN):
        dirnames.sort()
        filenames.sort()
        for n in filenames:
            rel = os.path.relpath(os.path.join(dirpath, n), GREEN).replace(os.sep, '/')
            if rel not in files:
                files.append(rel)
    with zipfile.ZipFile(ZIP_GREEN, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for rel in files:
            zf.write(os.path.join(GREEN, rel), 'MindwaveChatBox/' + rel)

    for z, n in ((ZIP_PORTABLE, len(zipfile.ZipFile(ZIP_PORTABLE).namelist())),
                 (ZIP_GREEN, len(zipfile.ZipFile(ZIP_GREEN).namelist()))):
        print(OK, f'{os.path.basename(z)}  {n} 条目  {os.path.getsize(z) / 1048576:.1f} MB')


# --------------------------------------------------------------------------- #
# 4. Linux 绿色版（自带 node 运行时，解压即用）
# --------------------------------------------------------------------------- #
NODE_LINUX_VER = '22.14.0'
NODE_CACHE = os.path.join(ROOT, '.build', 'node-cache')
LINUX_STAGE = os.path.join(ROOT, '.build', 'linux')
LINUX_TAR_MTIME = 1735689600  # 2025-01-01，固定时间戳让产物可复现

LINUX_MANUAL = """Mindwave ChatBox Linux 绿色版
==================================================

【怎么用】
1. 解压：tar -xzf {tar}
2. 进目录：cd {dir}
3. 启动：./启动.sh            （包里带了 node，不用另装）
4. 浏览器会自己打开；没打开就手动访问 http://127.0.0.1:17321/
5. 点左下角「设置」填 API Key（sk- 开头），关闭设置即可对话
   只想看看界面：地址后面加 ?demo=1

【手机用（同一个 WiFi）】
启动后终端会打印一行 Phone: http://192.168.x.x:17321/?k=xxxx，手机浏览器打开，
第一次输一次口令（就是 ?k= 后面那串）。数据和 Key 都留在电脑上。

【常用参数】
  ./启动.sh --local-only        只监听 127.0.0.1，手机连不上
  ./启动.sh --port 8080         换端口
  ./启动.sh --https             自签证书开 HTTPS（需要 openssl 命令）
  ./启动.sh --data-dir /srv/data  数据放别处
  ./启动.sh --config ./my.json  用指定配置文件

【后台常驻】
  nohup ./启动.sh >/tmp/chatbox.log 2>&1 &
  或参考包里的 deploy/deepseek-chatbox.service（systemd，改路径后启用）

【数据与安全】
- 对话、设置、附件都在 data/ 里，备份它就行；删掉等于清空。
- API Key 用 AES-256-GCM 加密保存，密钥是 data/.key（权限 600）。
  别把 .key 一起传出去；丢了只需在设置里重填 Key。
- 默认监听 0.0.0.0 并带一次性口令；纯本机用请加 --local-only。
- config.json 能改端口 / 数据目录 / 日志级别 / 功能开关与上限，命令行参数优先级更高。

【卸载】
删掉整个目录即可，不留系统痕迹。
"""

def http_get(url: str, dest: str) -> None:
    """下载；dest 已存在时按 Range 续传（断过的半截文件能接着用）。"""
    have = os.path.getsize(dest) if os.path.exists(dest) else 0
    headers = {'User-Agent': 'chatbox-release/1.0'}
    if have:
        headers['Range'] = f'bytes={have}-'
        print(' ', f'续传：已有 {have / 1048576:.1f} MB')
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=120) as r:
        code = getattr(r, 'status', 200)
        mode = 'ab' if (have and code == 206) else 'wb'
        with open(dest, mode) as f:
            shutil.copyfileobj(r, f)


def node_runtime(arch: str) -> str:
    """取 node 官方 linux 运行时（带缓存 + sha256 校验），返回解压目录。"""
    name = f'node-v{NODE_LINUX_VER}-linux-{arch}'
    out = os.path.join(NODE_CACHE, name)
    if os.path.exists(os.path.join(out, 'bin', 'node')):
        print(OK, f'node {NODE_LINUX_VER}/{arch} 用缓存')
        return out

    os.makedirs(NODE_CACHE, exist_ok=True)
    tgz = os.path.join(NODE_CACHE, name + '.tar.xz')
    # 下载顺序：镜像 CDN 直链 → 镜像目录（会 302）→ 官方（这里只有几十 KB/s）
    # 需要代理时加 --proxy http://127.0.0.1:端口，或先设 HTTPS_PROXY 环境变量
    bases = [f'https://cdn.npmmirror.com/binaries/node/v{NODE_LINUX_VER}',
             f'https://npmmirror.com/mirrors/node/v{NODE_LINUX_VER}',
             f'https://nodejs.org/dist/v{NODE_LINUX_VER}']
    if not os.path.exists(tgz):
        for base in bases:
            try:
                print(' ', f'下载 {base}/{name}.tar.xz')
                http_get(f'{base}/{name}.tar.xz', tgz)
                break
            except Exception as e:  # noqa: BLE001 下载失败就换镜像
                print(WARN, f'{base} 失败：{e}')
        if not os.path.exists(tgz):
            raise SystemExit('✗ node 运行时下载失败（两个源都不通）')

    # 校验 sha256；拿不到 SHA256SUMS 只告警
    want = None
    for base in bases:
        try:
            with urllib.request.urlopen(base + '/SHASUMS256.txt', timeout=60) as r:
                for line in r.read().decode('utf-8', 'replace').splitlines():
                    if line.endswith(name + '.tar.xz'):
                        want = line.split()[0]
                        break
            if want:
                break
        except Exception:  # noqa: BLE001
            continue
    if want:
        print(' ', '校验 sha256…')
        h = hashlib.sha256()
        with open(tgz, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
        if h.hexdigest() != want:
            os.remove(tgz)
            raise SystemExit('✗ node 运行时 sha256 不匹配，已删除，重跑一次')
        print(OK, 'sha256 校验通过')
    else:
        print(WARN, '拿不到 SHA256SUMS，跳过校验')

    with tarfile.open(tgz, 'r:xz') as tf:
        tf.extractall(NODE_CACHE)
    if not os.path.exists(os.path.join(out, 'bin', 'node')):
        raise SystemExit('✗ node 运行时解压后找不到 bin/node')
    return out


def _tar_add(zf: tarfile.TarFile, src: str, arc: str, mode: int | None = None) -> None:
    ti = zf.gettarinfo(src, arc)
    ti.uid = ti.gid = 0
    ti.uname = ti.gname = 'root'
    ti.mtime = LINUX_TAR_MTIME
    if mode is not None:
        ti.mode = mode
    if ti.isreg():
        with open(src, 'rb') as f:
            zf.addfile(ti, f)
    else:
        zf.addfile(ti)


def build_linux(ver: str, arch: str) -> str:
    """组装 Linux 绿色版目录并打 tar.gz，返回产物路径。"""
    out = TAR_GREEN[arch]
    print(f'4. 打 Linux 绿色版（{arch}）')
    node_dir = node_runtime(arch)

    stage = os.path.join(LINUX_STAGE, f'{arch}-{ver}')
    app = os.path.join(stage, NAME)
    for name in ('public', 'server'):
        shutil.copytree(os.path.join(ROOT, name), os.path.join(app, name), dirs_exist_ok=True)
    for f in ('server.mjs', 'package.json', 'config.json', 'README.md', 'LICENSE', '启动.sh'):
        shutil.copy2(os.path.join(ROOT, f), os.path.join(app, f))
    # 运行时只带二进制和许可，别把 npm / include 塞进包里
    os.makedirs(os.path.join(app, 'node', 'bin'), exist_ok=True)
    shutil.copy2(os.path.join(node_dir, 'bin', 'node'), os.path.join(app, 'node', 'bin', 'node'))
    for f in ('LICENSE', 'README.md'):
        src = os.path.join(node_dir, f)
        if os.path.exists(src):
            shutil.copy2(src, os.path.join(app, 'node', f))
    os.makedirs(os.path.join(app, 'deploy'), exist_ok=True)
    shutil.copy2(os.path.join(ROOT, 'deploy', 'deepseek-chatbox.service'),
                 os.path.join(app, 'deploy', 'deepseek-chatbox.service'))
    with open(os.path.join(app, '使用说明.txt'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(LINUX_MANUAL.format(tar=os.path.basename(out), dir=NAME))

    exe_bits = {'启动.sh', 'node/bin/node'}
    with tarfile.open(out, 'w:gz', compresslevel=6, format=tarfile.PAX_FORMAT) as zf:
        _tar_add(zf, app, NAME + '/', 0o755)
        for dirpath, dirnames, filenames in os.walk(app):
            dirnames.sort()
            filenames.sort()
            for d in dirnames:
                full = os.path.join(dirpath, d)
                rel = os.path.relpath(full, app).replace(os.sep, '/')
                _tar_add(zf, full, f'{NAME}/{rel}/', 0o755)
            for n in filenames:
                full = os.path.join(dirpath, n)
                rel = os.path.relpath(full, app).replace(os.sep, '/')
                _tar_add(zf, full, f'{NAME}/{rel}', 0o755 if rel in exe_bits else 0o644)

    print(OK, f'{os.path.basename(out)}  {os.path.getsize(out) / 1048576:.1f} MB')
    return out


# --------------------------------------------------------------------------- #
# 4. git
# --------------------------------------------------------------------------- #
def git_release(ver: str, title: str, message: str) -> str:
    print('6. 提交 & 打 tag')
    tags = sh(['git', 'tag', '-l', f'v{ver}']).stdout.strip()
    if tags:
        print(f'✗ tag v{ver} 已存在，换一个版本号')
        sys.exit(1)

    sh(['git', 'add', '-A'])
    status = sh(['git', 'status', '--porcelain']).stdout.strip()
    if status:
        for line in status.splitlines()[:12]:
            print(OK, line.strip())
        sh(['git', 'commit', '-q', '-m', message])
        print(OK, '已提交')
    else:
        print(WARN, '没有待提交的改动，只打 tag')

    tag = f'v{ver}'
    sh(['git', 'tag', '-a', tag, '-m', title])
    print(OK, f'tag {tag}')
    sh(['git', 'push', '-q', 'origin', 'HEAD', '--tags'])
    print(OK, '已推送')
    return tag


# --------------------------------------------------------------------------- #
# 5. 容器版（镜像构建 + docker save；daemon 不在就交给 CI）
# --------------------------------------------------------------------------- #
DOCKER_IMAGE = 'mindwavechatbox'
DOCKER_PLATFORM = {'x64': 'linux/amd64'}


def docker_ready() -> bool:
    r = sh(['docker', 'version', '--format', '{{.Server.Version}}'], check=False)
    return r.returncode == 0 and bool((r.stdout or '').strip())


def build_docker(ver: str, arch: str = 'x64') -> str | None:
    """构建镜像并导出成 {系统}-{架构}-容器版.tar.gz。加载：docker load -i 该文件。"""
    print(f'5. 构建容器版（{arch}）')
    if not docker_ready():
        print(WARN, 'Docker daemon 没起来（Docker Desktop 未启动？），跳过容器版；CI 会补上')
        return None
    platform = DOCKER_PLATFORM.get(arch, DOCKER_PLATFORM['x64'])
    tag = f'{DOCKER_IMAGE}:{ver}-{arch}'
    sh(['docker', 'build', '--pull', '--platform', platform, '--load',
        '-t', tag, '-t', f'{DOCKER_IMAGE}:latest', '.'])
    out = TAR_DOCKER[arch]
    with gzip.open(out, 'wb', compresslevel=6) as gz:
        proc = subprocess.Popen(['docker', 'save', tag], cwd=ROOT, stdout=subprocess.PIPE)
        assert proc.stdout is not None
        shutil.copyfileobj(proc.stdout, gz)
        if proc.wait() != 0:
            raise SystemExit('✗ docker save 失败')
    print(OK, f'{os.path.basename(out)}  {os.path.getsize(out) / 1048576:.1f} MB')
    return out


# --------------------------------------------------------------------------- #
# 6. Release
# --------------------------------------------------------------------------- #
def default_notes(ver: str) -> str:
    prev = sh(['git', 'describe', '--tags', '--abbrev=0', f'v{ver}^'], check=False).stdout.strip()
    rng = f'{prev}..HEAD' if prev else 'HEAD'
    log = sh(['git', 'log', '--no-merges', '--pretty=- %s', rng], check=False).stdout.strip()
    if not log:
        log = '- （本次改动）'
    return (f'## Mindwave ChatBox v{ver}\n\n### 本次改动\n\n{log}\n\n'
            '### 升级\n\n覆盖程序即可，`data/` 目录向后兼容。\n')


def create_release(ver: str, title: str, notes_file: str | None, assets: list[str]) -> str:
    print('6. 建 GitHub Release')
    tag = f'v{ver}'
    if notes_file and os.path.exists(notes_file):
        path = os.path.abspath(notes_file)
        print(OK, '说明文件：', os.path.basename(path))
    else:
        path = os.path.join(ROOT, '.build', f'notes-{ver}.md')
        write(path, default_notes(ver))
        print(OK, '说明自动生成：提交信息汇总')

    exists = sh(['gh', 'release', 'view', tag, '--json', 'tagName'], check=False).returncode == 0
    if exists:
        sh(['gh', 'release', 'edit', tag, '--title', title, '--notes-file', path])
        sh(['gh', 'release', 'upload', tag, *assets, '--clobber'])
        print(OK, '已更新既有 Release（覆盖资产）')
    else:
        sh(['gh', 'release', 'create', tag, '--title', title, '--notes-file', path, *assets])
        print(OK, '已创建 Release')

    url = sh(['gh', 'release', 'view', tag, '--json', 'url', '-q', '.url'], check=False).stdout.strip()
    info = sh(['gh', 'release', 'view', tag, '--json', 'assets', '-q',
               '[.assets[] | "\\(.name) \\(.size)"] | join(" | ")'], check=False).stdout.strip()
    if info:
        print(OK, '资产：', info)
    return url


def main() -> None:
    ap = argparse.ArgumentParser(description='一键发版（网页版版本号 x.y.z，不带构建号）')
    ap.add_argument('version', help='版本号，例如 1.12.5')
    ap.add_argument('--title', default=None, help='Release 标题，默认 v{版本} — 自动取提交摘要')
    ap.add_argument('--notes', default=None, help='发布说明 markdown 文件；不传则自动生成')
    ap.add_argument('--message', default=None, help='git 提交信息，默认 chore(release): v{版本}')
    ap.add_argument('--test', action='store_true', help='标记为测试构建（同样带构建号，标题注明）')
    ap.add_argument('--no-build', action='store_true', help='跳过 exe 构建，直接用已有 exe 重打 zip')
    ap.add_argument('--no-windows', action='store_true', help='不打 Windows 便携版 / 绿色版')
    ap.add_argument('--linux', dest='linux', action='store_true', default=True,
                    help='打 Linux 绿色版（默认开，x64）')
    ap.add_argument('--no-linux', dest='linux', action='store_false', help='跳过 Linux 绿色版')
    ap.add_argument('--linux-arch', default='x64', help='Linux 架构，默认 x64（目前只支持 x64）')
    ap.add_argument('--docker', dest='docker', action='store_true', default=True,
                    help='构建并导出容器版 tar.gz（默认开，daemon 不在就跳过）')
    ap.add_argument('--docker-arch', default='x64', help='容器版架构，默认 x64（本机架构）')
    ap.add_argument('--proxy', default=None, help='下载与 docker 走代理，例如 http://127.0.0.1:11999')
    ap.add_argument('--no-docker', dest='docker', action='store_false', help='跳过容器版')
    ap.add_argument('--yes', action='store_true', help='跳过确认')
    a = ap.parse_args()

    if a.proxy:
        for k in ('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'):
            os.environ[k] = a.proxy
        print(f'  代理：{a.proxy}')

    ver = resolve_version(a.version)

    if sh(['git', 'tag', '-l', f'v{ver}']).stdout.strip():
        print(f'✗ tag v{ver} 已存在')
        sys.exit(1)

    suffix = '（测试构建）' if a.test else ''
    title = a.title or f'v{ver}{suffix}'
    message = a.message or f'chore(release): v{ver}{suffix}'

    print(f'\n=== 发版 v{ver} ===')
    print(f'  标题：{title}')
    if not a.yes:
        if input('  继续？(y/N) ').strip().lower() not in ('y', 'yes'):
            print('已取消')
            return

    bump(ver)

    assets: list[str] = []
    if a.no_windows:
        print('2. 跳过 Windows 构建')
    else:
        if a.no_build:
            print('2. 跳过 exe 构建')
        else:
            build_exe()
        sync_green()
        assets += [p for p in (ZIP_PORTABLE, ZIP_GREEN) if os.path.exists(p)]

    if a.linux:
        for arch in [x.strip() for x in a.linux_arch.split(',') if x.strip()]:
            if arch not in TAR_GREEN:
                print(WARN, f'不支持的架构 {arch}，跳过')
                continue
            assets.append(build_linux(ver, arch))
    else:
        print('4. 跳过 Linux 绿色版')

    if a.docker:
        dk = build_docker(ver, a.docker_arch)
        if dk:
            assets.append(dk)
    else:
        print('5. 跳过容器版')

    if not assets:
        print('✗ 一个产物都没有，别发版')
        sys.exit(1)
    tag = git_release(ver, title, message)
    url = create_release(ver, title, a.notes, assets)

    # 网页版不读写构建计数器（build-count.json 仅为历史留档）

    print(f'\n=== 完成 ===\n  {tag}\n  {url}\n')


if __name__ == '__main__':
    main()
