#!/usr/bin/env node
/**
 * scripts/daily-brief-service/install.mjs — 跨平台定时任务安装分发器。
 *
 * 按当前 OS 选择对应的安装/卸载模板（用户级，无需管理员/root）：
 *   win32  → daily-brief-install.ps1 / -uninstall.ps1
 *   darwin → daily-brief-install.macos.sh
 *   linux  → daily-brief-install.sh
 *
 * 用法：
 *   node scripts/daily-brief-service/install.mjs          # 安装
 *   node scripts/daily-brief-service/install.mjs --uninstall
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const uninstall = process.argv.includes('--uninstall');

function run(cmd, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
    child.on('close', (code) => resolvePromise(code ?? 0));
  });
}

async function main() {
  if (process.platform === 'win32') {
    const script = uninstall ? 'daily-brief-uninstall.ps1' : 'daily-brief-install.ps1';
    await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve(__dirname, script)]);
  } else if (process.platform === 'darwin') {
    const script = uninstall ? 'daily-brief-uninstall.macos.sh' : 'daily-brief-install.macos.sh';
    await run('bash', [resolve(__dirname, script)]);
  } else {
    const script = uninstall ? 'daily-brief-uninstall.sh' : 'daily-brief-install.sh';
    await run('bash', [resolve(__dirname, script)]);
  }
}

main();
