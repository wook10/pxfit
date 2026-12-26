import { verdictOf, type CheckResult, type LayerResult, type Verdict } from './check.ts';
import type { Finding, Status } from './compare.ts';
import type { Rect } from './measure.ts';
import { pngSize } from './pixels.ts';
import { countAutoLinked, format, VERDICTS } from './report.ts';
import { formatColor, isRGBA, type Leaf } from './spec.ts';

export interface Screen {
  url: string;
  /** 시안 파일, 화면 크기, 상태처럼 화면을 구분하는 정보 */
  details: string;
  /** 검사하지 못했으면 그 이유 */
  outcome: CheckResult | string;
}

/** 그림까지 담은, 파일 하나로 열리는 HTML */
export function renderHtml(screens: Screen[]): string {
  const verdicts = screens.map(verdictOfScreen);
  const worst = (['fail', 'review'] as const).find((verdict) => verdicts.includes(verdict)) ?? 'pass';
  return `<!doctype html>
<html lang="ko">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${VERDICTS[worst]} · pxlint</title>
<style>${CSS}</style>
<header>
  <h1>pxlint 검사 결과</h1>
  <p>화면 ${screens.length}개 중 ${countVerdicts(screens)}</p>
  ${screens.length > 1 ? `<ul>${screens.map((screen, i) => `<li>${badge(screen)} <a href="#s${i}">${escape(screen.url)}</a> <small>${escape(screen.details)}</small></li>`).join('')}</ul>` : ''}
</header>
${screens.map(renderScreen).join('\n')}
</html>
`;
}

export function verdictOfScreen({ outcome }: Screen): Verdict {
  return typeof outcome === 'string' ? 'fail' : verdictOf(outcome);
}

export function countVerdicts(screens: Screen[]): string {
  return (['pass', 'review', 'fail'] as const)
    .map((verdict) => `${VERDICTS[verdict]} ${screens.filter((screen) => verdictOfScreen(screen) === verdict).length}`)
    .join(', ');
}

function renderScreen(screen: Screen, index: number): string {
  const { url, details, outcome } = screen;
  const heading = `<h2>${badge(screen)} ${escape(url)}</h2><p><small>${escape(details)}</small></p>`;
  if (typeof outcome === 'string') {
    return `<section id="s${index}">${heading}<p>검사하지 못함. ${escape(outcome)}</p></section>`;
  }

  const { counts, layers, unmapped, unmappedOther, images } = outcome;
  const failures = layers.filter(({ findings }) => findings.some(({ status }) => status === 'fail'));
  const reasons = (wanted: Status) =>
    layers.flatMap(({ id, name, findings }) =>
      findings
        .filter(({ status }) => status === wanted)
        .map(({ path, reason }) => `<li>${escape(`${name} (${id}) ${path}: ${reason}`)}</li>`),
    );
  const picture = (of: 'design' | 'rendered', title: string) => {
    const image = images[of];
    // 시안이 화면의 일부일 수 있으므로 시안 전체와 연결된 자리만 보여준다.
    const frame = layers[0]?.boxes?.[of];
    if (!image || !frame) return '';
    const whole = pngSize(image);
    const background = { x: -frame.x, y: -frame.y, ...whole };
    const marks = failures.map((layer, i) => (layer.boxes ? mark(layer.boxes[of], frame, `s${index}-${i}`, i + 1, layer.name) : ''));
    return `<figure><figcaption>${title}</figcaption>
      <div class="picture" style="max-width:${frame.width}px;aspect-ratio:${frame.width}/${frame.height}">
      <div class="clip"><div class="${of}" style="${place(background, frame)}"></div></div>${marks.join('')}</div></figure>`;
  };
  // 그림은 여러 번 쓰므로 변수에 한 번만 담는다.
  const variable = (of: 'design' | 'rendered', image: Buffer) => `--${of}:url(data:image/png;base64,${image.toString('base64')})`;
  const variables = [variable('rendered', images.rendered), ...(images.design ? [variable('design', images.design)] : [])];

  return `<section id="s${index}" style="${variables.join(';')}">${heading}
  <p>통과 ${counts.pass} · 실패 ${counts.fail} · 미검사 ${counts.unchecked} · 참고 ${counts.note} · 자동 연결 ${countAutoLinked(outcome)} · 연결 안 된 레이어 ${unmapped.length} (빈 묶음 ${unmappedOther})</p>
  <div class="pictures">${picture('design', '시안')}${picture('rendered', '화면')}</div>
  ${images.design ? '' : '<p><small>저장된 시안 그림이 없어 화면만 보여줍니다.</small></p>'}
  ${failures.map((layer, i) => renderFailure(layer, `s${index}-${i}`, i + 1, images)).join('\n')}
  ${foldable('미검사 (직접 확인해야 함)', reasons('unchecked'))}
  ${foldable('연결 안 됨 (직접 확인해야 함)', unmapped.map(({ id, name }) => `<li>${escape(`${name} (${id})`)}</li>`))}
  ${foldable('참고 (이유가 있어 비교하지 않음)', reasons('note'))}
</section>`;
}

function renderFailure({ id, name, selector, isAutoLinked, origin, findings, boxes }: LayerResult, anchor: string, number: number, images: CheckResult['images']): string {
  const failed = findings.filter(({ status }) => status === 'fail');
  const isPictureWrong = failed.some(({ path }) => path === 'pixels');
  return `<article id="${anchor}"><h3><b>${number}</b> ${escape(name)} <small>${escape(id)} · <code>${escape(selector)}</code>${isAutoLinked ? ' · 자동 연결' : ''}</small></h3>
  <div class="scroll"><table><thead><tr><th>항목<th>시안<th>화면<th>차이</thead>
  <tbody>${failed.map((finding) => renderFinding(finding, origin)).join('')}</tbody></table></div>
  ${isPictureWrong && boxes && images.design ? `<div class="crops">${crop('design', '시안', images.design, boxes)}${crop('rendered', '화면', images.rendered, boxes)}</div>` : ''}
</article>`;
}

