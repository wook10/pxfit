import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

import { isDrawn, isGraphic, parseFigmaUrl, type FigmaNode, type FigmaPaint, type FigmaRef } from './figma.ts';
import { hashText } from './figma-script.ts';
import { pngSize } from './pixels.ts';
import { renderSpec } from './render-spec.ts';

export interface Snapshot extends FigmaRef {
  lastModified: string;
  document: FigmaNode;
}

interface NodesResponse {
  lastModified: string;
  nodes: Record<string, { document: FigmaNode } | null>;
}

export const NO_TOKEN = '피그마 토큰이 없습니다. 이 폴더의 .env 파일에 FIGMA_TOKEN=<토큰>을 적거나 환경 변수로 넣어 주세요';

/** 환경 변수, 없으면 .env의 FIGMA_TOKEN. 프로젝트의 다른 값까지 적용되지 않게 토큰만 꺼낸다. */
export async function readToken(path = '.env'): Promise<string | undefined> {
  if (process.env.FIGMA_TOKEN) return process.env.FIGMA_TOKEN;
  if (!existsSync(path)) return undefined;
  // 윈도우 편집기가 앞에 붙이는 BOM이 있으면 첫 줄의 이름을 읽지 못한다.
  return parseEnv((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')).FIGMA_TOKEN;
}

/** 시안을 받아 dir에 저장하고 파일 경로를 돌려준다. 같은 시안을 다시 받으면 덮어쓴다. */
export async function pull(url: string, token: string, dir: string): Promise<string> {
  const { fileKey, nodeId } = parseFigmaUrl(url);
  const ids = encodeURIComponent(nodeId);
  const { lastModified, nodes } = await callApi<NodesResponse>(`files/${fileKey}/nodes?ids=${ids}`, token);
  const document = nodes[nodeId]?.document;
  if (!document) throw new Error(`파일에 ${nodeId} 레이어가 없습니다`);

  const image = hasGraphic(document)
    ? await downloadImage(`images/${fileKey}?ids=${ids}&format=png&scale=1&use_absolute_bounds=true`, nodeId, token)
    : undefined;

  return save({ fileKey, nodeId, lastModified, document }, image, dir);
}

/** readScript를 피그마에서 실행한 결과를 pull과 같은 파일로 저장한다. */
export async function saveDesign(url: string, output: string, imageUrl: string | undefined, dir: string): Promise<string> {
  const { fileKey, nodeId } = parseFigmaUrl(url);
  const document = parseOutput(output);
  if (document.id !== nodeId) throw new Error(`링크는 ${nodeId} 레이어인데 읽은 시안은 ${document.id} 레이어입니다`);
  if (hasGraphic(document) && !imageUrl) {
    throw new Error('아이콘이나 이미지가 있는 시안입니다. 시안 전체를 1배율 PNG로 내보낸 주소를 image_url에 넣으세요');
  }
  const image = imageUrl ? await downloadExport(imageUrl, document) : undefined;
  return save({ fileKey, nodeId, lastModified: `알 수 없음(${new Date().toISOString()}에 읽음)`, document }, image, dir);
}

async function save(snapshot: Snapshot, image: Buffer | undefined, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  // 윈도우 파일 이름에는 콜론을 쓸 수 없다.
  const path = join(dir, `${snapshot.fileKey}_${snapshot.nodeId.replace(/[:;]/g, '-')}.json`);
  await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`);
  if (image) await writeFile(imagePathOf(path), image);
  else await rm(imagePathOf(path), { force: true });
  return path;
}

type CompactNode = Omit<FigmaNode, 'fills' | 'strokes' | 'children'> & {
  fills?: (string | FigmaPaint)[];
  strokes?: (string | FigmaPaint)[];
  children?: CompactNode[];
};

function parseOutput(output: string): FigmaNode {
  let parsed = JSON.parse(output) as { hash: string; document: CompactNode } | { text: string }[];
  // 파일로 저장된 도구 결과는 [{ type, text }] 모양일 수 있다.
  if (Array.isArray(parsed)) parsed = JSON.parse(parsed[0]?.text ?? '') as { hash: string; document: CompactNode };
  if (!parsed.document || hashText(JSON.stringify(parsed.document)) !== parsed.hash) {
    throw new Error('피그마에서 읽은 결과와 내용이 다릅니다. 결과를 고치거나 줄이지 말고 그대로 넣으세요');
  }
  return expand(parsed.document);
}

function expand({ fills, strokes, children, ...node }: CompactNode): FigmaNode {
  return {
    ...node,
    ...(fills && { fills: fills.map(expandPaint) }),
    ...(strokes && { strokes: strokes.map(expandPaint) }),
    ...(children && { children: children.map(expand) }),
  };
}

function expandPaint(paint: string | FigmaPaint): FigmaPaint {
  if (typeof paint !== 'string') return paint;
  const channel = (start: number) => parseInt(paint.slice(start, start + 2), 16) / 255;
  return { type: 'SOLID', blendMode: 'NORMAL', color: { r: channel(1), g: channel(3), b: channel(5), a: 1 } };
}

/** 시안 JSON과 함께 저장한 시안 그림의 경로 */
export function imagePathOf(snapshotPath: string): string {
  return `${snapshotPath.replace(/\.json$/, '')}.png`;
}

/** dir에 저장된 시안마다 수치 명세를 만들고 파일 경로를 돌려준다. */
export async function writeSpecs(dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  return Promise.all(
    files.map(async (name) => {
      const snapshot = JSON.parse(await readFile(join(dir, name), 'utf8')) as Snapshot;
      const path = join(dir, name.replace(/\.json$/, '.md'));
      await writeFile(path, renderSpec(snapshot));
      return path;
    }),
  );
}

function hasGraphic(node: FigmaNode): boolean {
  return isDrawn(node) && (isGraphic(node) || (node.children ?? []).some(hasGraphic));
}

async function callApi<T>(path: string, token: string): Promise<T> {
  const response = await fetch(`https://api.figma.com/v1/${path}`, { headers: { 'X-Figma-Token': token } });
  if (!response.ok) throw new Error(describeFailure(response, await response.text()));
  return (await response.json()) as T;
}

async function downloadImage(path: string, nodeId: string, token: string): Promise<Buffer> {
  const { images } = await callApi<{ images: Record<string, string | null> }>(path, token);
  const url = images[nodeId];
  if (!url) throw new Error(`피그마가 ${nodeId} 레이어를 그림으로 만들지 못했습니다`);
  return fetchImage(url);
}

async function downloadExport(url: string, { absoluteBoundingBox: box }: FigmaNode): Promise<Buffer> {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' || !/(^|\.)figma\.com$/.test(hostname)) throw new Error(`피그마가 준 그림 주소가 아닙니다: ${url}`);
  const image = await fetchImage(url);
  const { width, height } = pngSize(image);
  if (!box || Math.abs(width - box.width) > 1 || Math.abs(height - box.height) > 1) {
    throw new Error(`그림 크기(${width}×${height})가 시안 크기(${box?.width}×${box?.height})와 다릅니다. 1배율 PNG인지 확인하세요`);
  }
  return image;
}

async function fetchImage(url: string): Promise<Buffer> {
  // 피그마 API가 아닌 저장소 주소이므로 토큰을 보내지 않는다.
  const response = await fetch(url);
  if (!response.ok) throw new Error(`시안 그림을 받지 못했습니다(${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

function describeFailure({ status, headers }: Response, body: string): string {
  const retryAfter = headers.get('retry-after');
  const hint: Record<number, string> = {
    403: '토큰이 맞는지, 파일 읽기 권한이 있는지 확인하세요',
    404: '파일이 없거나 토큰 계정이 볼 수 없는 파일입니다',
    429: `호출 제한에 걸렸습니다${retryAfter ? `. ${retryAfter}초 뒤에 다시 시도하세요` : ''}`,
  };
  return `피그마 API ${status}: ${hint[status] ?? '요청이 실패했습니다'}\n피그마 응답: ${body}`;
}
