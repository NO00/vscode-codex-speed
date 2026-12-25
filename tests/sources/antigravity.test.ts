import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AntigravitySource,
  discoverAntigravityStores,
  isAgyVersionSupported,
  isAntigravityLanguageServer,
  mergeAntigravityQuotaWindows,
  normalizeAntigravityModel,
  parseAgyUsageReport,
  parseAntigravityEffort,
  parseAntigravitySummaryWindows,
  readAntigravityDb,
  skimAntigravityGeneration
} from '../../src/sources/antigravity';
import { MonitorOptions } from '../../src/types';
import { calculate } from '../../src/engine';
import { summarize } from '../../src/history/ranges';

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
  assert.equal(parseAntigravityEffort('Gemini 4 Neon (XHigh)'), 'xhigh');
  assert.equal(parseAntigravityEffort('Gemini 4 Hydrogen (Extra)'), 'xhigh');
  assert.equal(parseAntigravityEffort('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(parseAntigravityEffort('gemini-4-hydrogen-xhigh'), 'xhigh');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-xhigh'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-tiered-xhigh'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-helium-tiered-xhigh', 'Gemini Helium (XHigh)'), 'gemini-helium');
  assert.equal(normalizeAntigravityModel('gemini-helium-xhigh'), 'gemini-helium');
  assert.equal(normalizeAntigravityModel(undefined, 'Gemini Helium (Low)'), 'gemini-helium');
  assert.equal(normalizeAntigravityModel('gemini-4-hydrogen-xhigh'), 'gemini-4-hydrogen');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-control', 'Gemini 4 Neon (High)'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-control'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('gemini-4-neon-exp1', 'Gemini 4 Neon (High)'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel('claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'), 'claude-sonnet-5-5');
  assert.equal(normalizeAntigravityModel('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'), 'claude-opus-5-5');
  assert.equal(normalizeAntigravityModel('claude-opus-5-5-fast', 'Claude Opus 5.5 (High)'), 'claude-opus-5-5-fast');
  assert.equal(normalizeAntigravityModel(undefined, 'Gemini 4 Neon (Extra)'), 'gemini-4-neon');
  assert.equal(normalizeAntigravityModel(undefined, 'Claude Sonnet 5.5 (High)'), 'claude-sonnet-5-5');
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

