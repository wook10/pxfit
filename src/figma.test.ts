import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareSpecs } from './compare.ts';
import { parseFigmaUrl, toStyleSpec, type FigmaNode } from './figma.ts';

const solid = (r: number, g: number, b: number, extra = {}) => ({
  type: 'SOLID',
  blendMode: 'NORMAL',
  color: { r: r / 255, g: g / 255, b: b / 255, a: 1 },
  ...extra,
});
const gradient = {
  type: 'GRADIENT_LINEAR',
  blendMode: 'NORMAL',
  opacity: 0.5,
  gradientHandlePositions: [{ x: 0.5, y: -3e-17 }, { x: 0.5, y: 1 }, { x: 0, y: 0 }],
  gradientStops: [
    { position: 0, color: { r: 0, g: 0, b: 1, a: 1 } },
    { position: 0.125, color: { r: 1, g: 1, b: 1, a: 1 } },
  ],
};

const frame: FigmaNode = {
  id: '1:1',
  name: 'Page',
  type: 'FRAME',
  absoluteBoundingBox: { x: 1000, y: -500, width: 1440, height: 900 },
};
const card: FigmaNode = {
  id: '1:2',
  name: 'Card',
  type: 'FRAME',
  absoluteBoundingBox: { x: 1024, y: -460, width: 320, height: 120 },
  fills: [solid(255, 255, 255)],
};
const title: FigmaNode = {
  id: '1:3',
  name: 'Title',
  type: 'TEXT',
  absoluteBoundingBox: { x: 1040, y: -444, width: 80, height: 22.4 },
  fills: [solid(20, 17, 15)],
  style: { fontFamily: 'Pretendard', fontSize: 16, fontWeight: 600, lineHeightPx: 22.4, letterSpacing: -0.32 },
};

const read = (node: FigmaNode, changes: Partial<FigmaNode> = {}) => toStyleSpec({ ...node, ...changes }, frame);

describe('parseFigmaUrl', () => {
  it('파일 키와 레이어 ID를 꺼낸다', () => {
    const id = (path: string) => parseFigmaUrl(`https://www.figma.com/${path}`);
    assert.deepEqual(id('design/AbC1/Name?node-id=12-34&t=x'), { fileKey: 'AbC1', nodeId: '12:34' });
    assert.deepEqual(id('file/AbC1/Name?node-id=12%3A34'), { fileKey: 'AbC1', nodeId: '12:34' });
    assert.deepEqual(id('design/AbC1/branch/Br2/Name?node-id=1-2'), { fileKey: 'Br2', nodeId: '1:2' });
    assert.deepEqual(id('design/AbC1/Name?node-id=I12-34%3B56-78'), { fileKey: 'AbC1', nodeId: 'I12:34;56:78' });
  });

  it('레이어가 없거나 피그마가 아닌 링크는 거부한다', () => {
    for (const url of ['https://www.figma.com/design/AbC1/Name', 'https://notfigma.com/design/A/B?node-id=1-2', 'x']) {
      assert.throws(() => parseFigmaUrl(url), /피그마 디자인 링크가 아닙니다/);
    }
  });
});

