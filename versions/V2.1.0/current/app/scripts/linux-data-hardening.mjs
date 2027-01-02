#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const SERVICE_CONF = '/etc/systemd/system/qqbot.service.d/10-security.conf';
const SERVICE_RULES = `[Service]
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=full
ReadWritePaths=/opt/qqbot
`;
const DEFAULT_ROOTS = [
  '/opt/qqbot',
  '/opt/napcat',
  '/opt/napcat-collector',
  '/etc/qqbot'
];
const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const skipService = process.env.QQBOT_HARDENING_SKIP_SERVICE === '1';

function dockerRoots() {
  const ids = execFileSync('docker', ['ps', '-aq'], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
  if (!ids.length) return [];
  const containers = JSON.parse(execFileSync('docker', ['inspect', ...ids], { encoding: 'utf8' }));
  const roots = [];
  for (const container of containers) {
    for (const mount of container.Mounts || []) {
      const source = path.resolve(String(mount.Source || ''));
      const destination = String(mount.Destination || '');
      if (!['/app/.config/QQ', '/app/napcat/config'].includes(destination)) continue;
      if (!source.startsWith('/var/lib/docker/volumes/') || path.basename(source) !== '_data') {
        throw new Error(`拒绝未确认的 NapCat 挂载路径：${source}`);
      }
      roots.push(source);
    }
  }
  return roots;
}

function configuredRoots() {
  const explicit = String(process.env.QQBOT_HARDENING_PATHS || '')
    .split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  const roots = explicit.length ? explicit : [...DEFAULT_ROOTS, ...dockerRoots()];
  return [...new Set(roots.map((root) => path.resolve(root)))].filter((root) => fs.existsSync(root));
}

function walk(root) {
  const entries = [];
  const visit = (current) => {
    const stat = fs.lstatSync(current);
    entries.push({ path: current, stat });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    for (const name of fs.readdirSync(current)) visit(path.join(current, name));
  };
  visit(root);
  return entries;
}

function audit(roots) {
  const result = { ok: true, roots: [], violations: [] };
  for (const root of roots) {
    if (root === '/' || !path.isAbsolute(root)) throw new Error(`不安全的路径：${root}`);
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink()) throw new Error(`根路径不能是符号链接：${root}`);
    const entries = walk(root);
    result.roots.push({ path: root, entries: entries.length });
    for (const entry of entries) {
      const mode = entry.stat.mode & 0o777;
      const expected = entry.stat.isDirectory() || (mode & 0o111) ? 0o700 : 0o600;
      const ownershipBad = entry.stat.uid !== 0 || entry.stat.gid !== 0;
      const modeBad = !entry.stat.isSymbolicLink() && mode !== expected;
      if (ownershipBad || modeBad) {
        result.violations.push({
          path: entry.path,
          uid: entry.stat.uid,
          gid: entry.stat.gid,
          mode: mode.toString(8).padStart(3, '0'),
          expected: entry.stat.isSymbolicLink() ? 'root:root' : expected.toString(8)
        });
      }
    }
  }
  result.ok = result.violations.length === 0;
  return result;
}

function serviceState() {
  const output = execFileSync('systemctl', [
    'show', 'qqbot', '-p', 'UMask', '-p', 'NoNewPrivileges', '-p', 'PrivateTmp',
    '-p', 'ProtectHome', '-p', 'ProtectSystem', '--no-pager'
  ], { encoding: 'utf8' });
  const values = Object.fromEntries(output.trim().split(/\r?\n/).map((line) => line.split(/=(.*)/s).slice(0, 2)));
  const expected = {
    UMask: '0077', NoNewPrivileges: 'yes', PrivateTmp: 'yes', ProtectHome: 'yes', ProtectSystem: 'full'
  };
  return { ok: Object.entries(expected).every(([key, value]) => values[key] === value), values };
}

if (process.platform !== 'linux') {
  console.error('该脚本只允许在 Linux 上执行');
  process.exit(2);
}

const roots = configuredRoots();
if (!roots.length) throw new Error('没有找到需要处理的项目目录');
for (const root of roots) {
  if (root === '/' || !path.isAbsolute(root)) throw new Error(`不安全的路径：${root}`);
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error(`根路径不能是符号链接：${root}`);
}
if (apply) {
  if (process.geteuid() !== 0) throw new Error('收紧权限需要 root 执行');
  for (const root of roots) {
    execFileSync('chown', ['-R', 'root:root', '--', root], { stdio: 'inherit' });
    execFileSync('chmod', ['-R', 'u=rwX,go=', '--', root], { stdio: 'inherit' });
  }
  if (!skipService) {
    fs.mkdirSync(path.dirname(SERVICE_CONF), { recursive: true, mode: 0o755 });
    const temporary = `${SERVICE_CONF}.tmp-${process.pid}`;
    fs.writeFileSync(temporary, SERVICE_RULES, { mode: 0o600 });
    fs.renameSync(temporary, SERVICE_CONF);
    fs.chmodSync(SERVICE_CONF, 0o600);
    execFileSync('systemctl', ['daemon-reload'], { stdio: 'inherit' });
    execFileSync('systemctl', ['restart', 'qqbot'], { stdio: 'inherit' });
  }
}

const result = audit(roots);
if (!skipService) {
  result.service = serviceState();
  result.ok = result.ok && result.service.ok;
}
result.violations = result.violations.slice(0, 50);
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
