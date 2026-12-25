import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { pull, writeSpecs } from './snapshot.ts';

const LINK = 'https://www.figma.com/design/AbC1/Name?node-id=1-2';
const white = { type: 'SOLID', blendMode: 'NORMAL', color: { r: 1, g: 1, b: 1, a: 1 } };
const ink = { type: 'SOLID', blendMode: 'NORMAL', color: { r: 0, g: 0, b: 0, a: 0.5 } };

const document = {
  id: '1:2',
  name: 'Card',
  type: 'FRAME',
  absoluteBoundingBox: { x: 100, y: 100, width: 320, height: 120 },
  layoutMode: 'VERTICAL',
  layoutSizingHorizontal: 'FIXED',
  layoutSizingVertical: 'HUG',
  itemSpacing: 8,
  paddingTop: 16,
  paddingLeft: 24,
  fills: [white],
  children: [
    {
      id: '1:3',
      name: 'Title\nline',
      type: 'TEXT',
      characters: '제목',
      absoluteBoundingBox: { x: 124, y: 116, width: 80, height: 22.4 },
      fills: [ink],
      style: {
        fontFamily: 'Pretendard',
        fontSize: 16,
        fontWeight: 600,
        lineHeightPx: 22.399999618530273,
        letterSpacing: -0.32,
      },
    },
    { id: '1:4', name: 'Hidden', type: 'FRAME', visible: false },
  ],
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pxlint-'));
});
afterEach(async () => {
  mock.restoreAll();
  await rm(dir, { recursive: true });
});

const respond = (body: unknown, init?: ResponseInit) =>
  mock.method(globalThis, 'fetch', async () => Response.json(body, init));

describe('pull', () => {
  it('토큰을 헤더로만 보내고, 저장 파일에는 남기지 않는다', async () => {
    const api = respond({ lastModified: '2026-12-26T00:00:00Z', nodes: { '1:2': { document } } });
    const path = await pull(LINK, 'secret-token', dir);

    const [url, init] = api.mock.calls[0]!.arguments as unknown as [string, RequestInit];
    assert.equal(url, 'https://api.figma.com/v1/files/AbC1/nodes?ids=1%3A2');
    assert.deepEqual(init.headers, { 'X-Figma-Token': 'secret-token' });
    assert.equal(path, join(dir, 'AbC1_1-2.json'));
    const saved = await readFile(path, 'utf8');
    assert.deepEqual(JSON.parse(saved).document, document);
    assert.ok(!saved.includes('secret-token'));
  });

  it('아이콘이나 그림이 있는 시안은 그림도 저장하고, 그림 주소에는 토큰을 보내지 않는다', async () => {
    const drawing = { ...document, children: [{ id: '1:5', name: 'Icon', type: 'VECTOR', fills: [ink] }] };
    const image = 'https://images.example.com/1.png';
    let images: Record<string, string | null> = { '1:2': image };
    const api = mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === image) return new Response('png');
      return Response.json(url.includes('/images/') ? { images } : { nodes: { '1:2': { document: drawing } } });
    });
    const path = await pull(LINK, 'secret-token', dir);
    assert.equal(await readFile(path.replace('.json', '.png'), 'utf8'), 'png');
    assert.deepEqual(api.mock.calls.at(-1)!.arguments, [image]);

    images = { '1:2': null };
    await assert.rejects(pull(LINK, 't', dir), /1:2 레이어를 그림으로 만들지 못했습니다/);
  });

  it('실패 이유를 알려준다', async () => {
    respond({ err: 'Invalid token' }, { status: 403 });
    await assert.rejects(pull(LINK, 't', dir), /403.*토큰.*\n.*Invalid token/);
    respond({}, { status: 429, headers: { 'retry-after': '30' } });
    await assert.rejects(pull(LINK, 't', dir), /429.*30초/);
    respond({ nodes: { '1:2': null } });
    await assert.rejects(pull(LINK, 't', dir), /1:2 레이어가 없습니다/);
  });
});

describe('writeSpecs', () => {
  it('저장한 뒤에는 API를 부르지 않고 같은 명세를 만든다', async () => {
    const api = respond({ lastModified: '2026-12-26T00:00:00Z', nodes: { '1:2': { document } } });
    await pull(LINK, 't', dir);

    const [path] = await writeSpecs(dir);
    const first = await readFile(path!, 'utf8');
    await writeSpecs(dir);
    assert.equal(await readFile(path!, 'utf8'), first);
    assert.equal(api.mock.callCount(), 1);

    assert.equal(
      first,
      `# Card

피그마 파일 \`AbC1\`, 레이어 \`1:2\`, 마지막 수정 2026-12-26T00:00:00Z

위치는 이 프레임의 왼쪽 위에서 잰 값이고, 크기에는 테두리가 들어간다.

- **Card** \`1:2\` FRAME
  - 위치: 0, 0
  - 크기: 320(고정) × 120(내용 맞춤)
  - 배치: 세로, 간격 8px, 안쪽 여백(위부터 시계 방향) 16px 0px 0px 24px
  - 배경: #ffffff
  - **Title line** \`1:3\` TEXT
    - 위치: 24, 16
    - 크기: 80 × 22.4
    - 내용: "제목"
    - 글자: Pretendard 600, 16px, 행간 22.4px, 자간 -0.32px
    - 글자색: rgba(0, 0, 0, 0.5)
`,
    );
  });
});
