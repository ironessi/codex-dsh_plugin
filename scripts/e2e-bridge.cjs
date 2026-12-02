// End-to-end probe for the dsh-codex-bridge host plugin.
// Usage: node scripts\e2e-bridge.cjs ["prompt"]
const fs = require('fs');
const os = require('os');
const path = require('path');

const info = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'codex-bridge.json'), 'utf8'));
const prompt = process.argv[2] || 'Reply with exactly the text BRIDGE-E2E-OK and nothing else. Do not call any tools.';
const body = {
  prompt,
  cwd: path.resolve(__dirname, '..'),
  title: 'bridge e2e',
  auto_approve: true,
};

const started = Date.now();
fetch(info.url + '/v1/tasks?wait=1&timeout_seconds=300', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
  .then(async (response) => {
    const text = await response.text();
    console.log('status=' + response.status + ' elapsed=' + (Math.round((Date.now() - started) / 100) / 10) + 's');
    console.log(text.slice(0, 6000));
  })
  .catch((error) => {
    console.error('ERR', error.message);
    process.exit(1);
  });
