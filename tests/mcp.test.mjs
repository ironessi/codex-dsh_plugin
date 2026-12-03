// Offline protocol tests for the Codex-side MCP server.
//
// These tests never touch a real DSH instance: the server is spawned with an isolated
// HOME and a discovery file that does not exist, so `dsh_health` must fail gracefully
// while `initialize` / `tools/list` still work. No network access is required.
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(repoRoot, 'codex-plugin', 'server', 'index.mjs');

class McpClient {
  constructor(child) {
    this.child = child;
    this.messages = [];
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (line === '') continue;
        const message = JSON.parse(line);
        this.messages.push(message);
        const waiter = this.pending.get(message.id);
        if (waiter !== undefined) {
          this.pending.delete(message.id);
          waiter(message);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    this.child.stdin.write(JSON.stringify(payload) + '\n');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timed out waiting for ${method}`));
      }, 10_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }
}

function startServer() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-test-'));
  const child = spawn(process.execPath, [serverPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      DSH_CODEX_BRIDGE_URL: '',
      DSH_CODEX_BRIDGE_TOKEN: '',
      DSH_CODEX_BRIDGE_FILE: path.join(home, 'missing.json'),
      DSH_CODEX_BRIDGE_DEBUG: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { child, client: new McpClient(child), home };
}

async function withServer(fn) {
  const { child, client, home } = startServer();
  try {
    return await fn(client);
  } finally {
    child.stdin.end();
    child.kill();
    rmSync(home, { recursive: true, force: true });
  }
}

test('initialize advertises the server and tool capability', async () => {
  await withServer(async (client) => {
    const response = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0.0.0' },
    });
    assert.equal(response.result.serverInfo.name, 'dsh-codex-bridge');
    assert.ok(response.result.capabilities.tools);
    assert.equal(typeof response.result.instructions, 'string');
    assert.ok(response.result.instructions.length > 20);
  });
});

test('tools/list exposes the full DSH tool set with schemas', async () => {
  const expected = [
    'dsh_run_task',
    'dsh_send_task',
    'dsh_task',
    'dsh_task_list',
    'dsh_continue_task',
    'dsh_cancel_task',
    'dsh_sessions',
    'dsh_session',
    'dsh_session_events',
    'dsh_cancel_session',
    'dsh_watch',
    'dsh_jobs',
    'dsh_job',
    'dsh_job_cancel',
    'dsh_status',
    'dsh_health',
  ];
  await withServer(async (client) => {
    const response = await client.request('tools/list');
    const names = response.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [...expected].sort());
    for (const tool of response.result.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 10);
      assert.equal(tool.inputSchema.type, 'object');
    }
  });
});

test('dsh_health fails with guidance when no bridge is discoverable', async () => {
  await withServer(async (client) => {
    const response = await client.request('tools/call', { name: 'dsh_health', arguments: {} });
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /discovery file/);
  });
});

test('dsh_session requires a session id before touching the bridge', async () => {
  await withServer(async (client) => {
    const response = await client.request('tools/call', { name: 'dsh_session', arguments: {} });
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /session_id/);
  });
});

test('dsh_watch rejects an unknown action with the supported list', async () => {
  await withServer(async (client) => {
    const response = await client.request('tools/call', {
      name: 'dsh_watch',
      arguments: { action: 'explode' },
    });
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /add \| list \| status \| remove/);
  });
});

test('dsh_job requires a job id before touching the bridge', async () => {
  await withServer(async (client) => {
    const response = await client.request('tools/call', { name: 'dsh_job', arguments: {} });
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /job_id/);
  });
});

test('unknown tools and methods return protocol errors instead of crashing', async () => {
  await withServer(async (client) => {
    const tool = await client.request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(tool.result.isError, true);
    assert.match(tool.result.content[0].text, /unknown tool/i);

    const method = await client.request('does/not/exist');
    assert.equal(method.error.code, -32601);
  });
});
