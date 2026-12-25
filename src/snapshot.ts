import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseFigmaUrl, type FigmaNode, type FigmaRef } from './figma.ts';
import { renderSpec } from './render-spec.ts';

export interface Snapshot extends FigmaRef {
  lastModified: string;
  document: FigmaNode;
}

interface NodesResponse {
  lastModified: string;
  nodes: Record<string, { document: FigmaNode } | null>;
}

/** 시안을 받아 dir에 저장하고 파일 경로를 돌려준다. 같은 시안을 다시 받으면 덮어쓴다. */
export async function pull(url: string, token: string, dir: string): Promise<string> {
  const { fileKey, nodeId } = parseFigmaUrl(url);
  const response = await fetch(
    `https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`,
    { headers: { 'X-Figma-Token': token } },
  );
  if (!response.ok) throw new Error(describeFailure(response, await response.text()));

  const { lastModified, nodes } = (await response.json()) as NodesResponse;
  const document = nodes[nodeId]?.document;
  if (!document) throw new Error(`파일에 ${nodeId} 레이어가 없습니다`);

  const snapshot: Snapshot = { fileKey, nodeId, lastModified, document };
  await mkdir(dir, { recursive: true });
  // 윈도우 파일 이름에는 콜론을 쓸 수 없다.
  const path = join(dir, `${fileKey}_${nodeId.replace(/[:;]/g, '-')}.json`);
  await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`);
  return path;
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

function describeFailure({ status, headers }: Response, body: string): string {
  const retryAfter = headers.get('retry-after');
  const hint: Record<number, string> = {
    403: '토큰이 맞는지, 파일 읽기 권한이 있는지 확인하세요',
    404: '파일이 없거나 토큰 계정이 볼 수 없는 파일입니다',
    429: `호출 제한에 걸렸습니다${retryAfter ? `. ${retryAfter}초 뒤에 다시 시도하세요` : ''}`,
  };
  return `피그마 API ${status}: ${hint[status] ?? '요청이 실패했습니다'}\n피그마 응답: ${body}`;
}
