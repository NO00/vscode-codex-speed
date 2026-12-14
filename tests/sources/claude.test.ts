import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCodeSource, ClaudeParser, parseClaudeUsageCache } from '../../src/sources/claude';
import { calculate } from '../../src/engine';
import { MonitorOptions } from '../../src/types';

test('Claude Code 修复 #61/#67：API 重试期间暂停估算，合成错误行立即结束轮次', () => {
  const parser = new ClaudeParser('/virtual/claude.jsonl');
  const t0 = Date.parse('2026-11-28T10:00:00.000Z');
  // 先完成一条正常响应建立参考速率
  parser.consume(JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'api-request', sessionId: 'c1', cwd: '/proj' }));
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 2000).toISOString(), type: 'assistant', sessionId: 'c1', cwd: '/proj',
    message: { id: 'm1', model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 200 } }
  }));
  assert.equal(parser.phase, 'idle');
  assert.equal(parser.samples[0]!.input, 550);

  // 新请求发起后遭遇 system api_error 重试等待
  parser.consume(JSON.stringify({ timestamp: new Date(t0 + 3000).toISOString(), type: 'user', sessionId: 'c1', message: { content: 'next' } }));
  assert.equal(parser.phase, 'generating');
  assert.equal(parser.pendingStart, t0 + 3000);

  parser.consume(JSON.stringify({ timestamp: new Date(t0 + 4000).toISOString(), type: 'system', subtype: 'api_error', sessionId: 'c1' }));
  assert.equal(parser.phase, 'generating');
  assert.equal(parser.pendingStart, undefined, '等待重试期间不应继续估算速度');
  const retrySnap = calculate([parser], { scope: 'all', workspaces: [], showEstimates: true }, t0 + 8000);
  assert.equal(retrySnap.estimatedRate, 0);

  // 最终放弃并写入 synthetic isApiErrorMessage 行
  parser.consume(JSON.stringify({ timestamp: new Date(t0 + 9000).toISOString(), type: 'assistant', isApiErrorMessage: true, sessionId: 'c1', message: { model: '<synthetic>' } }));
  assert.equal(parser.phase, 'idle');
  assert.equal(parser.samples.length, 1, 'synthetic 错误行不应计为响应');
});

test('Claude Code 修复 #79：已完成请求收到更早的重放快照时不会重新进入生成中', () => {
  const parser = new ClaudeParser('/virtual/claude.jsonl');
  const t0 = Date.parse('2026-11-28T10:00:00.000Z');
  parser.consume(JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'api-request', sessionId: 'c1' }));
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 2000).toISOString(), type: 'assistant', sessionId: 'c1',
    message: { id: 'msg-done', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 150 } }
  }));
  assert.equal(parser.phase, 'idle');

  // 延迟重放该消息的较早中间片段（stop_reason 为 null 且时间戳 <= end）
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 1500).toISOString(), type: 'assistant', sessionId: 'c1',
    message: { id: 'msg-done', model: 'claude-sonnet-5-5', stop_reason: null, usage: { input_tokens: 200, output_tokens: 80 } }
  }));
  assert.equal(parser.phase, 'idle', '旧快照重放不得重开已完成请求');
  assert.equal(parser.samples[0]!.output, 150, '保留最大输出计数');
});

test('Claude Code 修复 #101：中断或错误结束轮次后，旧分片重放合并用量但不重开生成状态', () => {
  const parser = new ClaudeParser('/virtual/claude-101.jsonl');
  const t0 = Date.parse('2026-12-10T10:00:00.000Z');
  parser.consume(JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'user', sessionId: 'c101', message: { content: 'hi' } }));
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 2000).toISOString(), type: 'assistant', sessionId: 'c101',
    message: { id: 'msg-cut', model: 'claude-sonnet-5-5', stop_reason: null, usage: { input_tokens: 100, output_tokens: 40 } }
  }));
  assert.equal(parser.phase, 'generating');
  // 用户中断结束轮次（消息没有 stop_reason）
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 3000).toISOString(), type: 'user', sessionId: 'c101',
    message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] }
  }));
  assert.equal(parser.phase, 'idle');
  // 重放该被中断消息的更早分片：应合并用量但保持 idle
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 1800).toISOString(), type: 'assistant', sessionId: 'c101',
    message: { id: 'msg-cut', model: 'claude-sonnet-5-5', stop_reason: null, usage: { input_tokens: 120, output_tokens: 60 } }
  }));
  assert.equal(parser.phase, 'idle', '被中断轮次的旧分片重放不得重开生成状态');
  assert.equal(parser.samples[0]!.output, 60, '重放分片的更大用量仍应合并');
  // 中断后的新请求仍能正常进入生成中
  parser.consume(JSON.stringify({ timestamp: new Date(t0 + 5000).toISOString(), type: 'user', sessionId: 'c101', message: { content: 'next' } }));
  assert.equal(parser.phase, 'generating');
  assert.equal(parser.pendingStart, t0 + 5000);
});

