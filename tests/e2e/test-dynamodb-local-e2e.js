// DynamoDB Local's container ends with the process that started it, even a killed one.
// Skips entirely when Docker is unavailable.

import test from 'tape-six';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const HELPER = new URL('../helpers/dynamodb-local.js', import.meta.url).href;

const owner = async helper => {
  // a killed test run closes this pipe
  process.stdin.on('end', () => process.exit()).resume();
  const {startDynamoDBLocal} = await import(helper);
  console.log(JSON.stringify(await startDynamoDBLocal()));
};

test('a killed process leaves no container', async t => {
  const child = spawn(process.execPath, ['-e', `(${owner})(${JSON.stringify(HELPER)})`], {stdio: ['pipe', 'pipe', 'inherit']});
  const [line] = await once(child.stdout, 'data'),
    local = JSON.parse(line);
  if (local.skip) {
    child.stdin.end();
    t.comment('SKIP: ' + local.reason);
    return;
  }
  child.kill('SIGKILL');
  // returns once the container stops, and fails when it is already removed
  await execFileAsync('docker', ['wait', local.name], {timeout: 10_000}).catch(() => {});
  const {stdout} = await execFileAsync('docker', ['ps', '-q', '--filter', `name=${local.name}`]);
  if (stdout) await execFileAsync('docker', ['rm', '-f', local.name]);
  t.equal(stdout, '', 'the container is gone');
});