test('Antigravity 多轮对话：旧轮次 executor 终止记录不阻塞新轮次 USER_INPUT / 工具完成后的在途估算', async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-phase-'));
  const now = Date.parse('2026-12-03T10:25:30.000Z');
  const dbPath = path.join(root, '22222222-3333-4444-5555-666666666666.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB);
      CREATE TABLE gen_metadata(idx INTEGER, data BLOB, size INTEGER);
      CREATE TABLE executor_metadata(idx INTEGER, data BLOB);
      CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, metadata BLOB);
    `);
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('t1', pbTimestamp(2, now - 120000));
    // 第一轮完成：idx=1 PLANNER_RESPONSE (240 output / 3s = 80 tok/s)，executor 终止于 lastStepIdx=1
    const exec1 = Buffer.concat([pbUintField(1, 4), pbUintField(3, 1)]);
    db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(0, exec1);
    const usage1 = Buffer.concat([pbUintField(2, 1000), pbUintField(3, 240), pbUintField(5, 500), pbBytesField(11, 'r1')]);
    const step1 = Buffer.concat([pbTimestamp(1, now - 23000), pbTimestamp(7, now - 20000), pbBytesField(9, usage1)]);
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 3, step1);

    // 第二轮开始：idx=2 USER_INPUT（尚未生成新 PLANNER_RESPONSE）
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 14, 3, pbTimestamp(1, now - 4000));
    db.close();

    const s1 = readAntigravityDb(dbPath, now)!;
    assert.equal(s1.phase, 'generating', '旧轮次 lastStepIdx=1 不得把 idx=2 的新轮次压成 idle');
    assert.equal(s1.pendingStart, now - 4000);
    const snap1 = calculate([s1], { scope: 'all', workspaces: [], showEstimates: true }, now);
    assert.equal(snap1.kind, 'estimated');
    assert.ok(Math.abs(snap1.rate - 80) < 0.1, `期望估算 ~80 tok/s，实际 ${snap1.rate}`);

    // 第二轮执行完工具步骤：idx=3 VIEW_FILE (step_type=8, status=3 DONE)，等待模型继续生成
    const db2 = new DatabaseSync(dbPath);
    const toolDone = Buffer.concat([pbTimestamp(1, now - 3500), pbTimestamp(8, now - 2000)]);
    db2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(3, 8, 3, toolDone);
    db2.close();
    const s2 = readAntigravityDb(dbPath, now)!;
    assert.equal(s2.phase, 'generating');
    assert.equal(s2.pendingStart, now - 2000);

    // 当第二轮 executor 终止并覆盖 idx=3 时，会话恢复 idle
    const db3 = new DatabaseSync(dbPath);
    db3.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(1, Buffer.concat([pbUintField(1, 4), pbUintField(3, 3)]));
    db3.close();
    const s3 = readAntigravityDb(dbPath, now)!;
    assert.equal(s3.phase, 'idle');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Antigravity WAL 增量游标轮询：打开状态的 WAL 写入无需依赖 lstat 即可在 500ms 内检出新步骤', async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-wal-'));
  const storeDir = path.join(root, 'antigravity');
  const convDir = path.join(storeDir, 'conversations');
  const dbPath = path.join(convDir, '33333333-4444-5555-6666-777777777777.db');
  const now = Date.parse('2026-12-03T10:40:00.000Z');
  let writer: { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } | undefined;
  try {
    await fs.mkdir(convDir, { recursive: true });
    writer = new DatabaseSync(dbPath);
    writer.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB);
      CREATE TABLE gen_metadata(idx INTEGER, data BLOB, size INTEGER);
      CREATE TABLE executor_metadata(idx INTEGER, data BLOB);
      CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, metadata BLOB);
    `);
    writer.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('t1', pbTimestamp(2, now - 3 * 3600 * 1000));
    // 第一轮完成并终止于 idx=1（80 tok/s）
    const usage1 = Buffer.concat([pbUintField(2, 1000), pbUintField(3, 240), pbUintField(5, 500), pbBytesField(11, 'wal-r1')]);
    writer.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 3, Buffer.concat([pbTimestamp(1, now - 13000), pbTimestamp(7, now - 10000), pbBytesField(9, usage1)]));
    writer.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(0, Buffer.concat([pbUintField(1, 4), pbUintField(3, 1)]));

    const src = new AntigravitySource([storeDir], false);
    const options: MonitorOptions = { home: root, scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };

    // 首次轮询：应为 idle
    const r1 = await src.poll(options, true, now);
    assert.equal(r1.sessions.length, 1);
    assert.equal(r1.sessions[0]!.phase, 'idle');

    // 保持 writer 句柄打开状态直接写入第二轮 USER_INPUT（模拟 Windows Antigravity 语言服务器原地写 WAL）
    writer.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 14, 3, pbTimestamp(1, now + 200));

    // 500ms 后下一次非 force 轮询必须立刻检出 generating 并给出 ~80 tok/s 估算
    const r2 = await src.poll(options, false, now + 600);
    assert.equal(r2.sessions[0]!.phase, 'generating', '打开状态的 WAL 写入必须被增量游标立刻检出');
    const snap = calculate(r2.sessions, options, now + 600);
    assert.equal(snap.kind, 'estimated');
    assert.ok(snap.rate > 10, `期望出现实时估算速度，实际 ${snap.rate}`);

    // 写入 open 状态的 PLANNER_RESPONSE（status=8），随后更新为 DONE（status=3）
    writer.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(3, 15, 8, pbTimestamp(1, now + 700));
    const r3 = await src.poll(options, false, now + 1200);
    assert.equal(r3.sessions[0]!.phase, 'generating');
    const usage2 = Buffer.concat([pbUintField(2, 1000), pbUintField(3, 300), pbUintField(5, 500), pbBytesField(11, 'wal-r2')]);
    writer.prepare('UPDATE steps SET status = 3, metadata = ? WHERE idx = 3').run(Buffer.concat([pbTimestamp(1, now + 700), pbTimestamp(7, now + 2700), pbBytesField(9, usage2)]));
    const r4 = await src.poll(options, false, now + 2800);
    assert.equal(r4.sessions[0]!.samples.length, 2, 'open 步骤更新为 DONE 后必须重新读取并产出响应');

    // 验证两小时前（超过 30 分钟但在今天内）的响应保留给“今天”用量统计，同时不影响 30 分钟实时测速窗口
    const earlier = now - 2 * 3600 * 1000;
    const usageOld = Buffer.concat([pbUintField(2, 5000), pbUintField(3, 500), pbUintField(5, 10000), pbBytesField(11, 'wal-earlier')]);
    writer.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(4, 15, 3, Buffer.concat([pbTimestamp(1, earlier - 5000), pbTimestamp(7, earlier), pbBytesField(9, usageOld)]));
    const r5 = await src.poll(options, false, now + 3400);
    assert.equal(r5.sessions[0]!.samples.length, 3, '30 天内的历史响应应完整保留供今天/7天/30天统计');
    const records = r5.sessions[0]!.samples.map(s => ({ ...s, cwd: r5.sessions[0]!.cwd, session: r5.sessions[0]!.id }));
    const todaySummary = summarize(records, 'today', 'UTC', options, now + 3400);
    assert.equal(todaySummary.responses, 3);
    assert.equal(todaySummary.output, 240 + 300 + 500);
    const live30m = calculate(r5.sessions, options, now + 3400);
    assert.equal(live30m.responses, 2, '实时测速引擎仍应仅统计最近 30 分钟');
    src.dispose();
  } finally {
    try { writer?.close(); } catch { /* ignore */ }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Antigravity 修复 #86：支持顶层 buckets、空分组名推断，并在后续响应遗漏窗口时保留至重置', () => {
  const t0 = Date.parse('2026-12-10T10:00:00Z');
  const reset = t0 + 3 * 3600 * 1000;
  const parsed = parseAntigravitySummaryWindows({
    groups: [{ displayName: '   ', buckets: [{ bucketId: 'gemini-pro-5h', remainingFraction: 0.6, resetTime: new Date(reset).toISOString() }] }],
    buckets: [
      { bucketId: 'gemini-pro-5h', remainingFraction: 0.99 }, // 不应覆盖 groups 中已有的 Gemini 5h
      { bucketId: '3p-weekly', remainingFraction: 0.25, resetTime: new Date(reset + 86400000).toISOString() }
    ]
  });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.label, 'Gemini 5h');
  assert.ok(Math.abs(parsed[0]!.usedPercent - 40) < 1e-6);
  assert.equal(parsed[1]!.label, 'Claude/GPT 7d');
  assert.ok(Math.abs(parsed[1]!.usedPercent - 75) < 1e-6);

  // 第一轮有 Gemini 5h 与 Claude/GPT 7d；第二轮服务端漏掉 Gemini 5h，重置前应保留
  const round1 = mergeAntigravityQuotaWindows([], parsed, t0);
  const round2 = mergeAntigravityQuotaWindows(round1, [parsed[1]!], t0 + 60000);
  assert.equal(round2.length, 2, '重置前缺失的 Gemini 5h 应保留在原位');
  assert.equal(round2[0]!.window.label, 'Gemini 5h');
  // 跨过重置时刻后不再保留缺失窗口
  const round3 = mergeAntigravityQuotaWindows(round2, [parsed[1]!], reset + 1000);
  assert.equal(round3.length, 1);
  assert.equal(round3[0]!.window.label, 'Claude/GPT 7d');
});

