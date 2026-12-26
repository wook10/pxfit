import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { chromium, type Browser } from 'playwright';

import { check, type Mapping } from './check.ts';
import type { FigmaNode } from './figma.ts';
import { linkLayers } from './link.ts';
import { renderReport } from './report.ts';

const fills = [{ type: 'SOLID', blendMode: 'NORMAL', color: { r: 0, g: 0, b: 0, a: 1 } }];
const box = (id: string, [x, y, width, height]: number[], children: FigmaNode[] = [], changes: Partial<FigmaNode> = {}): FigmaNode => ({
  id,
  name: id,
  type: 'FRAME',
  absoluteBoundingBox: { x: x! + 700, y: y! - 50, width: width!, height: height! },
  children,
  ...changes,
});
const text = (id: string, characters: string, x: number, y: number): FigmaNode => ({
  ...box(id, [x, y, 60, 20], [], { type: 'TEXT', fills }),
  characters,
});
/** 제목, 버튼, 점이 하나씩 든 카드 */
const card = (id: string, title: string, y: number): FigmaNode =>
  box(id, [0, y, 300, 80], [
    text(`${id}-title`, title, 10, y + 10),
    box(`${id}-button`, [10, y + 40, 80, 30], [text(`${id}-open`, '열기', 20, y + 45)], { fills }),
    box(`${id}-dot`, [270, y + 10, 16, 16], [], { fills }),
  ]);
const design = (...children: FigmaNode[]) => box('root', [0, 0, 400, 300], children);

const cardHtml = (key: string, title: string) => `<section id="${key}"><h2 id="${key}-title">${title}</h2>
  <button id="${key}-button"><span id="${key}-open">열기</span></button><i id="${key}-dot"></i></section>`;
const STYLE = `<!doctype html><meta charset="utf-8"><style>* { box-sizing: border-box; margin: 0; font: 16px/20px sans-serif }
  section { position: relative; width: 300px; height: 80px; padding: 10px }
  button { position: absolute; top: 40px; width: 80px; height: 30px; padding: 0 10px; border: 0; background: #000; text-align: left }
  i { position: absolute; left: 270px; top: 10px; width: 16px; height: 16px; background: #000 }</style>`;

describe('linkLayers', () => {
  let browser: Browser;
  before(async () => {
    browser = await chromium.launch();
  });
  after(() => browser.close());

  /** 연결된 레이어 ID → 요소의 id 속성 */
  async function link(root: FigmaNode, body: string, changes: Partial<Parameters<typeof linkLayers>[2]> = {}) {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    try {
      await page.setContent(STYLE + body);
      const links = await linkLayers(page, root, { selectors: {}, skipped: new Set(), isFullPage: true, ...changes });
      const entries = Object.entries(links).map(async ([id, selector]) => [id, await page.locator(selector).evaluate(({ id, localName }) => id || localName)]);
      return Object.fromEntries(await Promise.all(entries)) as Record<string, string>;
    } finally {
      await page.close();
    }
  }
  const linksOf = (id: string) => Object.fromEntries(['', '-title', '-button', '-open', '-dot'].map((part) => [id + part, id + part]));

  it('글자, 글자를 감싼 상자, 글자 없는 도형을 찾는다', async () => {
    const { root, ...links } = await link(design(card('a', '축제', 0), card('b', '급식', 80)), cardHtml('a', '축제') + cardHtml('b', '급식'));
    assert.equal(root, 'body');
    assert.deepEqual(links, { ...linksOf('a'), ...linksOf('b') });
  });

  it('감싸는 요소가 더 있거나 순서가 달라도 내용이 같은 요소를 찾는다', async () => {
    const wrapped = `<div style="height:200px"><div>${cardHtml('b', '급식')}</div>${cardHtml('a', '축제')}</div>`;
    const { root, ...links } = await link(design(card('a', '축제', 0), card('b', '급식', 80)), wrapped);
    assert.deepEqual(links, { ...linksOf('a'), ...linksOf('b') });
  });

  it('화면에 없는 카드를 그 자리에 온 다른 카드에 연결하지 않는다', async () => {
    const { root, ...links } = await link(design(card('a', '축제', 0), card('b', '급식', 80)), cardHtml('b', '급식'));
    assert.deepEqual(links, linksOf('b'));
  });

  it('같은 글자가 여러 개인데 시안과 수가 다르면 연결하지 않는다', async () => {
    const root = design(text('a', '열기', 0, 0), text('b', '저장', 0, 40));
    assert.deepEqual(Object.keys(await link(root, '<p id="x">열기</p><p id="y">열기</p><p id="b">저장</p>')), ['b', 'root']);
  });

  it('직접 연결한 요소는 다시 쓰지 않고, 건너뛸 레이어는 안쪽까지 연결하지 않는다', async () => {
    const root = design(card('a', '축제', 0), card('b', '급식', 80));
    const html = cardHtml('a', '축제') + cardHtml('b', '급식').replace('id="b-title"', 'id="b-title" data-figma-id="b-title"');
    const links = await link(root, html, { selectors: { 'a-button': '#a-dot' }, skipped: new Set(['b']) });
    assert.deepEqual(Object.keys(links).sort(), ['a', 'a-title', 'root']);
  });

  it('1px 구분선은 찾고, 낭독기용으로 숨긴 1px 글자에는 연결하지 않는다', async () => {
    const root = design(text('a', '축제', 0, 0), box('line', [0, 40, 300, 1], [], { fills }), text('b', '저장', 0, 60));
    const html = `<p id="a">축제</p><hr id="line" style="width:300px;height:1px;margin-top:20px;border:0;background:#000">
      <span style="position:absolute;width:1px;height:1px;overflow:hidden">저장</span>`;
    const { root: whole, ...links } = await link(root, html);
    assert.deepEqual(links, { a: 'a', line: 'line' });
  });

  it('시안이 화면의 일부면 그 부분을 전체로 찾고, 글자가 하나도 없으면 연결하지 않는다', async () => {
    const part = card('a', '축제', 0);
    assert.equal((await link(part, `${cardHtml('a', '축제')}<p>다른 내용</p>`, { isFullPage: false })).a, 'a');
    assert.deepEqual(await link(part, '<p>로그인</p>'), {});
  });

  it('연결하지 않은 화면도 틀린 값을 잡고, 결과에 자동으로 연결했다고 적는다', async () => {
    const run = (style: string, mapping: Mapping = {}) =>
      check({
        url: `data:text/html,${encodeURIComponent(`${STYLE}<style>${style}</style>${cardHtml('a', '축제')}`)}`,
        document: design(card('a', '축제', 0)),
        viewport: { width: 400, height: 300 },
        mapping,
      });
    const failed = ({ layers }: Awaited<ReturnType<typeof run>>) =>
      layers.flatMap(({ id, findings }) => findings.filter(({ path, status }) => status === 'fail' && /^(fill|box\.x)/.test(path)).map(({ path }) => `${id} ${path}`));

    assert.deepEqual(failed(await run('')), []);
    const wrong = await run('i { left: 266px } button { background: #100 }');
    assert.deepEqual(failed(wrong), ['a-button fill.background', 'a-dot box.x']);
    assert.match(renderReport(wrong), /실패 {2}a-dot \(a-dot\) \[자동 연결: body > section:nth-child\(1\) > i:nth-child\(3\)\][^]*자동 연결 6,/);
    const { layers } = await run('', { 'a-dot': '#a-dot' });
    assert.equal(layers.find(({ id }) => id === 'a-dot')?.isAutoLinked, false);
  });
});
