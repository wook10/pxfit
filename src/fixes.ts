import type { CheckResult } from './check.ts';
import { format } from './report.ts';
import { isRGBA, type Leaf } from './spec.ts';

/** 화면을 시안에 맞추려고 고칠 값 하나 */
export interface Fix {
  layer: string;
  selector: string;
  /** 자동으로 찾은 요소면 true. 요소가 맞는지 확인하고 고친다. */
  autoLinked?: true;
  /** 고칠 CSS 속성. 위치와 간격처럼 속성 하나로 정해지지 않으면 무엇을 잰 값인지 적는다. */
  css: string;
  expected?: string;
  actual?: string;
  note?: string;
}

/** 앞의 것을 고치면 뒤의 것도 함께 맞을 수 있는 순서 */
const ORDER = [/^selector$/, /^typography\.fontFamily$/, /^(typography|border)\./, /^(fill|radius|shadow|opacity)/, /^box\.(width|height)$/];

export function listFixes({ layers }: CheckResult): Fix[] {
  return layers
    .flatMap(({ id, name, selector, isAutoLinked, origin, findings }) =>
      findings
        .filter(({ status }) => status === 'fail')
        .map(({ path, design, rendered, reason }) => {
          const isDistance = ['box.x', 'box.y', 'gap'].includes(path);
          const fix: Fix = {
            layer: `${name} (${id})`,
            selector,
            ...(isAutoLinked && { autoLinked: true }),
            css: cssName(path),
            expected: cssValue(path, design),
            actual: cssValue(path, rendered),
            note: reason ?? (isDistance ? `기준: ${origin}` : undefined),
          };
          return { fix, rank: rankOf(path) };
        }),
    )
    .sort((a, b) => a.rank - b.rank)
    .map(({ fix }) => fix);
}

function rankOf(path: string): number {
  const index = ORDER.findIndex((pattern) => pattern.test(path));
  return index === -1 ? ORDER.length : index;
}

const CSS_NAMES: Record<string, string> = {
  selector: '요소 연결',
  'box.x': '가로 위치',
  'box.y': '세로 위치',
  gap: '앞 요소와의 간격',
  pixels: '그림',
  'fill.background': 'background-color',
};

function cssName(path: string): string {
  const known = CSS_NAMES[path];
  if (known) return known;
  const [group, key = '', part = ''] = path.split('.');
  if (group === 'radius') return `border-${kebab(key)}-radius`;
  if (group === 'border') return `border-${key}-${part}`;
  if (group === 'shadow') return `box-shadow ${Number(key) + 1}번째의 ${part}`;
  return kebab(key || path);
}

function kebab(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function cssValue(path: string, value: Leaf | undefined): string | undefined {
  if (value === undefined) return undefined;
  const isLength = typeof value === 'number' && !/opacity$|fontWeight$/.test(path);
  return isRGBA(value) || !isLength ? format(value) : `${format(value)}px`;
}