function renderFinding({ path, design, rendered, delta, reason }: Finding, origin: string | undefined): string {
  const difference = delta === undefined ? '' : `${delta > 0 ? '+' : ''}${format(delta)}`;
  const from = origin && ['box.x', 'box.y', 'gap'].includes(path) ? `기준: ${origin}` : '';
  const note = [difference, reason ?? '', from].filter(Boolean).join(' · ');
  return `<tr><td><code>${escape(path)}</code><td>${value(design)}<td>${value(rendered)}<td>${escape(note)}`;
}

function value(leaf: Leaf | undefined): string {
  if (leaf === undefined) return '–';
  const swatch = isRGBA(leaf) ? `<i style="background:${formatColor(leaf)}"></i>` : '';
  return swatch + escape(format(leaf));
}

/** 줄여서 보여도 맞도록 자리를 whole에 대한 비율로 적는다. */
function place({ x, y, width, height }: Rect, whole: { width: number; height: number }): string {
  const percent = (length: number, of: number) => `${((length / of) * 100).toFixed(3)}%`;
  return `left:${percent(x, whole.width)};top:${percent(y, whole.height)};width:${percent(width, whole.width)};height:${percent(height, whole.height)}`;
}

function mark(box: Rect, frame: Rect, anchor: string, number: number, name: string): string {
  const position = place({ ...box, x: box.x - frame.x, y: box.y - frame.y }, frame);
  return `<a href="#${anchor}" style="${position}" title="${escape(name)}"><b>${number}</b></a>`;
}

/** 작은 아이콘은 키우고 큰 그림은 줄여서 보여준다. */
function crop(of: 'design' | 'rendered', title: string, image: Buffer, boxes: NonNullable<LayerResult['boxes']>): string {
  const { width, height } = boxes.design;
  const { x, y } = boxes[of];
  const longest = Math.max(width, height, 1);
  const scale = longest < 160 ? Math.floor(160 / longest) : Math.min(1, 320 / longest);
  const px = (length: number) => `${Math.round(length * scale)}px`;
  const style = `width:${px(width)};height:${px(height)};background-size:${px(pngSize(image).width)};background-position:${px(-Math.round(x))} ${px(-Math.round(y))}`;
  return `<figure><figcaption>${title}</figcaption><div class="${of}" style="${style}"></div></figure>`;
}

function foldable(title: string, items: string[]): string {
  return items.length > 0 ? `<details><summary>${title} ${items.length}</summary><ul>${items.join('')}</ul></details>` : '';
}

function badge(screen: Screen): string {
  const verdict = verdictOfScreen(screen);
  return `<span class="badge ${verdict}">${VERDICTS[verdict]}</span>`;
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

const CSS = `
:root { color-scheme: light dark; --line: light-dark(#ddd, #444); --red: light-dark(#c5221f, #ff8a80); --green: light-dark(#137333, #81c995); --amber: light-dark(#8a5a00, #fdd663) }
* { box-sizing: border-box }
body { font: 15px/1.6 system-ui, sans-serif; max-width: 1200px; margin: 0 auto; padding: 24px 16px; overflow-wrap: anywhere }
h1 { font-size: 22px; margin: 0 } h2 { font-size: 18px; margin: 0 } h3 { font-size: 15px; margin: 0 0 8px }
p { margin: 4px 0 } small { opacity: .75; font-weight: 400 } header ul { padding: 0; list-style: none }
section { border-top: 1px solid var(--line); margin-top: 24px; padding-top: 24px }
article { border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin: 12px 0; scroll-margin-top: 16px }
article:target { outline: 2px solid var(--red) }
.badge { font-size: 13px; font-weight: 700; border: 1px solid; border-radius: 4px; padding: 1px 6px } .fail { color: var(--red) } .pass { color: var(--green) } .review { color: var(--amber) }
.scroll { overflow-x: auto } table { border-collapse: collapse; width: 100%; overflow-wrap: normal } th, td { text-align: left; padding: 4px 12px 4px 0; border-top: 1px solid var(--line) } thead th { border: 0; font-size: 13px }
td i { display: inline-block; width: 14px; height: 14px; border: 1px solid var(--line); vertical-align: -2px; margin-right: 6px }
.pictures, .crops { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; margin: 12px 0 } figure { margin: 0 } .pictures figure { flex: 1 1 280px; min-width: 0 } .pictures figcaption { margin-bottom: 18px }
figcaption { font-size: 13px; font-weight: 700 }
.picture { position: relative; outline: 1px solid var(--line) } .clip { position: absolute; inset: 0; overflow: hidden } .clip div { position: absolute; background-size: 100% 100% } .crops div { outline: 1px solid var(--line); image-rendering: pixelated }
.design { background-image: var(--design) } .rendered { background-image: var(--rendered) }
.picture a { position: absolute; border: 2px solid #d93025 } .picture a:hover, .picture a:focus-visible { background: #d9302533 }
.picture b, h3 b { background: #d93025; color: #fff; font-size: 12px; line-height: 18px; min-width: 18px; padding: 0 4px; text-align: center } .picture b { position: absolute; left: -2px; bottom: 100% } h3 b { display: inline-block }
summary { cursor: pointer; margin-top: 12px }
`;
