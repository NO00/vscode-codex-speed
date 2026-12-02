import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenBitFunSource, parseOpenBitFunRecord, resolveOpenBitFunRoots } from '../../src/sources/openbitfun';
import { MonitorOptions } from '../../src/types';

test('OpenBitFun 账本记录解析、目录环境变量解析与空失败记录过滤', () => {
  const roots = resolveOpenBitFunRoots({ OPENBITFUN_USER_ROOT: '/u/obf', OPENBITFUN_HOME: '/h/obf' }, '/home/dev', 'linux');
  assert.equal(roots.ledgerRoot, path.join('/u/obf', 'data', 'token_usage', 'records'));
  assert.equal(roots.homeRoot, '/h/obf');

  const rec = parseOpenBitFunRecord({
    session_id: 'sid-1',
    turn_id: 'turn-1',
    timestamp: '2026-11-29T01:48:23.000Z',
    input_tokens: 1000,
    cached_tokens: 400,
    cache_write_tokens: 100,
    output_tokens: 200,
    effective_model_name: 'gpt-6.2-sol',
    token_details: {
      openbitfunModelRequest: {
        version: 1,
        attemptId: 'r1:attempt:1',
        attemptIndex: 1,
        roundId: 'r1',
        outcome: 'completed',
        startedAt: '2026-11-29T01:48:23.000Z',
        requestedModel: 'gpt-6.2-sol',
        usageKnown: true
      }
    }
  })!;
  assert.equal(rec.key, 'openbitfun:r1:attempt:1');
  assert.equal(rec.empty, false);
  assert.equal(rec.cachedInput, 400);
  assert.equal(rec.cacheWriteInput, 100);

  const cancelled = parseOpenBitFunRecord({
    session_id: 'sid-1',
    timestamp: '2026-11-29T01:48:25.000Z',
    input_tokens: 0,
    output_tokens: 0,
    token_details: { openbitfunModelRequest: { version: 1, attemptId: 'r1:attempt:2', outcome: 'cancelled', usageKnown: false } }
  })!;
  assert.equal(cancelled.empty, true);
});

test('OpenBitFun 结合 modelRounds 精确流计时与 currentContextUsage 兜底测速', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbitfun-src-'));
  const now = Date.parse('2026-11-29T08:00:10.000Z');
  const today = '2026-11-29';
  const options: MonitorOptions = { home: root, scanDays: 3, pollIntervalMs: 500, scope: 'all', workspaces: [], showEstimates: true };
  try {
    const ledgerRoot = path.join(root, 'user', 'data', 'token_usage', 'records');
    const attemptsDir = path.join(ledgerRoot, 'model-attempts');
    const homeRoot = path.join(root, '.openbitfun');
    const sessDir = path.join(homeRoot, 'projects', 'abc123', 'sessions', 'sid-1');
    await fs.mkdir(attemptsDir, { recursive: true });
    await fs.mkdir(path.join(sessDir, 'turns'), { recursive: true });

    const start1 = now - 5000;
    const start2 = now - 2000;
    await fs.writeFile(path.join(attemptsDir, `${today}.json`), JSON.stringify({
      version: 1,
      records: [
        {
          session_id: 'sid-1', turn_id: 't-1', timestamp: new Date(start1).toISOString(),
          input_tokens: 1000, cached_tokens: 600, cache_write_tokens: 0, output_tokens: 300,
          effective_model_name: 'gpt-6.2-astra',
          token_details: { openbitfunModelRequest: { version: 1, attemptId: 'r1:attempt:2', attemptIndex: 2, roundId: 'r1', outcome: 'completed', startedAt: new Date(start1).toISOString(), usageKnown: true } }
        },
        {
          session_id: 'sid-1', turn_id: 't-2', timestamp: new Date(start2).toISOString(),
          input_tokens: 500, cached_tokens: 100, cache_write_tokens: 0, output_tokens: 150,
          effective_model_name: 'gpt-6.2-sol',
          token_details: { openbitfunModelRequest: { version: 1, attemptId: 'r2:attempt:1', attemptIndex: 1, roundId: 'r2', outcome: 'completed', startedAt: new Date(start2).toISOString(), usageKnown: true } }
        }
      ]
    }));

    // turn-0001 提供精确 ttftMs / firstVisibleOutputMs / streamDurationMs
    await fs.writeFile(path.join(sessDir, 'turns', 'turn-0001.json'), JSON.stringify({
      schema_version: 2, turnId: 't-1', turnIndex: 1, sessionId: 'sid-1', status: 'completed',
      modelRounds: [{ id: 'r1', status: 'completed', attemptCount: 2, ttftMs: 500, firstVisibleOutputMs: 100, streamDurationMs: 2100 }]
    }));
    // metadata 的 currentContextUsage 为未写盘的 t-2 提供兜底结束时间
    await fs.writeFile(path.join(sessDir, 'metadata.json'), JSON.stringify({
      schema_version: 2, sessionId: 'sid-1', workspacePath: '/workspace/demo', lastActiveAt: now - 500,
      lastTurn: { turnId: 't-2', turnIndex: 2, status: 'completed', endTime: now - 500 },
      currentContextUsage: { turnId: 't-2', inputTokens: 500, outputTokens: 150, totalTokens: 650, timestamp: start2 + 1500, source: 'model_request' }
    }));

    const source = new OpenBitFunSource({ ledgerRoot, homeRoot });
    const res = await source.poll(options, true, now);
    assert.equal(res.sessions.length, 1);
    const sess = res.sessions[0]!;
    assert.equal(sess.cwd, '/workspace/demo');
    assert.equal(sess.samples.length, 2);
    // r1: start + 500 - 100 + 2100 = start + 2500, firstContent = start + 500
    assert.equal(sess.samples[0]!.start, start1);
    assert.equal(sess.samples[0]!.end, start1 + 2500);
    assert.equal(sess.samples[0]!.firstContent, start1 + 500);
    // r2: currentContextUsage fallback -> start2 + 1500
    assert.equal(sess.samples[1]!.start, start2);
    assert.equal(sess.samples[1]!.end, start2 + 1500);
    source.dispose();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
