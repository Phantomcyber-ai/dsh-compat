/**
 * dsh-compat / tools/run-node.mjs — 本机没有 node 时，用 DSH Desktop 的 Electron 当 node 跑脚本
 *
 * 背景：这台机器 PATH 里没有 node/npm，唯一可用的 JS 运行时是
 *   `<dsh-desktop>\DSH Desktop.exe`（ELECTRON_RUN_AS_NODE=1 时 = Node v24）。
 * 麻烦点：它是 GUI 子系统进程，**stdout/stderr 抓不到**（父进程管道收不到内容，脚本却真的在跑）。
 * 所以本包装器把 fd1/fd2 与 console 重定向到 `$env:DSH_COMPAT_CONSOLE_OUT`
 * （默认 %TEMP%\dsh-compat-console.txt），由调用方读取；退出码原样透传。
 *
 * 用法（推荐走 tools/run-node.ps1，它会替你设环境变量并回显日志）：
 *   $env:ELECTRON_RUN_AS_NODE=1
 *   & "<DSH Desktop.exe>" tools/run-node.mjs <脚本> [args...]
 *   & "<DSH Desktop.exe>" tools/run-node.mjs --check <文件...>     # 语法闸门
 */

import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const OUT = process.env.DSH_COMPAT_CONSOLE_OUT || null;

function emit(text) {
  if (OUT) {
    try { appendFileSync(OUT, text); return true; } catch (e) { /* 落盘失败就放弃 */ }
  }
  try { process.__dshRawStdoutWrite ? process.__dshRawStdoutWrite(text) : void 0; } catch (e) { /* ignore */ }
  return false;
}

// 保留一份原始写句柄，供 emit 兜底（有控制台时仍能看见）
try {
  process.__dshRawStdoutWrite = process.stdout.write.bind(process.stdout);
} catch (e) { /* ignore */ }

for (const stream of ['stdout', 'stderr']) {
  try {
    process[stream].write = (chunk, encoding) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8');
      emit(text);
      return true;
    };
  } catch (e) { /* ignore */ }
}
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  const raw = console[level].bind(console);
  console[level] = (...parts) => {
    const text = parts.map((p) => (typeof p === 'string' ? p : (() => { try { return JSON.stringify(p); } catch (e) { return String(p); } })())).join(' ');
    if (!emit(text + '\n')) raw(...parts);
  };
}

if (OUT) {
  try { writeFileSync(OUT, ''); } catch (e) { /* ignore */ }
}

const argv = process.argv.slice(2);

if (argv[0] === '--check') {
  const files = argv.slice(1).map((p) => resolve(p));
  let failed = 0;
  for (const file of files) {
    try {
      if (file.endsWith('.cjs')) {
        const vm = await import('node:vm');
        const src = (await import('node:fs')).readFileSync(file, 'utf8');
        new vm.Script(src, { filename: file });
      } else {
        await import(pathToFileURL(file).href);
      }
      console.log(`OK   ${file}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL ${file}\n     ${(err && err.stack) || err}`);
    }
  }
  console.log(`===== syntax: ${files.length - failed}/${files.length} ok =====`);
  process.exit(failed ? 1 : 0);
}

const target = argv[0];
if (!target) {
  console.log('usage: run-node.mjs <script> [args...] | --check <files...>');
  process.exit(2);
}
const file = resolve(target);
if (!existsSync(file)) {
  console.log(`run-node: not found: ${file}`);
  process.exit(2);
}
process.argv = [process.argv[0], file, ...argv.slice(1)];
try {
  await import(pathToFileURL(file).href);
} catch (err) {
  console.log(`run-node: ${(err && err.stack) || err}`);
  process.exit(1);
}
