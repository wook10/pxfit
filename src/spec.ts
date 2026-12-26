export interface RGBA {
  /** r, g, b는 0–255, a는 0–1 */
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface Shadow {
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: RGBA;
  inset: boolean;
}

export interface BorderSide {
  width: number;
  color: RGBA;
}

/**
 * 피그마와 브라우저 값을 함께 담는 형식. 길이는 모두 px 숫자다.
 * 보이지 않는 배경, 테두리, 그림자는 투명색이나 0으로 채우지 않고 비워 둔다.
 */
export interface StyleSpec {
  /** x, y는 기준 요소에서 잰 거리 */
  box?: { x?: number; y?: number; width?: number; height?: number };
  /** padding과 gap은 CSS 속성값이 아니라 화면에서 잰 거리 */
  padding?: { top?: number; right?: number; bottom?: number; left?: number };
  gap?: number;
  radius?: { topLeft?: number; topRight?: number; bottomRight?: number; bottomLeft?: number };
  fill?: { background?: RGBA };
  border?: { top?: BorderSide; right?: BorderSide; bottom?: BorderSide; left?: BorderSide };
  typography?: {
    /** 따옴표를 뺀 첫 번째 글꼴 이름 */
    fontFamily?: string;
    fontSize?: number;
    fontWeight?: number;
    lineHeight?: number;
    letterSpacing?: number;
    color?: RGBA;
  };
  /** CSS box-shadow처럼 위에 그려지는 것부터 */
  shadow?: Shadow[];
  opacity?: number;

  /** 글자 폭에 따라 상자 폭이 달라지는지 */
  hugsText?: boolean;
  /** 읽었지만 이 형식으로 표현할 수 없는 값. 경로 → 이유 (예: "fill.background" → "그라데이션") */
  unsupported?: Record<string, string>;
  /** 일부러 비교하지 않는 값. 경로 → 이유 */
  excluded?: Record<string, string>;
  /** 피그마가 시안 값을 반올림해서 생긴 오차. 경로 → 더 허용할 px */
  slack?: Record<string, number>;
}

export type Leaf = number | string | boolean | RGBA;

export function isRGBA(value: unknown): value is RGBA {
  return typeof value === 'object' && value !== null && 'r' in value && 'g' in value && 'b' in value && 'a' in value;
}

/** 값마다 "shadow.0.blur" 같은 경로를 붙여 펼친다. */
export function flattenSpec({ hugsText, unsupported, excluded, slack, ...styles }: StyleSpec): Map<string, Leaf> {
  const leaves = new Map<string, Leaf>();
  const walk = (value: unknown, path: string) => {
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean' || isRGBA(value)) {
      leaves.set(path, value);
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) walk(child, path ? `${path}.${key}` : key);
    }
  };
  walk(styles, '');
  return leaves;
}

export function formatColor({ r, g, b, a }: RGBA): string {
  if (a < 1) return `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
  return `#${[r, g, b].map((channel) => Math.round(channel).toString(16).padStart(2, '0')).join('')}`;
}