test('Antigravity #90/#105：自动发现 T3 Code 与 Orca 会话目录并识别 antigravity acp 进程', async () => {
  assert.equal(isAntigravityLanguageServer('/home/u/.t3/tools/antigravity', ['acp', '--app-data-dir', 'antigravity-acp'], false), true);
  assert.equal(isAntigravityLanguageServer('/home/u/antigravity', ['--version'], false), false);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-stores-'));
  try {
    const t3Store = path.join(root, 't3home', 'userdata', 'providers', 'antigravity', 'inst-1', 'antigravity-acp');
    const orcaSlot = path.join(root, 'xdg', 'orca', 'agy-sessions', 'chat-1');
    const orcaBackup = path.join(root, 'xdg', 'orca', 'agy-sessions', 'chat-1-backup');
    const geminiSlot = path.join(root, '.gemini', 'sessions', 'slot-a');
    for (const dir of [t3Store, orcaSlot, orcaBackup, geminiSlot]) {
      await fs.mkdir(path.join(dir, 'conversations'), { recursive: true });
    }
    const found = await discoverAntigravityStores(
      root,
      { T3CODE_HOME: path.join(root, 't3home'), XDG_CONFIG_HOME: path.join(root, 'xdg') },
      'linux'
    );
    assert.ok(found.includes(t3Store), '应发现 T3 Code Antigravity 存储');
    assert.ok(found.includes(orcaSlot), '应发现 Orca agy-sessions 存储');
    assert.ok(found.includes(geminiSlot), '应发现 ~/.gemini/sessions 存储');
    assert.ok(!found.includes(orcaBackup), '不得读取 *-backup 备份目录');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Antigravity 超过 48 个对话库时不得淘汰今日会话，避免今日峰值突然回落', async (t) => {
  let DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    DatabaseSync = require('node:sqlite').DatabaseSync;
  } catch {
    t.skip('当前 Node 版本未提供 node:sqlite');
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-many-'));
  try {
    const storeDir = path.join(root, 'antigravity');
    const convDir = path.join(storeDir, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    const now = Math.floor(Date.now() / 1000) * 1000;
    // 构造 52 个对话库：第 0 个包含今日高峰（300 tok/s），其余 51 个带有更新的 mtime 且均含 -wal
    const schema = `
      CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB);
      CREATE TABLE gen_metadata(idx INTEGER, data BLOB, size INTEGER);
      CREATE TABLE executor_metadata(idx INTEGER, data BLOB);
      CREATE TABLE steps(idx INTEGER, step_type INTEGER, status INTEGER, metadata BLOB);
    `;
    const peakDb = path.join(convDir, '00000000-0000-4000-8000-000000000000.db');
    const db0 = new DatabaseSync(peakDb);
    db0.exec(schema);
    db0.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('t0', pbTimestamp(2, now - 3600 * 1000));
    const peakUsage = Buffer.concat([pbUintField(2, 1000), pbUintField(3, 900), pbUintField(5, 0), pbBytesField(11, 'peak-r1')]);
    db0.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 3, Buffer.concat([pbTimestamp(1, now - 63000), pbTimestamp(7, now - 60000), pbBytesField(9, peakUsage)]));
    db0.close();
    // 模拟 Windows NTFS 陈旧 mtime（比其余 51 个库更早）
    const staleDate = new Date(now - 2 * 3600 * 1000);
    await fs.utimes(peakDb, staleDate, staleDate);

    // 用单个空模板库复制到其余 51 个位置，保证测试在毫秒级完成
    const templateDb = path.join(root, 'template.db');
    const tpl = new DatabaseSync(templateDb);
    tpl.exec(schema);
    tpl.close();
    for (let i = 1; i <= 51; i++) {
      const hex = i.toString(16).padStart(12, '0');
      const target = path.join(convDir, `00000000-0000-4000-8000-${hex}.db`);
      await fs.copyFile(templateDb, target);
      await fs.writeFile(`${target}-wal`, '');
    }

    const src = new AntigravitySource([storeDir], false);
    const options: MonitorOptions = { home: root, scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };
    const res = await src.poll(options, true, now);
    assert.equal(res.sessions.length, 52, '52 个对话库应全部保留，不再被旧的 48 上限淘汰');
    const allRecords = res.sessions.flatMap(s => s.samples.map(x => ({ ...x, cwd: s.cwd, session: s.id })));
    const summary = summarize(allRecords, 'today', 'UTC', options, now);
    assert.equal(summary.todayPeak, 300, '今日峰值必须稳定保持 300 tok/s 而不被淘汰回落');
    src.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
