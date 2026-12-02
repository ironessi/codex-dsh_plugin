// MCP stdio smoke test for codex-plugin/server/index.mjs.
// Sends real JSON-RPC frames over stdin and prints the responses.
// Usage: node scripts\mcp-smoke.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const serverPath = path.resolve(process.argv[2] ?? 'codex-plugin/server/index.mjs');
const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, DSH_CODEX_BRIDGE_DEBUG: '1' },
});

let buffer = '';
const responses = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    responses.push(JSON.parse(line));
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => process.stderr.write('[server] ' + chunk));

const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');

const waitFor = async (id, timeoutMs = 120_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = responses.find((message) => message.id === id);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no response for id ${id}`);
};

(async () => {
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0.0.0' } } });
  const init = await waitFor(1);
  console.log('initialize:', init.result.serverInfo.name, init.result.serverInfo.version, 'tools=', init.result.capabilities.tools !== undefined);

  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const list = await waitFor(2);
  console.log('tools:', list.result.tools.map((tool) => tool.name).join(', '));

  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dsh_status', arguments: {} } });
  const status = await waitFor(3);
  console.log('dsh_status:', status.result.isError === true ? 'ERROR ' + status.result.content[0].text.slice(0, 300) : status.result.content[0].text.split('\n')[0]);

  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'dsh_run_task', arguments: { prompt: 'Reply with exactly MCP-E2E-OK and nothing else.', cwd: process.cwd(), auto_approve: true, timeout_seconds: 180, max_chars: 2000 } } });
  const run = await waitFor(4, 240_000);
  const text = run.result.content[0].text;
  console.log('dsh_run_task isError:', run.result.isError === true);
  console.log(text.split('\n').filter((line) => line.includes('DSH task') || line.includes('session:') || line.includes('MCP-E2E-OK')).join('\n'));

  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dsh_health', arguments: {} } });
  const health = await waitFor(5);
  console.log('dsh_health:', health.result.content[0].text);

  child.stdin.end();
  child.kill();
  process.exit(0);
})().catch((error) => {
  console.error('SMOKE FAILED:', error.message);
  child.kill();
  process.exit(1);
});
