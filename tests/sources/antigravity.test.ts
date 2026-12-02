import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AntigravitySource,
  isAgyVersionSupported,
  isAntigravityLanguageServer,
  normalizeAntigravityModel,
  parseAgyUsageReport,
  parseAntigravityEffort,
  readAntigravityDb,
  skimAntigravityGeneration
} from '../../src/sources/antigravity';
import { MonitorOptions } from '../../src/types';

/** 构造标准 Protobuf varint / length-delimited 字段用于纯本地虚拟测试。 */
function pbVarint(num: bigint | number): Buffer {
  let v = BigInt(num);
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return Buffer.from(out);
}
function pbKey(field: number, wire: number): Buffer { return pbVarint((BigInt(field) << 3n) | BigInt(wire)); }
function pbUintField(field: number, val: number): Buffer { return Buffer.concat([pbKey(field, 0), pbVarint(val)]); }
function pbBytesField(field: number, body: Buffer | string): Buffer {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return Buffer.concat([pbKey(field, 2), pbVarint(buf.length), buf]);
}
function pbTimestamp(field: number, ms: number): Buffer {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return pbBytesField(field, Buffer.concat([pbUintField(1, sec), pbUintField(2, nanos)]));
}

test('Antigravity 修复 #78：识别 Gemini 4 Neon / Hydrogen 的 Extra 与 xhigh 强度并规范化模型名', () => {
  assert.equal(parseAntigravityEffort('Gemini 4 Neon (Extra)'), 'xhigh');
  assert.equal(parseAntigravityEffort('Gemini 4 Hydrogen (Extra)'), 'xhigh');
  assert.equal(parseAntigravityEffort('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(parseAntigravityEffort('gemini-4-hydrogen-xhigh'), 'xhigh');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-xhigh'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-hydrogen-xhigh'), 'gemini-4-hydrogen');
  assert.equal(normalizeAntigravityModel(undefined, 'Gemini 4 Neon (Extra)'), 'Gemini 4 Neon (Extra)');
});

test('Antigravity 语言服务器改名兼容（2.32.1+）与 agy 用量报告兜底解析', () => {
  assert.equal(isAntigravityLanguageServer('/opt/Antigravity.app/Contents/MacOS/language_server', [], false), true);
  assert.equal(isAntigravityLanguageServer('C:\\Program Files\\Antigravity\\language_server.exe', ['--app_data_dir', 'antigravity-ide'], true), true);
  assert.equal(isAntigravityLanguageServer('/usr/local/bin/language_server_linux_x64', ['--app_data_dir=antigravity'], false), true);
  assert.equal(isAntigravityLanguageServer('/usr/local/bin/other_server', ['--app_data_dir=antigravity'], false), false);

  assert.equal(isAgyVersionSupported('1.1.11\n'), true);
  assert.equal(isAgyVersionSupported('1.4.4'), true);
  assert.equal(isAgyVersionSupported('1.1.10'), false);
  assert.equal(isAgyVersionSupported('error'), false);

  const report = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { id: 'session-5h', window: '5h', remaining_fraction: 0.72, reset_time: '2026-11-28T14:00:00Z' },
              { id: 'weekly-7d', window: 'weekly', remaining_fraction: 0.4, reset_time: '2026-12-03T00:00:00Z' }
            ]
          }
        ]
      }
    }
  });
  const snap = parseAgyUsageReport(report, 1_795_000_000_000)!;
  assert.equal(snap.plan, 'Antigravity');
  assert.equal(snap.windows.length, 2);
  assert.equal(snap.windows[0]!.label, 'Gemini 5h');
  assert.ok(Math.abs(snap.windows[0]!.usedPercent - 28) < 1e-6);
  assert.equal(snap.windows[1]!.label, 'Gemini 7d');
  assert.ok(Math.abs(snap.windows[1]!.usedPercent - 60) < 1e-6);
});

test('Antigravity 修复 #77：超过 1 MiB 的 gen_metadata 大行通过增量略读仍能识别模型名', async () => {
  // 构造 > 1.1 MiB 的 gen_metadata blob：字段 1（ChatModelMetadata）内含巨型字段 3 + responseModel(19) + label(21)，字段 2 为 stepIndices=[4]
  const hugePrompt = Buffer.alloc(1_150_000, 0x61);
  const chatModel = Buffer.concat([
    pbBytesField(3, hugePrompt),
    pbBytesField(19, 'gemini-4-neon-xhigh'),
    pbBytesField(21, 'Gemini 4 Neon (Extra)')
  ]);
  const bigGenBlob = Buffer.concat([pbBytesField(1, chatModel), pbUintField(2, 4)]);
  assert.ok(bigGenBlob.length > 1024 * 1024);

  const skimmed = skimAntigravityGeneration(0, bigGenBlob.length, (offset, count) => bigGenBlob.subarray(offset, offset + count));
  assert.equal(skimmed.model, 'gemini-4-neon');
  assert.equal(skimmed.effort, 'xhigh');
  assert.equal(skimmed.stepIndices.has(4), true);

  // 写入真实临时 SQLite 数据库测试端到端读取（使用 Node 内置 node:sqlite）
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-db-'));
  const now = Date.parse('2026-11-29T10:00:10.000Z');
  const convId = '11111111-2222-3333-4444-555555555555';
  const storeDir = path.join(root, 'antigravity');
  const dbPath = path.join(storeDir, 'conversations', `${convId}.db`);
  try {
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB);
      CREATE TABLE gen_metadata(idx INTEGER, data BLOB, size INTEGER);
      CREATE TABLE executor_metadata(idx INTEGER, data BLOB);
      CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, metadata BLOB);
    `);
    const traj = Buffer.concat([pbTimestamp(2, now - 60000), pbBytesField(7, 'file:///workspace/ag-demo')]);
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('t1', traj);
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(0, bigGenBlob, bigGenBlob.length);

    const usageBlob = Buffer.concat([
      pbUintField(2, 2000), // input (excl cache)
      pbUintField(3, 300),  // output
      pbUintField(5, 5000), // cache_read
      pbBytesField(11, 'resp-big-1')
    ]);
    const stepMeta = Buffer.concat([
      pbTimestamp(1, now - 4000), // created_at
      pbTimestamp(6, now - 3500), // viewable_at
      pbTimestamp(7, now - 1000), // finished_generating_at
      pbBytesField(9, usageBlob)
    ]);
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(4, 15, 3, stepMeta);
    db.close();

    const parsed = readAntigravityDb(dbPath, now)!;
    assert.equal(parsed.cwd, '/workspace/ag-demo');
    assert.equal(parsed.samples.length, 1);
    assert.equal(parsed.samples[0]!.model, 'gemini-4-neon', '超 1 MiB gen_metadata 仍必须准确匹配模型名');
    assert.equal(parsed.samples[0]!.input, 7000);
    assert.equal(parsed.samples[0]!.cachedInput, 5000);
    assert.equal(parsed.samples[0]!.output, 300);
    assert.equal(parsed.samples[0]!.start, now - 4000);
    assert.equal(parsed.samples[0]!.end, now - 1000);

    // 验证 *-backup 目录被显式忽略
    const backupStore = path.join(root, 'antigravity-backup');
    await fs.mkdir(path.join(backupStore, 'conversations'), { recursive: true });
    await fs.copyFile(dbPath, path.join(backupStore, 'conversations', `${convId}.db`));
    const src = new AntigravitySource([storeDir, backupStore], false);
    const options: MonitorOptions = { home: root, scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };
    const res = await src.poll(options, true, now);
    assert.equal(res.sessions.length, 1, 'backup 目录不得被重复读取');
    src.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
