import { readFile } from 'node:fs/promises';

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import packageJson from '../package.json' with { type: 'json' };
import { checkFiles, type CheckResult } from './check.ts';
import { listFixes } from './fixes.ts';
import { renderSpec } from './render-spec.ts';
import type { Snapshot } from './snapshot.ts';

const INSTRUCTIONS = `피그마 시안과 브라우저에 그려진 화면의 수치를 비교한다.
1. spec으로 시안의 수치와 레이어 ID를 읽는다.
2. 화면 요소에 data-figma-id="<레이어 ID>"를 넣는다. 시안 전체에 해당하는 요소는 꼭 연결한다.
3. check로 비교하고 fixes를 앞에서부터 고친 뒤 다시 check한다. 글꼴이나 글자 값을 고치면 뒤의 크기와 위치도 맞을 수 있다.
4. status가 pass이고 unmapped가 비면 끝난 것이다. unmapped와 unchecked는 검사하지 않은 것이므로 통과했다고 말하지 않는다.
실패를 없애려고 연결을 빼거나 skip, fonts를 쓰지 않는다. 시안과 일부러 다르게 만든 값이면 사용자에게 먼저 묻는다.`;

const snapshot = z.string().describe('저장된 시안 JSON의 경로. 예: pxlint/<파일>.json. 없으면 사용자가 pxlint pull로 저장해야 한다');

export function serveMcp() {
  serveStdio(createServer);
}

function createServer(): McpServer {
  const server = new McpServer({ name: 'pxlint', version: packageJson.version }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'spec',
    {
      title: '시안 수치 읽기',
      description: '저장된 피그마 시안의 크기, 간격, 글자, 색과 레이어 ID를 마크다운으로 돌려준다. 화면을 만들거나 요소를 연결하기 전에 쓴다.',
      inputSchema: z.object({ snapshot }),
      annotations: { readOnlyHint: true },
    },
    async (input) => text(renderSpec(JSON.parse(await readFile(input.snapshot, 'utf8')) as Snapshot)),
  );

  server.registerTool(
    'check',
    {
      title: '시안과 화면 비교',
      description:
        '실행 중인 화면을 브라우저로 재서 시안과 비교하고, 고칠 값의 목록(fixes)을 돌려준다. ' +
        'expected는 시안 값, actual은 화면 값이다. 코드를 고친 뒤 다시 불러 통과했는지 확인한다.',
      inputSchema: z.object({
        url: z.url().describe('화면 주소. 예: http://localhost:3000'),
        snapshot,
        viewport: z
          .object({ width: z.int().positive(), height: z.int().positive() })
          .optional()
          .describe('브라우저 크기. 기본값은 시안 크기이고, 시안이 화면의 일부면 전체 화면 크기를 넣는다'),
        map: z.string().optional().describe('레이어 ID와 셀렉터를 짝지은 JSON 파일의 경로'),
        fonts: z
          .record(z.string(), z.string())
          .optional()
          .describe('사용자가 일부러 바꿔 쓰는 글꼴. 예: {"Noto Sans KR": "Pretendard"}'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ url, viewport, map, fonts, ...input }) => {
      const result = await checkFiles({ url, snapshotPath: input.snapshot, mapPath: map, viewport, fonts });
      return text(JSON.stringify(summarize(result), null, 2));
    },
  );
  return server;
}

function summarize(result: CheckResult) {
  const { counts, layers, unmapped } = result;
  return {
    status: counts.fail > 0 ? 'fail' : 'pass',
    counts,
    fixes: listFixes(result),
    unchecked: layers.flatMap(({ id, name, findings }) =>
      findings
        .filter(({ status }) => status === 'unchecked')
        .map(({ path, reason }) => ({ layer: `${name} (${id})`, path, reason })),
    ),
    unmapped: unmapped.map(({ id, name }) => `${name} (${id})`),
  };
}

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] };
}
