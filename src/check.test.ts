import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { chromium } from 'playwright';

import { check, checkFiles, type CheckResult, type Mapping, verdictOf } from './check.ts';
import type { FigmaNode } from './figma.ts';
import { measure, usedFonts } from './measure.ts';
import { renderReport } from './report.ts';

const solid = (r: number, g: number, b: number, opacity = 1) => ({
  type: 'SOLID',
  blendMode: 'NORMAL',
  opacity,
  color: { r: r / 255, g: g / 255, b: b / 255, a: 1 },
});
const rect = (x: number, y: number, width: number, height: number) => ({
  absoluteBoundingBox: { x: x + 500, y: y - 300, width, height },
});

// 설치된 글꼴은 컴퓨터마다 다르므로, 이 컴퓨터의 기본 글꼴과 글자 폭을 시안 값으로 쓴다.
let fontFamily: string;
let textWidth: number;
before(async () => {
  const browser = await chromium.launch();
  after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<span style="font: 16px sans-serif">Save</span>');
  const cdp = await page.context().newCDPSession(page);
  for (const method of ['DOM.enable', 'CSS.enable', 'DOM.getDocument'] as const) await cdp.send(method);
  fontFamily = (await usedFonts(page, cdp, 'span'))[0]!.familyName;
  textWidth = (await measure(page, 'span'))[0]!.text!.width;
});

const text = (id: string, x: number, y: number): FigmaNode => ({
  id,
  name: `Text ${id}`,
  type: 'TEXT',
  characters: 'Save',
  // 피그마처럼 글자 상자 크기를 정수로 올린다.
  ...rect(x, y, Math.ceil(textWidth), 20),
  layoutSizingHorizontal: 'HUG',
  layoutSizingVertical: 'HUG',
  fills: [solid(0, 0, 0)],
  style: { fontFamily, fontSize: 16, fontWeight: 400, lineHeightPx: 20.4, letterSpacing: 0 },
});

const page = (children: FigmaNode[], changes: Partial<FigmaNode> = {}): FigmaNode => ({
  id: '1:1',
  name: 'Page',
  type: 'FRAME',
  ...rect(0, 0, 400, 300),
  fills: [solid(255, 255, 255)],
  children,
  ...changes,
});
const box = (id: string, y: number, changes: Partial<FigmaNode> = {}): FigmaNode => ({
  id,
  name: `Box ${id}`,
  type: 'FRAME',
  ...rect(0, y, 100, 40),
  ...changes,
});

const viewport = { width: 400, height: 300 };
const urlOf = (body: string) => {
  const html = `<!doctype html><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0 }
    main { width: 400px; height: 300px; background: #fff; font: 16px/20.4px sans-serif; color: #000 }
    </style><main data-figma-id="1:1">${body}</main>`;
  return `data:text/html,${encodeURIComponent(html)}`;
};

/** 시안 그림을 대신할, body를 그린 PNG */
async function draw(body: string): Promise<Buffer> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport });
    await page.goto(urlOf(body));
    return await page.screenshot();
  } finally {
    await browser.close();
  }
}

async function run(
  design: FigmaNode,
  body: string,
  mapping?: Mapping,
  fonts?: Record<string, string>,
  extra?: { hover?: string; focus?: string; image?: Buffer },
): Promise<CheckResult> {
  return check({
    url: urlOf(body),
    document: design,
    viewport,
    mapping,
    fonts,
    ...extra,
  });
}

const paths = ({ layers }: CheckResult, status: string) =>
  layers.flatMap(({ id, findings }) => findings.filter((f) => f.status === status).map(({ path }) => `${id} ${path}`));

