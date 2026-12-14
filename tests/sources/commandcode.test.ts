import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CommandCodeParser, CommandCodeSource, isCommandCodeSessionFile, resolveCommandCodeRoot } from '../../src/sources/commandcode';
import { MonitorOptions } from '../../src/types';

test('Command Code 解析 format v3 会话、过滤复制历史、兼容工具结果起点与输入下界守恒', () => {
  assert.equal(isCommandCodeSessionFile('abc-123.jsonl'), true);
  assert.equal(isCommandCodeSessionFile('abc-123.checkpoints.jsonl'), false);
  assert.equal(isCommandCodeSessionFile('abc-123.prompts.jsonl'), false);
  assert.equal(isCommandCodeSessionFile('abc-123.jsonl.999.tmp'), false);
  assert.equal(resolveCommandCodeRoot({ HOME: '/custom/home' }, '/fallback'), path.join('/custom/home', '.commandcode', 'projects'));

  const parser = new CommandCodeParser('/virtual/cc.jsonl');
  const t0 = Date.parse('2026-12-10T12:00:00.000Z');
  parser.consume(JSON.stringify({ type: 'session', version: 3, id: 'sess-1', cwd: '/repo', timestamp: new Date(t0).toISOString() }));
  // 早于 header - 2000ms 的复制历史必须跳过
  parser.consume(JSON.stringify({
    type: 'message', id: 'copied', timestamp: new Date(t0 - 10000).toISOString(),
    model: 'gpt-6.3-astra',
    message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] },
    usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 }
  }));
  assert.equal(parser.samples.length, 0, '复制的父历史不得计入用量');

  // 用户消息带 meta.createdAt 作为请求起点
  parser.consume(JSON.stringify({
    type: 'message', id: 'u1', timestamp: new Date(t0 + 2000).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: 'hi' }], meta: { createdAt: t0 + 1000 } }
  }));
  // 助手带 tool_use 与 usage（inputTokens 小于 cacheRead + cacheWrite 时取两者之和）
  parser.consume(JSON.stringify({
    type: 'message', id: 'a1', timestamp: new Date(t0 + 4000).toISOString(),
    model: 'gpt-6.3-astra',
    message: { role: 'assistant', content: [{ type: 'tool_use', name: 'bash' }], meta: { createdAt: t0 + 3500 } },
    usage: { inputTokens: 100, outputTokens: 250, cacheReadTokens: 400, cacheWriteTokens: 50 }
  }));
  assert.equal(parser.phase, 'tools');
  assert.equal(parser.samples.length, 1);
  assert.equal(parser.samples[0]!.start, t0 + 1000);
  assert.equal(parser.samples[0]!.end, t0 + 3500);
  assert.equal(parser.samples[0]!.input, 450);
  assert.equal(parser.samples[0]!.output, 250);
  assert.equal(parser.model, 'gpt-6.3-astra');

  // 工具结果触发下一轮 generating
  parser.consume(JSON.stringify({
    type: 'message', id: 'u2', timestamp: new Date(t0 + 5000).toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }
  }));
  assert.equal(parser.phase, 'generating');
  assert.equal(parser.pendingStart, t0 + 5000);

  // 无 createdAt 的失败运行通知结束轮次
  parser.consume(JSON.stringify({
    type: 'message', id: 'u3', timestamp: new Date(t0 + 6000).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: 'aborted' }] }
  }));
  assert.equal(parser.phase, 'idle');
  assert.equal(parser.pendingStart, undefined);
});

test('Command Code 自动扫描 projects 一级子目录主文件、跳过伴生文件且缺失目录时静默跳过', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-src-'));
  const now = Date.now();
  const options: MonitorOptions = { home: root, scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };
  try {
    const missing = new CommandCodeSource(path.join(root, 'does-not-exist'));
    const empty = await missing.poll(options, true, now);
    assert.equal(empty.sessions.length, 0);
    assert.equal(empty.readErrors, 0);
    missing.dispose();

    const projects = path.join(root, '.commandcode', 'projects');
    const projDir = path.join(projects, 'my-repo');
    const hiddenDir = path.join(projects, '.hidden');
    await fs.mkdir(projDir, { recursive: true });
    await fs.mkdir(hiddenDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 's-live', cwd: '/my-repo', timestamp: new Date(now - 5000).toISOString() }),
      JSON.stringify({ type: 'message', id: 'u1', timestamp: new Date(now - 3000).toISOString(), message: { role: 'user', content: [], meta: { createdAt: now - 3000 } } }),
      JSON.stringify({ type: 'message', id: 'a1', timestamp: new Date(now - 1000).toISOString(), model: 'gpt-6.3-astra', message: { role: 'assistant', content: [] }, usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 } })
    ].join('\n') + '\n';
    await fs.writeFile(path.join(projDir, 'session-uuid.jsonl'), lines);
    await fs.writeFile(path.join(projDir, 'session-uuid.checkpoints.jsonl'), lines);
    await fs.writeFile(path.join(hiddenDir, 'ignored.jsonl'), lines);

    const src = new CommandCodeSource(projects);
    const res = await src.poll(options, true, now);
    assert.equal(res.sessions.length, 1, '仅应读取非隐藏目录下的主会话 .jsonl');
    assert.equal(res.sessions[0]!.source, 'commandcode');
    assert.equal(res.sessions[0]!.samples[0]!.output, 200);
    src.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
