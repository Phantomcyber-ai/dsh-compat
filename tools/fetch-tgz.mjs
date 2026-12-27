// dsh-compat / tools/fetch-tgz.mjs — 下载单个 .tgz（node fetch 版，替代 Invoke-WebRequest）
//
// 为什么存在：沙箱/代理环境下 Windows schannel 凭据不可用，
// `Invoke-WebRequest` / `curl.exe` 报 SEC_E_NO_CREDENTIALS / "Authentication failed"，
// 而 Electron 自带的 node 走 OpenSSL，网络正常。fetch-kernel.ps1 用它拉内核预研包。
//
// 用法：node fetch-tgz.mjs <url> <outPath>

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const [url, out] = process.argv.slice(2);
if (!url || !out) {
  console.error('usage: fetch-tgz.mjs <url> <outPath>');
  process.exit(2);
}
const res = await fetch(url, { redirect: 'follow' });
if (!res.ok) {
  console.error(`HTTP ${res.status} for ${url}`);
  process.exit(1);
}
const buf = Buffer.from(await res.arrayBuffer());
await mkdir(dirname(out), { recursive: true });
await writeFile(out, buf);
console.log(`saved ${buf.length} bytes -> ${out}`);
