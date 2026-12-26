import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const black = { type: 'SOLID', blendMode: 'NORMAL', color: { r: 0, g: 0, b: 0, a: 1 } };
const box = (id: string, y: number, children: object[] = []) => ({
  id,
  name: `Box ${id}`,
  type: 'FRAME',
  absoluteBoundingBox: { x: 0, y, width: 100, height: 40 },
  cornerRadius: 8,
  fills: [black],
  children,
});
const snapshot = {
  fileKey: 'key',
  nodeId: '1:1',
  lastModified: '2026-01-01T00:00:00Z',
  document: { ...box('1:1', 0, [box('1:2', 10), box('1:3', 60)]), cornerRadius: 0 },
};

interface ToolResult {
  isError?: boolean;
  content: { text: string }[];
}

describe('mcp', () => {
  let dir: string;
  let path: string;
  let server: ChildProcessWithoutNullStreams;
  let lines: AsyncIterator<string>;
  let nextId = 1;

  const send = (message: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  async function request<T>(method: string, params: object): Promise<T> {
    const id = nextId++;
    send({ id, method, params });
    const { value } = (await lines.next()) as { value: string };
    const response = JSON.parse(value) as { id: number; result: T };
    assert.equal(response.id, id, value);
    return response.result;
  }
  const call = (name: string, args: object) => request<ToolResult>('tools/call', { name, arguments: args });
  const checkPage = async (style: string, id = '1:2') => {
    const html = `<!doctype html><style>*{margin:0}div{position:absolute;width:100px;height:40px;background:#000}</style>
      <div data-figma-id="1:1"><div data-figma-id="${id}" style="top:10px;border-radius:8px;${style}"></div></div>`;
    const { content } = await call('check', { url: `data:text/html,${encodeURIComponent(html)}`, snapshot: path });
    return JSON.parse(content[0]!.text);
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pxlint-'));
    path = join(dir, 'design.json');
    await writeFile(path, JSON.stringify(snapshot));
    const { FIGMA_TOKEN, ...env } = process.env;
    server = spawn(process.execPath, [fileURLToPath(new URL('./cli.ts', import.meta.url)), 'mcp'], { cwd: dir, env });
    lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    send({ method: 'notifications/initialized' });
  });
  after(async () => {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.stdin.end();
    assert.equal(await exited, 0);
    await rm(dir, { recursive: true });
  });

  it('spec과 check 도구를 알려주고 시안 수치를 돌려준다', async () => {
    const { tools } = await request<{ tools: { name: string }[] }>('tools/list', {});
    assert.deepEqual(tools.map(({ name }) => name), ['pull', 'design_script', 'save_design', 'spec', 'check']);
    assert.match((await call('spec', { snapshot: path })).content[0]!.text, /`1:2`/);
  });

  it('토큰이 없으면 어디에 넣을지 알려준다', async () => {
    const { isError, content } = await call('pull', { url: 'https://www.figma.com/design/AbC1/Name?node-id=1-2' });
    assert.equal(isError, true);
    assert.match(content[0]!.text, /\.env.*FIGMA_TOKEN/);
  });

  it('시안을 읽을 코드와 다음에 할 일을 알려준다', async () => {
    const { content } = await call('design_script', { url: 'https://www.figma.com/design/AbC1/Name?node-id=1-2' });
    assert.match(content[0]!.text, /fileKey AbC1.*\n.*nodeId 1:2.*\n.*save_design[^]*getNodeByIdAsync\("1:2"\)/);
    const empty = await call('save_design', { url: 'https://www.figma.com/design/AbC1/Name?node-id=1-2' });
    assert.equal(empty.isError, true);
  });

  it('고칠 CSS를 셀렉터와 함께 순서대로 알려주고, 고치면 실패가 없어진다', async () => {
    const broken = await checkPage('width:104px;background:#010000;border-top-left-radius:6px');
    const selector = '[data-figma-id~="1:2"]';
    const layer = 'Box 1:2 (1:2)';
    assert.equal(broken.status, 'fail');
    assert.deepEqual(broken.fixes, [
      { layer, selector, css: 'border-top-left-radius', expected: '8px', actual: '6px' },
      { layer, selector, css: 'background-color', expected: '#000000', actual: '#010000' },
      { layer, selector, css: 'width', expected: '100px', actual: '104px' },
    ]);
    const fixed = await checkPage('');
    assert.deepEqual([fixed.status, fixed.fixes], ['review', []]);
  });

  it('연결하지 않은 레이어를 실패가 없어도 알려준다', async () => {
    assert.deepEqual((await checkPage('')).unmapped, ['Box 1:3 (1:3)']);
    assert.deepEqual((await checkPage('top:200px', '9:9')).unmapped, ['Box 1:2 (1:2)', 'Box 1:3 (1:3)']);
  });

  it('자동으로 연결한 요소의 고칠 값에는 표시를 붙인다', async () => {
    const { fixes } = await checkPage('background:#010000', '9:9');
    assert.deepEqual(fixes, [
      { layer: 'Box 1:2 (1:2)', selector: 'body > div:nth-child(1) > div:nth-child(1)', autoLinked: true, css: 'background-color', expected: '#000000', actual: '#010000' },
    ]);
  });

  it('실패한 호출의 이유를 AI가 읽을 수 있게 돌려주고 서버는 계속 동작한다', async () => {
    const missing = await call('spec', { snapshot: join(dir, 'none.json') });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0]!.text, /none\.json/);
    const invalid = await call('check', { url: 'localhost', snapshot: 3 });
    assert.equal(invalid.isError, true);
    assert.equal((await checkPage('')).status, 'review');
  });
});
