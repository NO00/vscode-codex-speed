import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodeBuddyParser, CodeBuddySource, resolveCodeBuddyModel } from '../../src/sources/codebuddy';
import { CodexMonitor } from '../../src/monitor';
import { MonitorOptions } from '../../src/types';

test('CodeBuddy Code 解析 2.184+ rawUsage.model_calls 精确耗时与首 token 延迟并去重', () => {
  const parser = new CodeBuddyParser('/virtual/session.jsonl');
  const t0 = Date.parse('2026-11-29T08:00:00.000Z');
  parser.consume(JSON.stringify({ timestamp: t0, type: 'message', role: 'user', sessionId: 's1', cwd: '/proj' }));
  assert.equal(parser.phase, 'generating');
  assert.equal(parser.pendingStart, t0);

  // 含 model_calls 精确 duration_ms 与 time_to_first_token_ms（首条失败重试，末条成功）
  const t1 = t0 + 5000;
  parser.consume(JSON.stringify({
    timestamp: t1,
    type: 'message',
    role: 'assistant',
    id: 'row-1',
    sessionId: 's1',
    cwd: '/proj',
    providerData: {
      messageId: 'msg-1',
      model: 'custom:gpt-6.2-sol',
      usage: { inputTokens: 1200, outputTokens: 200, inputTokensDetails: [{ cached_tokens: 400 }] },
      rawUsage: {
        prompt_tokens: 1200,
        completion_tokens: 200,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 100,
        model_calls: [
          { attempt_no: 1, duration_ms: 800, result: 'failed' },
          { attempt_no: 2, duration_ms: 2000, time_to_first_token_ms: 350, result: 'success' }
        ]
      }
    }
  }));
  assert.equal(parser.phase, 'idle');
  assert.equal(parser.samples.length, 1);
  const s = parser.samples[0]!;
  assert.equal(s.model, 'gpt-6.2-sol');
  assert.equal(s.start, t1 - 2000);
  assert.equal(s.end, t1);
  assert.equal(s.firstContent, t1 - 2000 + 350);
  assert.equal(s.input, 1200);
  assert.equal(s.cachedInput, 400);
  assert.equal(s.cacheWriteInput, 100);
  assert.equal(s.output, 200);
  assert.equal(resolveCodeBuddyModel('custom-local: my-model ', 'auto'), 'my-model');
});

test('CodeBuddy Code 扫描 projects 与 subagents 目录并在缺失时静默跳过', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-src-'));
  const now = Date.now();
  const options: MonitorOptions = { home: path.join(root, 'missing-codex'), scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };
  try {
    const emptySrc = new CodeBuddySource(path.join(root, 'does-not-exist'));
    const emptyRes = await emptySrc.poll(options, true, now);
    assert.equal(emptyRes.sessions.length, 0);
    assert.equal(emptyRes.readErrors, 0);

    const cbRoot = path.join(root, '.codebuddy');
    const mainFile = path.join(cbRoot, 'projects', 'proj-a', 'sess-1.jsonl');
    const subFile = path.join(cbRoot, 'projects', 'proj-a', 'sess-1', 'subagents', 'agent-sub1.jsonl');
    await fs.mkdir(path.dirname(subFile), { recursive: true });
    await fs.writeFile(mainFile, [
      JSON.stringify({ timestamp: now - 3000, type: 'message', role: 'user', sessionId: 'sess-1', cwd: '/proj' }),
      JSON.stringify({ timestamp: now - 1000, type: 'message', role: 'assistant', id: 'm1', sessionId: 'sess-1', cwd: '/proj',
        providerData: { messageId: 'cb-1', model: 'gpt-6.2-sol', rawUsage: { prompt_tokens: 500, completion_tokens: 100, model_calls: [{ duration_ms: 2000, time_to_first_token_ms: 300 }] } } })
    ].join('\n') + '\n');
    await fs.writeFile(subFile, [
      JSON.stringify({ timestamp: now - 2000, type: 'message', role: 'user', sessionId: 'agent-sub1', cwd: '/proj' }),
      JSON.stringify({ timestamp: now - 500, type: 'function_call', id: 'f1', callId: 'c1', sessionId: 'agent-sub1', cwd: '/proj',
        providerData: { messageId: 'cb-sub-1', model: 'gpt-6.2-sol', usage: { inputTokens: 200, outputTokens: 60 } } })
    ].join('\n') + '\n');

    // 即使 Codex 目录不存在，只要 CodeBuddy 有会话，CodexMonitor 不应报错。
    const monitor = new CodexMonitor(options, () => {}, () => now, undefined, [new CodeBuddySource(cbRoot)]);
    const state = await monitor.tick(true);
    assert.equal(state.error, false);
    assert.equal(state.snapshot.sessions, 2);
    assert.ok(state.snapshot.rate > 0);
    monitor.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
