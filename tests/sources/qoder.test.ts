import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QoderCliParser, QoderCliSource, resolveQoderRoots } from '../../src/sources/qoder';
import { sampleRate } from '../../src/engine';
import { MonitorOptions } from '../../src/types';

test('Qoder CLI 修复 #73：多行拆分调用中首行无 usage 时保留起点，后续带 usage 行正常测速', () => {
  const parser = new QoderCliParser('/virtual/qoder.jsonl');
  const t0 = Date.parse('2026-11-28T08:00:00.000Z');
  parser.consume(JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'user', sessionId: 'q1', cwd: '/proj', message: { content: 'hi' } }));
  assert.equal(parser.pendingStart, t0);

  // Qoder 桌面 App 0.5.13 拆分写入：第 1 行携带相同 message.id 但没有 usage
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 600).toISOString(), type: 'assistant', sessionId: 'q1', cwd: '/proj',
    message: { id: 'split-msg-1', model: 'auto', stop_reason: null, content: [{ type: 'thinking', thinking: '...' }] }
  }));
  assert.equal(parser.samples.length, 0);

  // 第 2 行携带同一 message.id 且包含实际 usage（input_tokens 已含 cache_read_input_tokens）
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 2000).toISOString(), type: 'assistant', sessionId: 'q1', cwd: '/proj',
    message: {
      id: 'split-msg-1', model: 'auto', stop_reason: 'end_turn',
      usage: { input_tokens: 20341, cache_read_input_tokens: 20096, cache_creation_input_tokens: 0, output_tokens: 200 }
    }
  }));
  assert.equal(parser.phase, 'idle');
  assert.equal(parser.samples.length, 1);
  const s = parser.samples[0]!;
  assert.equal(s.start, t0, '必须恢复首行无 usage 前记录的请求起点');
  assert.equal(s.end, t0 + 2000);
  assert.equal(s.input, 20341, 'Qoder input_tokens 已包含缓存时不重复相加');
  assert.equal(s.cachedInput, 20096);
  assert.equal(sampleRate(s), 100);
});

test('Qoder CLI 支持国际版与国内版目录自动发现并在缺失时静默跳过', async () => {
  const roots = resolveQoderRoots({ QODER_CONFIG_DIR: '/a/.qoder', QODERCN_CONFIG_DIR: '/b/.qoder-cn' }, '/home/dev');
  assert.deepEqual(roots, [path.normalize('/a/.qoder'), path.normalize('/b/.qoder-cn')]);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-src-'));
  const now = Date.now();
  const options: MonitorOptions = { home: root, scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };
  try {
    const cnDir = path.join(root, '.qoder-cn', 'projects', 'proj-cn');
    await fs.mkdir(cnDir, { recursive: true });
    await fs.writeFile(path.join(cnDir, 'sess-cn.jsonl'), [
      JSON.stringify({ timestamp: new Date(now - 2500).toISOString(), type: 'user', sessionId: 'cn-1', cwd: '/cn-proj', message: { content: 'go' } }),
      JSON.stringify({ timestamp: new Date(now - 1500).toISOString(), type: 'assistant', sessionId: 'cn-1', message: { id: 'm-cn', model: 'gpt-6.2-sol', stop_reason: null } }),
      JSON.stringify({ timestamp: new Date(now - 500).toISOString(), type: 'assistant', sessionId: 'cn-1', message: { id: 'm-cn', model: 'gpt-6.2-sol', stop_reason: 'end_turn', usage: { input_tokens: 300, output_tokens: 120 } } })
    ].join('\n') + '\n');

    const src = new QoderCliSource([path.join(root, '.qoder-missing'), path.join(root, '.qoder-cn')]);
    const res = await src.poll(options, true, now);
    assert.equal(res.readErrors, 0);
    assert.equal(res.sessions.length, 1);
    assert.equal(res.sessions[0]!.samples[0]!.output, 120);
    assert.equal(res.sessions[0]!.samples[0]!.start, now - 2500);
    src.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
