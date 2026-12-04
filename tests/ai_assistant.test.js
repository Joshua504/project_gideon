const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  AssistantSession,
  normalizeBaseUrl,
  listModels,
  parseFallbackToolCalls,
  formatActionPreview,
  executeSystemTool,
} = require('../ai_assistant');

async function runTests() {
  const results = [];

  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`PASS: ${name}`);
    } catch (err) {
      results.push({ name, ok: false, error: err });
      console.error(`FAIL: ${name}\n  ${err && err.stack ? err.stack : err}`);
    }
  }

  await test('normalizeBaseUrl handles trailing slashes and invalid URLs', async () => {
    assert.strictEqual(normalizeBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
    assert.strictEqual(normalizeBaseUrl('https://ollama.local:8443///'), 'https://ollama.local:8443');
    assert.strictEqual(normalizeBaseUrl('not-a-url'), 'http://127.0.0.1:11434');
  });

  await test('parseFallbackToolCalls parses fenced JSON and <tool_call> tags', async () => {
    const fenced = 'Sure!\n```json\n{"tool": "read_file", "arguments": {"path": "README.md"}}\n```';
    const calls1 = parseFallbackToolCalls(fenced);
    assert.strictEqual(calls1.length, 1);
    assert.strictEqual(calls1[0].name, 'read_file');
    assert.deepStrictEqual(calls1[0].arguments, { path: 'README.md' });

    const tagged = '<tool_call>{"name": "run_command", "arguments": {"command": "ls"}}</tool_call>';
    const calls2 = parseFallbackToolCalls(tagged);
    assert.strictEqual(calls2.length, 1);
    assert.strictEqual(calls2[0].name, 'run_command');
    assert.deepStrictEqual(calls2[0].arguments, { command: 'ls' });
  });

  await test('formatActionPreview sets risk levels and clear previews', async () => {
    const cmdPrev = formatActionPreview('run_command', { command: 'echo hi' }, '/tmp');
    assert.strictEqual(cmdPrev.risk, 'high');
    assert.strictEqual(cmdPrev.category, 'system');
    assert.ok(cmdPrev.detail.includes('echo hi'));

    const timerPrev = formatActionPreview('control_timer', { action: 'start', minutes: 25 });
    assert.strictEqual(timerPrev.risk, 'low');
    assert.strictEqual(timerPrev.category, 'mascot');
  });

  await test('executeSystemTool writes, reads, edits, lists, and runs commands', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mascot-ai-test-'));
    try {
      const writeRes = await executeSystemTool('write_file', {
        path: 'hello.txt',
        content: 'line1\nline2\n',
      }, tmpDir);
      assert.strictEqual(writeRes.ok, true);

      const editRes = await executeSystemTool('edit_file', {
        path: 'hello.txt',
        target: 'line2',
        replacement: 'line2-edited',
      }, tmpDir);
      assert.strictEqual(editRes.ok, true);

      const readRes = await executeSystemTool('read_file', { path: 'hello.txt' }, tmpDir);
      assert.strictEqual(readRes.ok, true);
      assert.ok(readRes.content.includes('line2-edited'));

      const listRes = await executeSystemTool('list_directory', { path: '.' }, tmpDir);
      assert.strictEqual(listRes.ok, true);
      assert.ok(listRes.entries.some((e) => e.name === 'hello.txt' && e.type === 'file'));

      const cmdRes = await executeSystemTool('run_command', { command: 'echo ok-test' }, tmpDir);
      assert.strictEqual(cmdRes.ok, true);
      assert.strictEqual(cmdRes.stdout.trim(), 'ok-test');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('AssistantSession native tool-calling enforces approval and completes task', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mascot-ollama-mock-'));
    let turn = 0;

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/tags') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }));
          return;
        }
        if (req.url === '/api/chat') {
          turn += 1;
          const reqBody = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (turn === 1) {
            assert.ok(Array.isArray(reqBody.tools) && reqBody.tools.length > 0);
            res.end(JSON.stringify({
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tc1',
                    function: {
                      name: 'write_file',
                      arguments: { path: 'task.txt', content: 'done!' },
                    },
                  },
                ],
              },
            }));
            return;
          }
          // Turn 2: verify tool output was appended
          const lastMsg = reqBody.messages[reqBody.messages.length - 1];
          assert.strictEqual(lastMsg.role, 'tool');
          assert.ok(lastMsg.content.includes('"ok":true'));
          res.end(JSON.stringify({
            message: {
              role: 'assistant',
              content: 'Created task.txt for you!',
            },
          }));
        }
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const modelsRes = await listModels(baseUrl);
      assert.strictEqual(modelsRes.ok, true);
      assert.deepStrictEqual(modelsRes.models, ['qwen2.5:7b']);

      const session = new AssistantSession();
      const approvals = [];
      const result = await session.runTask({
        userText: 'Create task.txt with done!',
        ollamaUrl: baseUrl,
        model: 'qwen2.5:7b',
        workingDir: tmpDir,
        requestApproval: async (preview) => {
          approvals.push(preview);
          return true;
        },
      });

      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.reply, 'Created task.txt for you!');
      assert.strictEqual(approvals.length, 1);
      assert.strictEqual(approvals[0].toolName, 'write_file');
      assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'task.txt'), 'utf-8'), 'done!');
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('AssistantSession blocks execution when user denies approval & falls back if tools unsupported', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mascot-ollama-deny-'));
    let chatCalls = 0;

    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        chatCalls += 1;
        const reqBody = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

        if (chatCalls === 1 && reqBody.tools) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'registry.ollama.ai/library/gemma2:9b does not support tools' }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (chatCalls === 2) {
          res.end(JSON.stringify({
            message: {
              role: 'assistant',
              content: '```json\n{"tool": "write_file", "arguments": {"path": "blocked.txt", "content": "nope"}}\n```',
            },
          }));
          return;
        }

        const lastMsg = reqBody.messages[reqBody.messages.length - 1];
        assert.ok(lastMsg.content.includes('"denied_by_user":true'));
        res.end(JSON.stringify({
          message: {
            role: 'assistant',
            content: 'Okay, I skipped writing blocked.txt since you denied it.',
          },
        }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const session = new AssistantSession();
      const result = await session.runTask({
        userText: 'Write blocked.txt',
        ollamaUrl: `http://127.0.0.1:${port}`,
        model: 'gemma2:9b',
        workingDir: tmpDir,
        requestApproval: async () => false,
      });

      assert.strictEqual(result.ok, true);
      assert.ok(result.reply.includes('skipped writing blocked.txt'));
      assert.strictEqual(fs.existsSync(path.join(tmpDir, 'blocked.txt')), false);
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

runTests();
