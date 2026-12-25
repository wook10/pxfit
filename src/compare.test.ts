import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareSpecs } from './compare.ts';
import type { StyleSpec } from './spec.ts';

const rgba = (r: number, g: number, b: number, a = 1) => ({ r, g, b, a });
const line = { width: 1, color: rgba(29, 78, 216) };

const card: StyleSpec = {
  box: { x: 24, y: 40, width: 320, height: 120 },
  padding: { top: 16, right: 16, bottom: 16, left: 16 },
  gap: 8,
  radius: { topLeft: 12, topRight: 12, bottomRight: 12, bottomLeft: 12 },
  fill: { background: rgba(255, 255, 255) },
  border: { top: line, right: line, bottom: line, left: line },
  typography: {
    fontFamily: 'Pretendard',
    fontSize: 16,
    fontWeight: 600,
    lineHeight: 22.4,
    letterSpacing: -0.32,
    color: rgba(20, 17, 15),
  },
  shadow: [{ x: 0, y: 4, blur: 12, spread: 0, color: rgba(0, 0, 0, 0.1), inset: false }],
  opacity: 1,
};

function check(mutate: (rendered: Required<StyleSpec>) => void, design = card) {
  const rendered = structuredClone(card) as Required<StyleSpec>;
  mutate(rendered);
  return compareSpecs(design, rendered);
}

const failedPaths = (result: ReturnType<typeof compareSpecs>) =>
  result.findings.filter(({ status }) => status === 'fail').map(({ path }) => path);

describe('정상 예제', () => {
  it('같은 값이면 모두 통과한다', () => {
    const result = check(() => {});
    assert.equal(result.status, 'pass');
    assert.deepEqual([result.counts.fail, result.counts.unchecked], [0, 0]);
  });

  it('계산상 반올림과 배치 오차는 통과한다', () => {
    const result = check((r) => {
      r.typography.lineHeight = 22.4001;
      r.typography.fontFamily = 'pretendard';
      r.typography.color = rgba(20.4, 17, 15);
      r.fill.background = rgba(255, 255, 255, 0.996);
      r.box.x = 24.5;
      r.gap = 7.5;
    });
    assert.deepEqual(failedPaths(result), []);
  });

  it('부동소수점 오차로 경계값을 실패시키지 않는다', () => {
    assert.equal(compareSpecs({ gap: 0.6 }, { gap: 1.1 }).status, 'pass');
    assert.equal(compareSpecs({ gap: 1.7 }, { gap: 2.2 }).status, 'pass');
  });
});

describe('일부러 넣은 오류', () => {
  const defects: [string, string, (r: Required<StyleSpec>) => void][] = [
    ['글자 크기 1px', 'typography.fontSize', (r) => (r.typography.fontSize = 15)],
    ['굵기', 'typography.fontWeight', (r) => (r.typography.fontWeight = 500)],
    ['행간 소수점', 'typography.lineHeight', (r) => (r.typography.lineHeight = 22)],
    ['행간 normal', 'typography.lineHeight', (r) => delete r.typography.lineHeight],
    ['자간 소수점', 'typography.letterSpacing', (r) => (r.typography.letterSpacing = 0)],
    ['글꼴', 'typography.fontFamily', (r) => (r.typography.fontFamily = 'Arial')],
    ['글자색 1단계', 'typography.color', (r) => (r.typography.color = rgba(21, 17, 15))],
    ['배경 투명도', 'fill.background', (r) => (r.fill.background = rgba(255, 255, 255, 0.98))],
    ['모서리', 'radius.topLeft', (r) => (r.radius.topLeft = 11)],
    ['아래쪽 테두리만 누락', 'border.bottom.width', (r) => delete r.border.bottom],
    ['그림자 흐림', 'shadow.0.blur', (r) => (r.shadow[0]!.blur = 11)],
    ['안쪽 그림자', 'shadow.0.inset', (r) => (r.shadow[0]!.inset = true)],
    ['그림자 누락', 'shadow.0.blur', (r) => (r.shadow = [])],
    ['위치', 'box.x', (r) => (r.box.x = 24.6)],
    ['안쪽 여백', 'padding.left', (r) => (r.padding.left = 15)],
    ['간격', 'gap', (r) => (r.gap = 9)],
    ['투명도', 'opacity', (r) => (r.opacity = 0.99)],
  ];
  for (const [name, path, mutate] of defects) {
    it(`${name}: ${path}`, () => {
      const result = check(mutate);
      assert.equal(result.status, 'fail');
      assert.ok(failedPaths(result).includes(path));
    });
  }

  it('차이를 화면 − 시안으로 알려준다', () => {
    const result = check((r) => (r.padding.left = 12));
    assert.equal(result.findings.find(({ path }) => path === 'padding.left')?.delta, -4);
  });
});

describe('한쪽에만 있는 값', () => {
  it('시안에 없는 배경, 테두리, 그림자가 화면에 있으면 실패한다', () => {
    const { fill, border, shadow } = card;
    for (const extra of [{ fill }, { border }, { shadow }]) {
      assert.equal(compareSpecs({ opacity: 1 }, { opacity: 1, ...extra }).status, 'fail');
    }
  });

  it('시안에 없는 여백은 미검사로 남긴다', () => {
    const { padding, ...design } = card;
    const result = check(() => {}, design);
    assert.equal(result.status, 'pass');
    assert.equal(result.counts.unchecked, 4);
  });
});

describe('미검사', () => {
  it('비교할 수 없는 값은 하위 경로까지 한 번만 미검사로 표시한다', () => {
    const { border, ...rest } = card;
    const result = check(() => {}, { ...rest, unsupported: { border: '그라데이션' } });
    const found = result.findings.filter(({ path }) => path.startsWith('border'));
    assert.deepEqual(found, [{ path: 'border', status: 'unchecked', reason: '그라데이션' }]);
  });

  it('화면 쪽에서만 읽지 못한 값도 미검사다', () => {
    const result = check((r) => {
      delete r.fill.background;
      r.unsupported = { 'fill.background': '그라데이션' };
    });
    assert.deepEqual([result.counts.fail, result.counts.unchecked], [0, 1]);
  });

  it('비교한 값이 없으면 통과로 치지 않는다', () => {
    assert.equal(compareSpecs({}, {}).status, 'unchecked');
    assert.equal(compareSpecs({}, { gap: 8 }).status, 'unchecked');
  });
});

describe('허용 오차', () => {
  it('내용에 맞춰 늘어나는 글자 폭만 2px까지 허용한다', () => {
    const width = (value: number, hugsText: boolean) =>
      compareSpecs({ box: { width: 100 }, hugsText }, { box: { width: value } }).status;
    assert.equal(width(102, true), 'pass');
    assert.equal(width(102.1, true), 'fail');
    assert.equal(width(102, false), 'fail');
  });

  it('설정으로 바꾼 항목에만 적용한다', () => {
    const rendered = { gap: 9, typography: { fontSize: 15 } };
    const result = compareSpecs({ gap: 8, typography: { fontSize: 16 } }, rendered, { geometry: 1 });
    assert.deepEqual(failedPaths(result), ['typography.fontSize']);
  });
});
