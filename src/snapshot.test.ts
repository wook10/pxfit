import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import type { FigmaNode } from './figma.ts';
import { readScript } from './figma-script.ts';
import { pull, readToken, saveDesign, writeSpecs } from './snapshot.ts';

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

describe('readToken', () => {
  const original = process.env.FIGMA_TOKEN;
  beforeEach(() => delete process.env.FIGMA_TOKEN);
  afterEach(() => {
    delete process.env.FIGMA_TOKEN;
    if (original !== undefined) process.env.FIGMA_TOKEN = original;
  });

  it('.env에서 토큰만 읽고, 환경 변수가 있으면 그것을 먼저 쓴다', async () => {
    const path = join(dir, '.env');
    assert.equal(await readToken(path), undefined);
    await writeFile(path, '\uFEFFFIGMA_TOKEN="from-file"\r\nPXLINT_OTHER=1\r\n');
    assert.equal(await readToken(path), 'from-file');
    assert.equal(process.env.PXLINT_OTHER, undefined);
    process.env.FIGMA_TOKEN = 'from-env';
    assert.equal(await readToken(path), 'from-env');
  });
});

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

describe('saveDesign', () => {
  const mixed = Symbol('mixed');
  const solid = (r: number, more = {}) => ({ type: 'SOLID', visible: true, opacity: 1, blendMode: 'NORMAL', color: { r, g: 0, b: 0 }, ...more });
  const part = (more = {}) => ({
    fontName: { family: 'Pretendard', style: 'Bold' },
    fontSize: 20,
    fontWeight: 700,
    lineHeight: { unit: 'PERCENT', value: 120 },
    letterSpacing: { unit: 'PERCENT', value: -2 },
    textCase: 'ORIGINAL',
    textDecoration: 'NONE',
    fills: [solid(1)],
    ...more,
  });
  const text = (id: string, ...parts: object[]) => ({
    id,
    name: id,
    type: 'TEXT',
    visible: true,
    absoluteBoundingBox: { x: 10, y: 10, width: 40, height: 24 },
    characters: '글자',
    textAutoResize: 'HEIGHT',
    textAlignHorizontal: 'LEFT',
    fills: mixed,
    getStyledTextSegments: () => parts,
  });
  const card = (...children: object[]) => ({
    id: '1:2',
    name: 'Card',
    type: 'FRAME',
    visible: true,
    absoluteBoundingBox: { x: 0, y: 0, width: 320, height: 120.00001 },
    opacity: 1,
    blendMode: 'PASS_THROUGH',
    fills: [solid(0.5), solid(1, { visible: false })],
    strokes: [solid(0, { opacity: 0.5 })],
    strokeAlign: 'INSIDE',
    strokeWeight: mixed,
    strokeTopWeight: 0,
    strokeRightWeight: 0,
    strokeBottomWeight: 2,
    strokeLeftWeight: 0,
    cornerRadius: mixed,
    topLeftRadius: 8,
    topRightRadius: 8,
    bottomRightRadius: 0,
    bottomLeftRadius: 0,
    children,
  });
  const run = (root: object): Promise<string> => {
    const figma = {
      mixed,
      getNodeByIdAsync: async () => ({ ...root, parent: { type: 'PAGE' } }),
      setCurrentPageAsync: async () => {},
    };
    const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (figma: object) => Promise<string>;
    return new AsyncFunction('figma', readScript('1:2'))(figma);
  };
  const png = (width: number, height: number) => {
    const bytes = Buffer.alloc(24);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return new Response(bytes);
  };
  const saved = async (path: string) => (JSON.parse(await readFile(path, 'utf8')) as { document: FigmaNode }).document;

  it('피그마에서 읽은 값을 pull과 같은 모양으로 저장한다', async () => {
    const auto = { lineHeight: { unit: 'AUTO' }, fills: [solid(0)] };
    const output = await run(card(text('1:3', part(), part(auto)), { ...text('1:4', part()), visible: false }));
    const path = await saveDesign(LINK, JSON.stringify([{ type: 'text', text: output }]), undefined, dir);
    assert.equal(path, join(dir, 'AbC1_1-2.json'));

    const red = { type: 'SOLID', blendMode: 'NORMAL', color: { r: 1, g: 0, b: 0, a: 1 } };
    const { children, ...root } = await saved(path);
    assert.deepEqual(root, {
      id: '1:2',
      name: 'Card',
      type: 'FRAME',
      absoluteBoundingBox: { x: 0, y: 0, width: 320, height: 120 },
      fills: [{ ...red, color: { r: 128 / 255, g: 0, b: 0, a: 1 } }],
      strokes: [{ ...red, opacity: 0.5, color: { r: 0, g: 0, b: 0, a: 1 } }],
      strokeAlign: 'INSIDE',
      individualStrokeWeights: { top: 0, right: 0, bottom: 2, left: 0 },
      rectangleCornerRadii: [8, 8, 0, 0],
    });
    assert.equal(children!.length, 1);
    const { style, fills, styleOverrideTable } = children![0]!;
    assert.deepEqual(fills, [red]);
    assert.equal(style!.lineHeightPx, 24);
    assert.equal(style!.letterSpacing, -0.4);
    assert.deepEqual(Object.keys(styleOverrideTable!['1']!).sort(), ['fills', 'lineHeightAuto', 'lineHeightPx']);
  });

  it('자동 행간은 값을 지어내지 않고 미검사로 남긴다', async () => {
    await saveDesign(LINK, await run(card(text('1:3', part({ lineHeight: { unit: 'AUTO' } })))), undefined, dir);
    const [path] = await writeSpecs(dir);
    assert.match(await readFile(path!, 'utf8'), /행간 자동[^]*미검사 typography\.lineHeight: 피그마의 자동 행간/);
  });

  it('그라데이션의 방향을 REST API와 같은 좌표로 바꾼다', async () => {
    const gradient = {
      type: 'GRADIENT_LINEAR',
      blendMode: 'NORMAL',
      gradientStops: [{ position: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
      gradientTransform: [
        [0, 1, 0],
        [-1, 0, 1],
      ],
    };
    mock.method(globalThis, 'fetch', async () => png(320, 120));
    const output = await run({ ...card(), fills: [gradient] });
    const { fills } = await saved(await saveDesign(LINK, output, 'https://www.figma.com/a.png', dir));
    assert.deepEqual(fills![0]!.gradientHandlePositions, [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }]);
  });

  it('옮기다 달라진 결과와 다른 레이어의 결과는 저장하지 않는다', async () => {
    const output = await run(card());
    await assert.rejects(saveDesign(LINK, output.replace('320', '321'), undefined, dir), /내용이 다릅니다/);
    await assert.rejects(saveDesign(LINK.replace('1-2', '1-9'), output, undefined, dir), /1:9 레이어인데 읽은 시안은 1:2/);
  });

  it('그림이 필요한 시안은 크기가 맞는 피그마 그림이 있어야 저장한다', async () => {
    const output = await run(card({ id: '1:5', name: 'Icon', type: 'VECTOR', visible: true, fills: [solid(1)] }));
    const image = 'https://www.figma.com/a.png';
    await assert.rejects(saveDesign(LINK, output, undefined, dir), /image_url/);
    await assert.rejects(saveDesign(LINK, output, 'https://figma.com.example.com/a.png', dir), /피그마가 준 그림 주소가 아닙니다/);
    const api = mock.method(globalThis, 'fetch', async () => png(640, 240));
    await assert.rejects(saveDesign(LINK, output, image, dir), /640×240/);
    api.mock.mockImplementation(async () => png(320, 120));
    const path = await saveDesign(LINK, output, image, dir);
    assert.equal((await readFile(path.replace('.json', '.png'))).length, 24);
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