describe('check', { concurrency: 4 }, () => {
  it('간격은 gap이든 margin이든 화면에서 잰 거리로 비교하고, 밀린 곳에서만 실패한다', async () => {
    const design = page([box('1:2', 0), box('1:3', 48), box('1:4', 96)], { layoutMode: 'VERTICAL', itemSpacing: 8 });
    const boxes = (style: string, second = '') =>
      `<div style="${style}">${['1:2', '1:3', '1:4']
        .map((id, i) => `<div data-figma-id="${id}" style="width:100px;height:40px;${i ? second : ''}"></div>`)
        .join('')}</div>`;
    assert.deepEqual(paths(await run(design, boxes('display:grid;gap:8px')), 'fail'), []);
    assert.deepEqual(paths(await run(design, boxes('', 'margin-top:8px')), 'fail'), []);
    const shifted = `<div style="height:3px"></div>${boxes('', 'margin-top:8px')}`;
    assert.deepEqual(paths(await run(design, shifted), 'fail'), ['1:2 box.y']);
  });

  it('반올림된 글자 상자 때문에 명세대로 만든 화면을 실패시키지 않는다', async () => {
    const column = (id: string, y: number): FigmaNode => ({
      ...box(id, y, { layoutMode: 'VERTICAL', layoutSizingHorizontal: 'HUG', layoutSizingVertical: 'HUG' }),
      ...rect(0, y, Math.ceil(textWidth), 60),
      children: [0, 20, 40].map((offset, i) => text(`${id}${i}`, 0, y + offset)),
    });
    const lines = (style = '') =>
      `<div data-figma-id="1:5" style="width:fit-content">${[0, 1, 2]
        .map((i) => `<p data-figma-id="1:5${i}" style="${style}">Save</p>`)
        .join('')}</div>`;
    assert.deepEqual(paths(await run(page([column('1:5', 0)]), lines()), 'fail'), []);
    const taller = await run(page([column('1:5', 0)]), lines('padding-bottom:1px'));
    assert.deepEqual(paths(taller, 'fail'), ['1:51 gap', '1:52 gap']);
    assert.ok(paths(taller, 'note').includes('1:5 box.height'));

    const auto = column('1:5', 0);
    for (const child of auto.children!) child.style = { ...child.style, lineHeightPx: undefined, lineHeightAuto: true };
    const result = await run(page([auto]), lines());
    assert.deepEqual(paths(result, 'fail'), []);
    assert.ok(paths(result, 'note').includes('1:50 typography.lineHeight'));
    assert.deepEqual(paths(await run(page([auto]), lines('padding-bottom:2px')), 'fail'), ['1:51 gap', '1:52 gap']);
  });

  it('버튼 하나에 상자와 글자 레이어를 함께 연결한다', async () => {
    const width = Math.ceil(textWidth) + 32;
    const button = box('1:6', 0, {
      ...rect(0, 0, width, 40),
      layoutMode: 'HORIZONTAL',
      layoutSizingHorizontal: 'HUG',
      fills: [solid(0, 100, 200)],
      cornerRadius: 999,
      children: [text('1:7', 16, 10)],
    });
    const html = (padding: number) => `<button data-figma-id="1:6 1:7" style="display:flex;align-items:center;height:40px;
      padding:0 ${padding}px;border:0;border-radius:9999px;background:rgb(0,100,200);font:inherit;color:#000">Save</button>`;
    assert.deepEqual(paths(await run(page([button]), html(16)), 'fail'), []);
    assert.deepEqual(paths(await run(page([button]), html(12)), 'fail'), ['1:6 box.width', '1:7 box.x']);
  });

  it('반투명한 oklch 색, 여러 그림자, 한쪽 테두리를 읽는다', async () => {
    const shadow = { visible: true, color: { r: 0, g: 0, b: 0, a: 0.1 }, offset: { x: 0, y: 4 }, radius: 12 };
    const design = box('1:8', 0, {
      fills: [solid(255, 0, 0, 0.1)],
      strokes: [solid(0, 0, 255)],
      individualStrokeWeights: { top: 0, right: 0, bottom: 2, left: 0 },
      effects: [
        { type: 'DROP_SHADOW', ...shadow },
        { type: 'INNER_SHADOW', ...shadow, spread: 1 },
      ],
    });
    const html = (inset: string) => `<div data-figma-id="1:8" style="width:100px;height:40px;
      background:oklch(0.627955 0.257683 29.2339 / 0.1);border-bottom:2px solid #00f;
      box-shadow:0 4px 12px rgba(0,0,0,.1), ${inset} 0 4px 12px 1px rgb(0 0 0 / 10%)"></div>`;
    const good = await run(page([design]), html('inset'));
    assert.deepEqual([paths(good, 'fail'), paths(good, 'unchecked')], [[], []]);
    assert.deepEqual(paths(await run(page([design]), html('')), 'fail'), ['1:8 shadow.1.inset']);
  });

  it('비교할 수 없는 화면 값은 미검사로 남긴다', async () => {
    const design = box('1:9', 0, { fills: [solid(0, 0, 0)], strokes: [solid(0, 0, 0)], strokeWeight: 1 });
    const result = await run(
      page([design]),
      `<div data-figma-id="1:9" style="width:100px;height:40px;background:linear-gradient(red,blue);
        border:1px dashed #000;border-radius:50%"></div>`,
    );
    assert.deepEqual(paths(result, 'fail'), []);
    assert.deepEqual(paths(result, 'unchecked'), ['1:9 radius', '1:9 fill.background', '1:9 border.style']);
  });

  it('조상 때문에 보이지 않는 요소는 실패하고, 움직임은 끝난 상태로 잰다', async () => {
    const item = '<div data-figma-id="1:2" style="width:100px;height:40px"></div>';
    const design = page([box('1:2', 0)]);
    assert.deepEqual(paths(await run(design, `<div style="opacity:0">${item}</div>`), 'fail'), ['1:2 opacity']);
    const animated = `<style>@keyframes in { from { opacity: 0; translate: 0 50px } } @keyframes spin { to { rotate: 1turn } }
      .in { animation: in 60s } .spin { animation: spin 1s infinite }</style><div class="in"><div class="spin">${item}</div></div>`;
    assert.deepEqual(paths(await run(design, animated), 'fail'), []);
  });

  it('반복되는 요소는 매핑 파일의 순번으로 연결하고, 적어 둔 경로는 이유와 함께 참고로 남긴다', async () => {
    const design = page([box('1:2', 0), box('1:3', 40)]);
    const html = ['height:40px', 'height:44px']
      .map((height) => `<div class="item" data-figma-id="1:2" style="width:100px;${height}"></div>`)
      .join('');
    assert.deepEqual(paths(await run(design, html), 'fail'), ['1:2 selector']);

    const result = await run(design, html, {
      '1:2': '.item >> nth=0',
      '1:3': { selector: '.item >> nth=1', skip: { 'box.height': '실제 내용이 더 김' } },
    });
    assert.deepEqual([paths(result, 'fail'), paths(result, 'note')], [[], ['1:3 box.height']]);
    assert.deepEqual(paths(await run(design, html, { '1:3': '.none' }), 'fail'), ['1:2 selector', '1:3 selector']);
  });

  it('연결되지 않은 글자와 칠, 도형이 있는 레이어를 알려준다', async () => {
    const vector: FigmaNode = { ...box('1:5', 0), type: 'VECTOR', fills: [solid(0, 0, 0)] };
    const design = page([text('1:2', 0, 0), box('1:3', 0, { fills: [solid(0, 0, 0)] }), box('1:4', 0), vector]);
    const result = await run(design, '');
    assert.deepEqual(result.unmapped.map(({ id }) => id), ['1:2', '1:3', '1:5']);
    assert.equal(result.unmappedOther, 1);
    assert.match(renderReport(result), /연결 안 됨 \(직접 확인해야 함\)\n {2}Text 1:2 \(1:2\)/);
  });

  it('대체 글꼴로 그려지면 폰트부터 알려준다', async () => {
    const design = text('1:2', 0, 0);
    design.style!.fontFamily = 'Missing Font';
    const result = await run(page([design]), `<p data-figma-id="1:2" style="font-family:'Missing Font',sans-serif">Save</p>`);
    assert.deepEqual(paths(result, 'fail'), ['1:2 typography.fontFamily']);
    assert.match(renderReport(result), new RegExp(`^폰트부터 확인하세요.*\\n.*시안 Missing Font, 화면 ${fontFamily}`));
  });

  it('일부러 바꾼 글꼴은 그 글꼴로 그려졌는지 확인하고, 달라지는 글자 폭은 참고로 남긴다', async () => {
    const label = text('1:3', 0, 0);
    label.style!.fontFamily = 'Design Font';
    label.absoluteBoundingBox!.width += 10;
    const wrapper = box('1:2', 0, {
      ...rect(0, 0, Math.ceil(textWidth) + 10, 20),
      layoutMode: 'HORIZONTAL',
      layoutSizingHorizontal: 'HUG',
      layoutSizingVertical: 'HUG',
      children: [label],
    });
    const html = '<div data-figma-id="1:2" style="width:fit-content"><p data-figma-id="1:3">Save</p></div>';
    const without = ['1:3 box.width', '1:3 typography.fontFamily'];
    assert.deepEqual(paths(await run(page([wrapper]), html), 'fail'), without);

    const replaced = await run(page([wrapper]), html, {}, { 'Design Font': fontFamily });
    assert.deepEqual([paths(replaced, 'fail'), paths(replaced, 'note')], [[], ['1:2 box.width', '1:3 box.width']]);

    const wrong = await run(page([wrapper]), html, {}, { 'Design Font': 'Other Font' });
    assert.deepEqual(paths(wrong, 'fail'), ['1:3 typography.fontFamily']);
    await assert.rejects(run(page([wrapper]), html, {}, { Typo: 'Other Font' }), /쓰지 않는 글꼴입니다: Typo \(시안의 글꼴: Design Font\)/);
  });

  it('마우스를 올린 요소와 그 조상의 hover 모습을 움직임이 끝난 상태로 잰다', async () => {
    const red = { fills: [solid(255, 0, 0)] };
    const design = page([box('1:2', 0, { ...red, children: [box('1:3', 0, red)] }), box('1:4', 40)]);
    const html = `<style>i{display:block;width:100px;height:40px}
        .card:hover,.card:hover .button:hover,.other:hover{background:#f00} .button{transition:background 5s 1s}</style>
      <i class="card" data-figma-id="1:2"><i class="button" data-figma-id="1:3"></i></i>
      <i class="other" data-figma-id="1:4"></i>`;
    const backgrounds = ['1:2 fill.background', '1:3 fill.background'];
    assert.deepEqual(paths(await run(design, html), 'fail'), backgrounds);
    assert.deepEqual(paths(await run(design, html, {}, {}, { hover: '1:3' }), 'fail'), []);
  });

  it('focus 모습을 재고, outline은 테두리로 비교한다', async () => {
    const ring: Partial<FigmaNode> = { strokes: [solid(0, 0, 255)], strokeWeight: 2, strokeAlign: 'OUTSIDE' };
    const design = (changes: Partial<FigmaNode>) => {
      const button = box('1:3', 0, { ...rect(10, 10, 100, 40), ...changes });
      return page([box('1:2', 0, { ...rect(0, 0, 400, 60), fills: [solid(255, 0, 0)], children: [button] })]);
    };
    const html = (outline: string) => `<style>div{padding:10px} div:focus-within{background:#f00}
        button{display:block;width:100px;height:40px;border:0;background:none;outline:0}
        button:focus-visible{outline:${outline}}</style>
      <div data-figma-id="1:2"><button data-figma-id="1:3"></button></div>`;
    const failures = async (changes: Partial<FigmaNode>, outline: string) =>
      paths(await run(design(changes), html(outline), {}, {}, { focus: '1:3' }), 'fail');

    assert.deepEqual(await failures(ring, '2px solid #00f'), []);
    assert.ok((await failures(ring, '3px solid #00f')).includes('1:3 border.top.width'));
    const extra = await failures({}, '2px solid #00f');
    assert.ok(extra.length > 0 && extra.every((path) => path.startsWith('1:3 border')), extra.join());
  });

  it('상태를 볼 레이어가 시안에 없거나 요소 하나와 연결되지 않으면 멈춘다', async () => {
    const design = page([box('1:2', 0)]);
    await assert.rejects(run(design, '', {}, {}, { hover: '7:7' }), /시안에 없거나 숨겨져 있습니다: 7:7/);
    await assert.rejects(run(design, '', {}, {}, { focus: '1:2' }), /1:2.*0개 연결됨/);
  });

  it('아이콘은 그것을 담은 요소의 자리에서 그림으로 비교한다', async () => {
    const icon = (id: string, x: number) => {
      const vector = { id: `${id}1`, name: id, type: 'VECTOR', ...rect(x, 20, 10, 10), strokes: [solid(0, 0, 0)] };
      return box(id, 0, { ...rect(x, 20, 18, 18), children: [vector] });
    };
    const design = page([icon('1:2', 20), icon('1:3', 60)]);
    const svg = (id: string, x: number, path: string, color = '#6e6e73') =>
      `<svg data-figma-id="${id}" width="18" height="18" style="position:absolute;top:20px;left:${x}px"
        fill="none" stroke="${color}" stroke-width="1.5"><path d="${path}"/></svg>`;
    const house = 'M2.6 6.8 9 2.2l6.4 4.6v8.6H2.6z';
    const withDoor = `${house}M7.5 15.4v-3.5h3v3.5`;
    const image = await draw(svg('1:2', 20, withDoor) + svg('1:3', 60, house));

    const moved = await run(design, svg('1:2', 26, withDoor) + svg('1:3', 60, house), {}, {}, { image });
    assert.deepEqual([paths(moved, 'fail'), moved.unmappedOther], [['1:2 box.x'], 0]);
    const wrong = svg('1:2', 20, house) + svg('1:3', 60, house, '#776e73');
    assert.deepEqual(paths(await run(design, wrong, {}, {}, { image }), 'fail'), ['1:2 pixels', '1:3 pixels']);
  });

  it('이미지와 그라데이션은 비교하지 않고 참고로 남기되, 상자와 그 위의 글자는 비교한다', async () => {
    const gradient = { type: 'GRADIENT_LINEAR', blendMode: 'NORMAL' };
    const photo: FigmaNode = box('1:4', 60, { fills: [{ type: 'IMAGE', blendMode: 'NORMAL' }] });
    const logo = box('1:5', 120, { children: [{ ...photo, id: '1:6', ...rect(0, 120, 100, 40) }] });
    const design = page([box('1:2', 0, { fills: [gradient] }), text('1:3', 10, 10), photo, logo]);
    const html = (height: number, color: string) => `<style>*{position:absolute}main{position:relative}</style>
      <div data-figma-id="1:2" style="width:100px;height:40px;background:linear-gradient(red,#04c)"></div>
      <p data-figma-id="1:3" style="top:10px;left:10px;color:${color}">Save</p>
      <img data-figma-id="1:4" style="top:60px;width:100px;height:${height}px"><img data-figma-id="1:5" style="top:120px;width:100px;height:40px">`;
    const same = await run(design, html(40, '#000'), {}, {}, { image: await draw('') });
    assert.deepEqual([paths(same, 'fail'), paths(same, 'unchecked'), same.unmapped], [[], [], []]);
    assert.deepEqual(paths(same, 'note'), ['1:2 fill.background', '1:4 fill.background', '1:5 pixels']);
    assert.equal(verdictOf(same), 'pass');
    assert.deepEqual(paths(await run(design, html(44, '#fff')), 'fail'), ['1:3 typography.color', '1:4 box.height']);
  });

  it('한 줄 글자는 행간이 달라도 놓인 위치로 비교하고, 여러 줄이면 행간을 비교한다', async () => {
    const html = (top: number, body = 'Save') =>
      `<p data-figma-id="1:2" style="position:absolute;top:${top}px;line-height:30px">${body}</p>`;
    const design = page([text('1:2', 0, 20)]);
    const same = await run(design, html(15));
    assert.deepEqual([paths(same, 'fail'), paths(same, 'note')], [[], ['1:2 typography.lineHeight']]);
    assert.deepEqual(paths(await run(design, html(20)), 'fail'), ['1:2 box.y']);

    const twoLines = { ...text('1:2', 0, 20), ...rect(0, 20, Math.ceil(textWidth), 41), characters: 'Save\nSave' };
    const wrapped = await run(page([twoLines]), html(10, 'Save<br>Save'));
    assert.deepEqual(paths(wrapped, 'fail'), ['1:2 box.y', '1:2 box.height', '1:2 typography.lineHeight']);
  });

  it('시안에서 겹친 상자를 요소 하나에 연결하면 칠을 합쳐서 한 번만 비교한다', async () => {
    const inner = box('1:3', 0, { fills: [solid(0, 0, 0)], cornerRadius: 6 });
    const design = page([box('1:2', 0, { strokes: [solid(255, 0, 0)], strokeWeight: 1, children: [inner, text('1:4', 10, 10)] })]);
    const html = (background: string) => `<button style="width:100px;height:40px;border:1px solid red;border-radius:6px;font:inherit;
      background:${background};color:#000;padding:0 0 0 9px;text-align:left">Save</button>`;
    const mapping = { '1:2': 'button', '1:3': 'main > button', '1:4': 'button >> nth=0' };
    assert.deepEqual(paths(await run(design, html('#000'), mapping), 'fail'), []);
    assert.deepEqual(paths(await run(design, html('#111'), mapping), 'fail'), ['1:3 fill.background']);
    assert.deepEqual(paths(await run(design, html('none'), mapping), 'fail'), ['1:3 fill.background']);
  });

  it('칠이 없는 상자는 시안에서 고정한 크기만 비교한다', async () => {
    const html = '<div data-figma-id="1:2" style="width:120px;height:50px;border:0 solid red"></div>';
    const sized = (sizing: 'HUG' | 'FILL' | 'FIXED', changes: Partial<FigmaNode> = {}) =>
      page([box('1:2', 0, { fills: [], layoutSizingHorizontal: sizing, layoutSizingVertical: sizing, ...changes })]);
    const size = ['1:2 box.width', '1:2 box.height'];
    for (const sizing of ['HUG', 'FILL'] as const) {
      const result = await run(sized(sizing), html);
      assert.deepEqual([paths(result, 'fail'), paths(result, 'note').sort()], [[], [...size].sort()]);
    }
    assert.deepEqual(paths(await run(sized('FIXED'), html), 'fail'), size);
    const painted = sized('FILL', { fills: [solid(255, 0, 0)] });
    assert.deepEqual(paths(await run(painted, html.replace('border:0 solid red', 'background:red')), 'fail'), size);
  });

  it('칠이 없는 상자의 모서리는 안쪽을 잘라낼 때만 비교한다', async () => {
    const html = '<div data-figma-id="1:2" style="width:100px;height:40px"></div>';
    const plain = await run(page([box('1:2', 0, { cornerRadius: 8 })]), html);
    assert.deepEqual([paths(plain, 'fail'), paths(plain, 'note')], [[], ['1:2 radius']]);
    const photo = box('1:3', 0, { fills: [solid(255, 0, 0)] });
    const clipped = await run(page([box('1:2', 0, { cornerRadius: 8, children: [photo] })]), html);
    assert.equal(paths(clipped, 'fail').filter((path) => path.startsWith('1:2 radius')).length, 4);
  });

  it('투명한 상자는 뒤에 비치는 색이 시안과 같을 때만 통과한다', async () => {
    const html = (parent: string) => `<div style="${parent}"><div data-figma-id="1:2" style="width:100px;height:40px"></div></div>`;
    const design = page([box('1:2', 0, { fills: [solid(255, 255, 255)] })]);
    assert.deepEqual(paths(await run(design, html('')), 'fail'), []);
    for (const parent of ['background:#eee', 'background:linear-gradient(red,#04c)', 'background:#ffffff80']) {
      assert.deepEqual(paths(await run(design, html(parent)), 'fail'), ['1:2 fill.background']);
    }
  });

  it('배경이 없는 페이지에서는 브라우저의 흰 바탕이나 body의 배경이 비친다', async () => {
    const design = page([]);
    const url = (style: string) => `data:text/html,${encodeURIComponent(`<!doctype html><style>*{margin:0}html{width:400px;height:300px}${style}</style><main data-figma-id="1:1" style="height:300px"></main>`)}`;
    const failures = async (style: string, mapping: Mapping = {}) => paths(await check({ url: url(style), document: design, viewport, mapping }), 'fail');
    assert.deepEqual(await failures(''), []);
    assert.deepEqual(await failures('body{background:#eee}'), ['1:1 fill.background']);
    assert.deepEqual(await failures('body{background:#eee}', { '1:1': 'html' }), ['1:1 fill.background']);
    assert.deepEqual(await failures(':root{color-scheme:dark}'), ['1:1 fill.background']);
  });

  it('안쪽을 잘라내지 않는 투명한 상자의 모서리는 비교하지 않는다', async () => {
    const photo = { ...box('1:3', 10, { fills: [solid(255, 0, 0)] }), ...rect(40, 10, 20, 20) };
    const design = page([box('1:2', 0, { cornerRadius: 8, clipsContent: false, children: [photo] })]);
    const html = (style: string) => `<div data-figma-id="1:2" style="width:100px;height:40px;${style}">
      <div data-figma-id="1:3" style="position:relative;top:10px;left:40px;width:20px;height:20px;background:red"></div></div>`;
    assert.deepEqual(paths(await run(design, html('')), 'fail'), []);
    assert.equal(paths(await run(design, html('overflow:hidden')), 'fail').length, 4);
  });

  it('배치용 상자의 여백이 시안과 다른 요소에 있어도 내용이 놓일 자리가 같으면 통과한다', async () => {
    const html = (style: string) => `<div data-figma-id="1:2" style="margin-left:34px;width:132px;height:40px;padding:0 16px;${style}">
      <div data-figma-id="1:3" style="height:40px;background:red"></div></div>`;
    const card = box('1:3', 0, { ...rect(50, 0, 100, 40), fills: [solid(255, 0, 0)] });
    const design = page([box('1:2', 0, { ...rect(50, 0, 100, 40), layoutSizingHorizontal: 'FILL', children: [card] })]);
    const same = await run(design, html(''));
    assert.deepEqual([paths(same, 'fail'), paths(same, 'note')], [[], []]);
    assert.deepEqual(paths(await run(design, html('margin-left:44px')), 'fail'), ['1:2 box.x']);
    assert.ok(paths(await run(design, html('background:#eee')), 'fail').includes('1:2 box.x'));
    const tall = (paddingTop: number) => page([box('1:2', 0, { layoutSizingVertical: 'HUG', paddingTop })]);
    const padded = '<div data-figma-id="1:2" style="width:100px;height:56px;padding:8px 0"></div>';
    assert.deepEqual(paths(await run(tall(0), padded), 'fail'), ['1:2 box.y']);
    assert.deepEqual(paths(await run(tall(8), padded), 'fail'), []);
  });

  it('칠이 없는 묶음은 어느 요소에 연결해도 안에 보이는 것의 위치로 비교한다', async () => {
    const red = (id: string, x: number, y: number): FigmaNode => ({ ...box(id, 0, { fills: [solid(255, 0, 0)] }), ...rect(x, y, 40, 20) });
    const holder = (id: string, y: number, child: FigmaNode, changes: Partial<FigmaNode> = {}): FigmaNode =>
      ({ ...box(id, 0, { children: [child], ...changes }), ...rect(20, y, 200, 20) });
    const card = { ...box('1:2', 0, { fills: [solid(238, 238, 238)], layoutMode: 'VERTICAL', children: [
      holder('1:3', 20, red('1:4', 20, 20)), holder('1:5', 48, red('1:6', 20, 48), { layoutSizingVertical: 'FIXED' }),
    ] }), ...rect(0, 0, 240, 88) };
    const html = (second = '', inner = '') => `<section data-figma-id="1:2" style="width:240px;height:88px;padding:20px;background:#eee">
      <div data-figma-id="1:3" style="margin:-20px;padding:20px"><i data-figma-id="1:4" style="display:block;width:40px;height:20px;background:red"></i></div>
      <div data-figma-id="1:5" style="padding-top:8px;${second}"><i data-figma-id="1:6" style="display:block;width:40px;height:20px;background:red;${inner}"></i></div></section>`;
    const failures = async (...styles: string[]) => paths(await run(page([card]), html(...styles)), 'fail');
    assert.deepEqual(await failures(), []);
    assert.deepEqual(await failures('padding-top:9px'), ['1:5 gap']);
    assert.deepEqual(await failures('margin-left:1px'), ['1:5 box.x']);
    assert.deepEqual(await failures('', 'width:41px'), ['1:6 box.width']);
    assert.deepEqual(await failures('', 'background:#fe0000;border-radius:1px'), ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].map((corner) => `1:6 radius.${corner}`).concat('1:6 fill.background'));
    const painted = await failures('background:#ddd');
    assert.ok(painted.includes('1:5 fill.background') && painted.includes('1:5 gap'));
  });

  it('묶음 안에서 하나만 밀리거나 커져도 놓치지 않는다', async () => {
    const icon = (id: string, x: number): FigmaNode => ({ ...box(id, 0, { fills: [solid(255, 0, 0)] }), ...rect(x, 0, 20, 20) });
    const row = { ...box('1:2', 0, { layoutMode: 'HORIZONTAL', layoutSizingHorizontal: 'HUG', children: [icon('1:3', 0), icon('1:4', 30)] }), ...rect(0, 0, 50, 20) };
    const html = (first = '', second = '') => `<div data-figma-id="1:2" style="display:flex;gap:10px">${[['1:3', first], ['1:4', second]]
      .map(([id, style]) => `<i data-figma-id="${id}" style="width:20px;height:20px;background:red;${style}"></i>`).join('')}</div>`;
    const failures = async (...styles: string[]) => paths(await run(page([row]), html(...styles)), 'fail');
    assert.deepEqual(await failures(), []);
    assert.deepEqual(await failures('position:relative;left:1px'), ['1:3 box.x', '1:4 gap']);
    assert.deepEqual(await failures('', 'margin-left:1px'), ['1:4 gap']);
    assert.ok((await failures('width:21px')).includes('1:3 box.width'));
    assert.ok((await failures('position:relative;top:1px')).length > 0);
  });

  it('표의 칸처럼 글자 칸이 넓어도 글자가 같은 자리에 있으면 통과하고, 옮겨지면 잡는다', async () => {
    const cell = (id: string, x: number): FigmaNode => ({
      ...text(id, x, 0),
      ...rect(x, 0, 100, 20),
      layoutSizingHorizontal: 'FIXED',
      style: { ...text('', 0, 0).style, textAutoResize: 'HEIGHT' },
    });
    const design = page([{ ...box('1:2', 0, { layoutMode: 'HORIZONTAL', itemSpacing: 16, children: [cell('1:3', 0), cell('1:4', 116)] }), ...rect(0, 0, 216, 20) }]);
    const html = (width: number) => `<div data-figma-id="1:2" style="display:flex">
      <p data-figma-id="1:3" style="width:${width}px">Save</p><p data-figma-id="1:4" style="width:${width}px">Save</p></div>`;
    assert.deepEqual(paths(await run(design, html(116)), 'fail'), []);
    assert.deepEqual(paths(await run(design, html(117)), 'fail'), ['1:4 gap']);
  });

  it('테두리로 그린 구분선은 색을 칠한 구분선과 같게 본다', async () => {
    const line = { ...box('1:2', 0, { type: 'RECTANGLE', fills: [solid(228, 228, 231)] }), ...rect(0, 0, 200, 1) };
    const html = (border: string) => `<hr data-figma-id="1:2" style="width:200px;border:0;border-top:${border}">`;
    assert.deepEqual(paths(await run(page([line]), html('1px solid #e4e4e7')), 'fail'), []);
    assert.deepEqual(paths(await run(page([line]), html('1px solid #d4d4d8')), 'fail'), ['1:2 fill.background']);
    assert.deepEqual(paths(await run(page([line]), html('2px solid #e4e4e7')), 'fail'), ['1:2 box.height']);
    assert.ok(paths(await run(page([line]), html('1px dashed #e4e4e7')), 'fail').includes('1:2 fill.background'));
  });

  it('밑선을 맞춘 글자는 반올림된 1px까지만 허용한다', async () => {
    const design = (counterAxisAlignItems: string) =>
      page([{ ...box('1:2', 0, { layoutMode: 'HORIZONTAL', counterAxisAlignItems, fills: [solid(238, 238, 238)], children: [text('1:3', 0, 10)] }), ...rect(0, 0, 200, 40) }]);
    const html = (top: number) => `<div data-figma-id="1:2" style="width:200px;height:40px;padding-top:${top}px;background:#eee"><p data-figma-id="1:3">Save</p></div>`;
    assert.deepEqual(paths(await run(design('BASELINE'), html(11)), 'fail'), []);
    assert.deepEqual(paths(await run(design('BASELINE'), html(12)), 'fail'), ['1:3 box.y']);
    assert.deepEqual(paths(await run(design('MIN'), html(11)), 'fail'), ['1:3 box.y']);
  });

  it('아이콘 선의 경계는 농도가 조금 달라도 통과하지만 색이나 굵기가 다르면 잡는다', async () => {
    const icon = { ...box('1:3', 0, { type: 'VECTOR', fills: [], strokes: [solid(24, 24, 27)] }), ...rect(0, 0, 20, 20) };
    const design = page([{ ...box('1:2', 0, { children: [icon] }), ...rect(0, 0, 20, 20) }]);
    // 선 하나는 픽셀에 딱 맞고 하나는 걸쳐서, 온전한 색과 섞인 색이 모두 있다.
    const html = (width: number, color = '#18181b') => `<svg data-figma-id="1:2" style="display:block" width="20" height="20" stroke="${color}">
      <path d="M4 2v16" stroke-width="2"/><path d="M8 10h10" stroke-width="${width}"/></svg>`;
    const failures = async (...line: [number, string?]) => paths(await run(design, html(...line), {}, {}, { image: await draw(html(1.7)) }), 'fail');
    assert.deepEqual(await failures(1.5), []);
    assert.deepEqual(await failures(1.7, '#27272a'), ['1:2 pixels']);
    assert.deepEqual(await failures(1), ['1:2 pixels']);
  });

  it('CSS로 그린 아이콘은 그림으로만 비교한다', async () => {
    const ring = { ...box('1:3', 0, { type: 'ELLIPSE', strokes: [solid(160, 160, 170)], strokeWeight: 1 }), ...rect(0, 0, 20, 20) };
    const design = page([{ ...box('1:2', 0, { fills: [solid(255, 255, 255)], children: [ring] }), ...rect(0, 0, 20, 20) }]);
    const html = (color: string, more = '') =>
      `<i data-figma-id="1:2" style="display:block;width:20px;height:20px;border:1px solid ${color};border-radius:99px;${more}"></i>`;
    const image = await draw(html('#a0a0aa'));
    assert.deepEqual(paths(await run(design, html('#a0a0aa'), {}, {}, { image }), 'fail'), []);
    assert.deepEqual(paths(await run(design, html('#f00'), {}, {}, { image }), 'fail'), ['1:2 pixels']);
    const shadowed = await run(design, html('#a0a0aa', 'box-shadow:0 0 0 9px red'), {}, {}, { image });
    assert.ok(paths(shadowed, 'fail').some((path) => path.startsWith('1:2 shadow')));
  });

  it('아이콘을 담은 상자의 모서리와 테두리는 그림 비교를 통과해도 수치로 잡는다', async () => {
    const icon = { ...box('1:3', 0, { type: 'VECTOR', fills: [solid(255, 255, 255)] }), ...rect(15, 15, 10, 10) };
    const holder = (width: number, height: number, fills: FigmaNode['fills'], shape = icon) =>
      page([{ ...box('1:2', 0, { fills, children: [shape] }), ...rect(0, 0, width, height) }]);
    const html = (width: number, height: number, style: string) => `<div data-figma-id="1:2" style="position:relative;width:${width}px;height:${height}px;${style}">
      <i style="position:absolute;left:15px;top:15px;width:10px;height:10px;background:#fff"></i></div>`;
    const failures = async (design: FigmaNode, width: number, height: number, style: string, change: string) =>
      paths(await run(design, html(width, height, style + change), {}, {}, { image: await draw(html(width, height, style)) }), 'fail');

    const blue = holder(40, 40, [solid(0, 0, 255)]);
    assert.equal((await failures(blue, 40, 40, 'background:#00f', ';border-radius:4px')).filter((path) => path.includes('radius')).length, 4);
    const line = ['1:2 border.bottom.width', '1:2 border.bottom.color'];
    const small = await failures(holder(40, 40, []), 40, 40, '', 'border-bottom:1px solid #eee');
    assert.deepEqual(small.filter((path) => path.includes('border')), line);
    const wide = holder(300, 200, [], { ...icon, fills: [], strokes: [solid(255, 255, 255)], strokeWeight: 1, ...rect(0, 0, 300, 200) });
    assert.deepEqual(await failures(wide, 300, 200, '', 'border-bottom:1px solid red'), line);
  });

  it('글자와 아이콘이 한 버튼에 있으면 글자 폭은 글자로 재고, 넓은 글자 칸이면 시작 위치로 잰다', async () => {
    const icon = (x: number) => ({ ...box('1:4', 10, { fills: [solid(255, 0, 0)] }), ...rect(x, 10, 20, 20) });
    const label = (width: number): FigmaNode => ({ ...text('1:3', 10, 10), ...rect(10, 10, width, 20), layoutSizingHorizontal: 'FILL', style: { ...text('', 0, 0).style, textAutoResize: 'HEIGHT' } });
    const button = (width: number, x: number) =>
      page([{ ...box('1:2', 0, { fills: [solid(255, 255, 255)], layoutMode: 'HORIZONTAL', children: [label(width), icon(x)] }), ...rect(0, 0, 200, 40) }]);
    const html = (style: string) => `<button data-figma-id="1:2 1:3" style="display:flex;align-items:center;width:200px;height:40px;border:0;background:#fff;color:#000;
      font:inherit;padding:0 10px;${style}">Save<i data-figma-id="1:4" style="width:20px;height:20px;background:red"></i></button>`;
    const snug = Math.ceil(textWidth);
    const hugging = button(snug, 10 + snug + 8);
    assert.deepEqual(paths(await run(hugging, html('gap:8px')), 'fail'), []);
    assert.deepEqual(paths(await run(hugging, html('gap:12px')), 'fail'), ['1:4 gap']);
    const shifted = await run(hugging, html('gap:8px;padding:0 11.5px'));
    assert.deepEqual(paths(shifted, 'fail'), ['1:3 box.x']);
    const wide = button(152, 170);
    assert.deepEqual(paths(await run(wide, html('justify-content:space-between')), 'fail'), []);
    assert.deepEqual(paths(await run(wide, html('gap:8px')), 'fail'), ['1:4 gap']);
  });

  it('폭이 정해진 글자는 시안의 정렬대로 놓였는지 비교한다', async () => {
    const aligned = (textAlignHorizontal: string): FigmaNode => ({
      ...text('1:2', 0, 0),
      ...rect(0, 0, 200, 20),
      layoutSizingHorizontal: 'FIXED',
      style: { ...text('', 0, 0).style, textAlignHorizontal, textAutoResize: 'HEIGHT' },
    });
    const html = (align: string) => `<p data-figma-id="1:2" style="width:200px;text-align:${align}">Save</p>`;
    for (const align of ['left', 'center', 'right']) {
      const design = page([aligned(align.toUpperCase())]);
      const same = await run(design, html(align));
      assert.deepEqual([paths(same, 'fail'), paths(same, 'unchecked')], [[], []]);
      assert.deepEqual(paths(await run(design, html(align === 'left' ? 'center' : 'left')), 'fail'), ['1:2 box.x']);
    }
  });

  it('말줄임되거나 글자만큼만 넓은 요소도 글자가 놓인 위치로 비교한다', async () => {
    const centered = (width: number): FigmaNode => ({
      ...text('1:2', 0, 0),
      ...rect(0, 0, width, 20),
      layoutSizingHorizontal: 'FIXED',
      style: { ...text('', 0, 0).style, textAlignHorizontal: 'CENTER', textAutoResize: 'HEIGHT' },
    });
    const clipped = (style: string) => `<p data-figma-id="1:2" style="width:20px;text-align:center;white-space:nowrap;${style}">Save</p>`;
    assert.deepEqual(paths(await run(page([centered(20)]), clipped('overflow:hidden;text-overflow:ellipsis')), 'fail'), []);
    assert.deepEqual(paths(await run(page([centered(20)]), clipped('')), 'fail'), ['1:2 box.x']);

    const shrunk = (justify: string) => `<div style="display:flex;width:200px;justify-content:${justify}"><p data-figma-id="1:2">Save</p></div>`;
    assert.deepEqual(paths(await run(page([centered(200)]), shrunk('center')), 'fail'), []);
    assert.deepEqual(paths(await run(page([centered(200)]), shrunk('start')), 'fail'), ['1:2 box.x']);
  });

  it('폭이 올림된 글자 뒤에서는 1px까지 허용하고 넘으면 잡는다', async () => {
    const title = { ...box('1:4', 0, { fills: [solid(255, 0, 0)] }), ...rect(50, 0, 60, 20) };
    const holder = { ...box('1:3', 0, { children: [title] }), ...rect(50, 0, 60, 20) };
    const row = (first: FigmaNode) => page([{ ...box('1:2', 0, { fills: [solid(255, 255, 255)], layoutMode: 'HORIZONTAL', children: [first, holder] }), ...rect(0, 0, 200, 40) }]);
    const html = (x: number) => `<div data-figma-id="1:2" style="position:relative;width:200px;height:40px;background:#fff">
      <b data-figma-id="1:4" style="position:absolute;left:${x}px;width:60px;height:20px;background:red"></b></div>`;
    assert.deepEqual(paths(await run(row(text('1:9', 0, 0)), html(49.1)), 'fail'), []);
    assert.deepEqual(paths(await run(row(text('1:9', 0, 0)), html(48.9)), 'fail'), ['1:4 box.x']);
    assert.deepEqual(paths(await run(row(box('1:9', 0)), html(49.1)), 'fail'), ['1:4 box.x']);
    const pinned = row(text('1:9', 0, 0));
    pinned.children![0]!.primaryAxisAlignItems = 'SPACE_BETWEEN';
    assert.deepEqual(paths(await run(pinned, html(49.1)), 'fail'), ['1:4 box.x']);
  });

  it('글자 안에 따로 연결한 글자가 있으면 빼고 재고, 연결하지 않았으면 함께 잰다', async () => {
    const html = '<h2 data-figma-id="1:2" style="display:flex;gap:6px;font:inherit">Save <span data-figma-id="1:3">Save</span></h2>';
    const inner = text('1:3', textWidth + 6, 0);
    assert.deepEqual(paths(await run(page([text('1:2', 0, 0), inner]), html), 'fail'), []);
    const both = await run(page([text('1:2', 0, 0), inner]), html, { '1:3': 'b' });
    assert.ok(paths(both, 'fail').includes('1:2 box.width'));
    assert.ok(paths(both, 'unchecked').includes('1:2 text'));
  });

  it('입력칸은 비어 있으면 안내 글자를, 채워져 있으면 입력한 글자를 비교한다', async () => {
    const design = page([text('1:2', 8, 11)]);
    const field = (attributes: string, color: string, padding = 8) => `<style>input::placeholder{color:${color}}</style>
      <input data-figma-id="1:2" ${attributes} style="display:block;width:200px;height:42.4px;border:0;background:none;padding:0 ${padding}px;font:inherit;color:#00f">`;
    const same = await run(design, field('placeholder="Save"', '#000'));
    assert.deepEqual([paths(same, 'fail'), paths(same, 'unchecked')], [[], []]);
    assert.deepEqual(paths(await run(design, field('placeholder="Save"', '#f00', 12)), 'fail'), ['1:2 box.x', '1:2 typography.color']);
    assert.deepEqual(paths(await run(design, field('placeholder="x" value="Save"', '#000')), 'fail'), ['1:2 typography.color']);
  });

  it('비교하지 못한 것이 남으면 통과가 아니라 확인 필요이고, 이유를 적으면 통과한다', async () => {
    const design = page([text('1:2', 0, 0), box('1:3', 100, { children: [text('1:4', 0, 100)] })]);
    const html = '<p data-figma-id="1:2" style="width:fit-content">Sa ve</p><p data-figma-id="1:3"></p>';
    const wrongText = page([{ ...text('1:2', 0, 0), characters: '저장' }]);
    const suspicious = await run(wrongText, '<p data-figma-id="1:2">Save</p>');
    assert.deepEqual([paths(suspicious, 'fail'), paths(suspicious, 'unchecked')], [[], ['1:2 text']]);
    assert.equal(verdictOf(suspicious), 'review');
    assert.match(renderReport(suspicious), /글자가 시안과 다름.*시안 "저장", 화면 "Save"[^]*확인 필요: /);
    const known = await run(wrongText, '<p data-figma-id="1:2">Save</p>', { '1:2': { skip: { text: '매번 바뀜' } } });
    assert.equal(verdictOf(known), 'pass');

    const missing = await run(design, html, { '1:3': { skip: '아직 만들지 않음' } });
    assert.deepEqual([missing.unmapped, paths(missing, 'note')], [[], ['1:3 layer']]);
  });

  it('시안 JSON 옆에 저장된 그림을 읽는다', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pxlint-'));
    t.after(() => rm(dir, { recursive: true }));
    const snapshot = join(dir, 'design.json');
    const icon = box('1:2', 0, { type: 'VECTOR', fills: [solid(0, 0, 0)] });
    await writeFile(snapshot, JSON.stringify({ document: page([icon]) }));
    const html = (color: string) => `<div data-figma-id="1:2" style="width:100px;height:40px;background:${color}"></div>`;
    await writeFile(join(dir, 'design.png'), await draw(html('#2a7')));
    assert.deepEqual(paths(await checkFiles({ url: urlOf(html('#2a7')), snapshot }), 'fail'), []);
    assert.deepEqual(paths(await checkFiles({ url: urlOf(html('#c33')), snapshot }), 'fail'), ['1:2 pixels']);
  });

  it('위치를 잴 기준이 없거나 매핑이 시안과 맞지 않으면 멈춘다', async () => {
    await assert.rejects(run({ ...page([]), id: '9:9' }, ''), /시안 전체\(Page, 9:9\).*0개 연결됨/);
    await assert.rejects(run(page([]), '', { '7:7': 'p' }), /연결되어 있습니다: 7:7/);
  });
});