describe('toStyleSpec', () => {
  it('상자를 프레임 기준 위치와 CSS 값으로 바꾼다', () => {
    assert.deepEqual(read(card), {
      box: { x: 24, y: 40, width: 320, height: 120 },
      radius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
      fill: { background: { r: 255, g: 255, b: 255, a: 1 } },
      opacity: 1,
      unsupported: {},
    });
  });

  it('글자 값의 소수점을 유지한다', () => {
    const spec = read(title, { layoutSizingHorizontal: 'HUG' });
    assert.equal(spec.hugsText, true);
    assert.equal(spec.fill, undefined);
    assert.deepEqual(spec.typography, {
      fontFamily: 'Pretendard',
      fontSize: 16,
      fontWeight: 600,
      lineHeight: 22.4,
      letterSpacing: -0.32,
      color: { r: 20, g: 17, b: 15, a: 1 },
    });
  });

  it('선 위치에 따라 CSS 상자 크기를 보정한다', () => {
    const stroke = { strokes: [solid(0, 0, 0)], strokeWeight: 2 };
    const box = (strokeAlign: FigmaNode['strokeAlign']) => read(card, { ...stroke, strokeAlign }).box;
    assert.deepEqual(box('INSIDE'), { x: 24, y: 40, width: 320, height: 120 });
    assert.deepEqual(box('CENTER'), { x: 23, y: 39, width: 322, height: 122 });
    assert.deepEqual(box('OUTSIDE'), { x: 22, y: 38, width: 324, height: 124 });
  });

  it('한쪽에만 있는 선은 그쪽 테두리만 만들고, 칠이 없는 선은 무시한다', () => {
    const sides = { individualStrokeWeights: { top: 0, right: 0, bottom: 1, left: 0 }, strokeWeight: 1 };
    assert.deepEqual(Object.keys(read(card, { ...sides, strokes: [solid(0, 0, 0)] }).border ?? {}), ['bottom']);
    assert.equal(read(card, { strokes: [], strokeWeight: 1, strokeAlign: 'OUTSIDE' }).border, undefined);
  });

  it('숨긴 칠은 빼고, 칠의 투명도는 색에 합친다', () => {
    const fills = [solid(0, 0, 0, { opacity: 0.5 }), solid(255, 0, 0, { visible: false })];
    assert.deepEqual(read(card, { fills }).fill?.background, { r: 0, g: 0, b: 0, a: 0.5 });
  });

  it('단색으로 나타낼 수 없는 칠은 이유와 함께 미검사로 남긴다', () => {
    const reason = (fills: FigmaNode['fills']) => read(card, { fills }).unsupported?.['fill.background'];
    assert.equal(reason([{ type: 'IMAGE', blendMode: 'NORMAL' }]), 'IMAGE');
    assert.equal(
      reason([gradient]),
      'GRADIENT_LINEAR (50%, 0%)에서 (50%, 100%)까지, rgba(0, 0, 255, 0.5) 0%, rgba(255, 255, 255, 0.5) 12.5%',
    );
    assert.equal(reason([solid(0, 0, 0), solid(0, 0, 0, { opacity: 0.5 })]), '여러 겹의 칠');
    assert.equal(reason([solid(0, 0, 0, { blendMode: 'MULTIPLY' })]), '혼합 모드(MULTIPLY)');
    assert.equal(reason([gradient, solid(0, 0, 0)]), undefined);
  });

  it('바깥, 안쪽 그림자를 구분하고 그 밖의 효과는 미검사로 남긴다', () => {
    const shadow = { visible: true, color: { r: 0, g: 0, b: 0, a: 0.1 }, offset: { x: 0, y: 4 }, radius: 12 };
    const effects = [
      { type: 'DROP_SHADOW', ...shadow },
      { type: 'INNER_SHADOW', ...shadow },
      { type: 'DROP_SHADOW', ...shadow, visible: false },
      { type: 'LAYER_BLUR', visible: true, radius: 4 },
    ];
    const spec = read(card, { effects });
    assert.deepEqual(spec.shadow?.map(({ inset, spread }) => [inset, spread]), [[false, 0], [true, 0]]);
    assert.deepEqual(Object.keys(spec.unsupported ?? {}), ['effect.LAYER_BLUR']);
    assert.ok(read(title, { effects }).unsupported?.shadow);
  });

  it('글자마다 다른 속성만 미검사로 남긴다', () => {
    const spec = read(title, {
      characterStyleOverrides: [0, 0, 7],
      styleOverrideTable: { 7: { fontWeight: 700 }, 8: { fontSize: 20 } },
    });
    assert.deepEqual(spec.unsupported, { 'typography.fontWeight': '글자마다 다름' });
  });

  it('도형과 마스크는 CSS 상자로 비교하지 않는다', () => {
    for (const changes of [{ type: 'VECTOR' }, { type: 'RECTANGLE', isMask: true }]) {
      const spec = read(card, changes);
      assert.equal(spec.fill, undefined);
      assert.deepEqual(Object.keys(spec.unsupported ?? {}), ['radius', 'fill', 'border']);
    }
  });

  it('도형의 칠과 선은 미검사 이유에 남긴다', () => {
    const icon = { type: 'VECTOR', strokes: [solid(165, 165, 170)], strokeWeight: 1.3499999046325684 };
    const reason = (fills: FigmaNode['fills']) => read(card, { ...icon, fills }).unsupported?.fill;
    assert.equal(reason([]), 'CSS 상자가 아닌 도형(VECTOR), 선 1.35px #a5a5aa');
    assert.equal(
      reason([solid(0, 0, 0, { opacity: 0.5 })]),
      'CSS 상자가 아닌 도형(VECTOR), 칠 rgba(0, 0, 0, 0.5), 선 1.35px #a5a5aa',
    );
  });

  it('위치로 비교할 수 없는 양쪽 정렬만 미검사로 남긴다', () => {
    const align = (textAlignHorizontal: string, textAutoResize: string) =>
      read(title, { style: { ...title.style, textAlignHorizontal, textAutoResize } }).unsupported;
    assert.deepEqual(align('JUSTIFIED', 'HEIGHT'), { 'typography.textAlign': 'JUSTIFIED' });
    assert.deepEqual(align('CENTER', 'HEIGHT'), {});
    assert.deepEqual(align('JUSTIFIED', 'WIDTH_AND_HEIGHT'), {});
  });

  it('비교 엔진이 시안과 다른 값을 잡는다', () => {
    const design = read(title);
    const { unsupported, ...rendered } = structuredClone(design);
    assert.equal(compareSpecs(design, rendered).status, 'pass');
    rendered.typography!.letterSpacing = 0;
    assert.equal(compareSpecs(design, rendered).status, 'fail');
  });
});