test('Claude Code 未完成流式响应（final=false）走估算通道，且不同来源第三级回退不混池', () => {
  const parser = new ClaudeParser('/virtual/claude-stream.jsonl');
  const t0 = Date.parse('2026-11-28T10:00:00.000Z');
  // 完成一条 100 tok/s 参考响应
  parser.consume(JSON.stringify({ timestamp: new Date(t0).toISOString(), type: 'api-request', sessionId: 'cs1' }));
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 2000).toISOString(), type: 'assistant', sessionId: 'cs1',
    message: { id: 'done-1', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 200 } }
  }));
  // 新请求流式中间行（stop_reason: null，仅落盘 4 个 token）
  parser.consume(JSON.stringify({ timestamp: new Date(t0 + 5000).toISOString(), type: 'api-request', sessionId: 'cs1' }));
  parser.consume(JSON.stringify({
    timestamp: new Date(t0 + 8000).toISOString(), type: 'assistant', sessionId: 'cs1',
    message: { id: 'stream-2', model: 'claude-sonnet-5-5', stop_reason: null, usage: { input_tokens: 100, output_tokens: 4 } }
  }));
  const snap = calculate([parser], { scope: 'all', workspaces: [], showEstimates: true }, t0 + 8000);
  assert.equal(snap.kind, 'estimated', '未完成流式行不得当作实测响应拉低速度');
  assert.ok(Math.abs(snap.rate - 100) < 0.1, `应按参考速率估算 ~100 tok/s，实际 ${snap.rate}`);

  // 另一个无历史记录的新来源会话不应借用 Claude 的第三级来源参考
  const freshCodex = {
    source: 'codex' as const, file: '/v/c', id: 'codex-1', cwd: '/p', model: 'brand-new-model',
    phase: 'generating' as const, pendingStart: t0 + 5000, lastEvent: t0 + 7000, samples: []
  };
  const cross = calculate([parser, freshCodex], { scope: 'all', workspaces: [], showEstimates: true }, t0 + 8000);
  assert.ok(Math.abs(cross.rate - 100) < 0.1, '不同来源之间不得在第三级回退混池借速');
});

test('Claude Code 本地用量缓存解析单模型周额度（如 Fable 7d）并拒绝跨账号缓存', async () => {
  const validJson = JSON.stringify({
    oauthAccount: { accountUuid: 'acct-1' },
    cachedUsageUtilization: {
      accountUuid: 'acct-1',
      fetchedAtMs: Date.parse('2026-11-28T09:00:00.000Z'),
      utilization: {
        five_hour: { utilization: 42, resets_at: '2026-11-28T12:00:00Z' },
        seven_day: { utilization: 65, resets_at: '2026-12-03T00:00:00Z' },
        limits: [{ kind: 'weekly_scoped', percent: 81, resets_at: '2026-12-03T00:00:00Z', scope: { model: { display_name: 'Fable' } } }],
        seven_day_sonnet: { utilization: 20, resets_at: '2026-12-03T00:00:00Z' }
      }
    }
  });
  const ok = parseClaudeUsageCache(validJson);
  assert.equal(ok.parsed, true);
  assert.equal(ok.quota!.windows.length, 4);
  assert.equal(ok.quota!.windows[2]!.label, 'Fable 7d');
  assert.equal(ok.quota!.windows[2]!.usedPercent, 81);
  assert.equal(ok.quota!.windows[3]!.label, 'Sonnet 7d');

  // 跨账号缓存必须丢弃
  const mismatch = parseClaudeUsageCache(JSON.stringify({
    oauthAccount: { accountUuid: 'acct-2' },
    cachedUsageUtilization: { accountUuid: 'acct-1', fetchedAtMs: Date.parse('2026-11-28T09:00:00.000Z'), utilization: { five_hour: { utilization: 99 } } }
  }));
  assert.equal(mismatch.quota, undefined);

  // 文件临时损坏（并发重写）时保留上次有效缓存
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-src-'));
  const now = Date.parse('2026-11-28T09:05:00.000Z');
  const options: MonitorOptions = { home: root, scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };
  try {
    const configFile = path.join(root, '.claude.json');
    await fs.writeFile(configFile, validJson);
    const src = new ClaudeCodeSource({ projectsDir: path.join(root, 'projects'), configFile });
    const r1 = await src.poll(options, true, now);
    assert.equal(r1.quota!.windows[0]!.usedPercent, 42);
    await fs.writeFile(configFile, '{truncated json');
    const r2 = await src.poll(options, true, now + 6000);
    assert.equal(r2.quota!.windows[0]!.usedPercent, 42, '临时解析失败应保留上一次有效额度');
    src.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
