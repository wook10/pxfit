import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import { checkFiles, verdictOf, type CheckResult } from './check.ts';
import type { Status } from './compare.ts';
import { checkInput, CONFIG_PATH, DIR, snapshotInput } from './config.ts';
import { parseFigmaUrl } from './figma.ts';
import { readScript } from './figma-script.ts';
import { listFixes } from './fixes.ts';
import { renderSpec } from './render-spec.ts';
import { NO_TOKEN, pull, readToken, saveDesign, type Snapshot } from './snapshot.ts';

const INSTRUCTIONS = `피그마 시안과 브라우저에 그려진 화면의 수치를 비교한다.
피그마 링크를 받았는데 저장된 시안이 없거나 시안이 바뀌었으면 pull로 저장한다. 토큰이 없다고 나오면 사용자에게 .env에 FIGMA_TOKEN을 직접 적어 달라고 한다. 토큰을 대화에 붙여넣게 하거나 .env를 열어 보지 않는다. 사용자가 토큰을 쓰지 않겠다고 하고 피그마 MCP가 연결되어 있으면 design_script와 save_design으로 저장한다.
1. spec으로 시안의 수치와 레이어 ID를 읽는다.
2. 글자, 크기, 자리가 맞는 요소는 check가 스스로 찾아 연결하므로 먼저 연결하지 않아도 된다.
3. check로 비교하고 fixes를 앞에서부터 고친 뒤 다시 check한다. 글꼴이나 글자 값을 고치면 뒤의 크기와 위치도 맞을 수 있다. autoLinked가 있는 항목은 셀렉터의 요소가 그 레이어가 맞는지 코드에서 확인하고, 다른 요소면 값을 고치지 말고 맞는 요소에 data-figma-id="<레이어 ID>"를 넣는다.
4. ${CONFIG_PATH}이 있으면 배열의 항목마다 그대로 check에 넣어 모두 확인한다. PC를 고치다 모바일이 틀어질 수 있다.
5. status가 pass면 끝난 것이다. review면 unmapped와 unchecked를 하나씩 처리한다. unmapped는 화면 요소에 data-figma-id를 넣어 연결하고, 연결이 잘못됐으면 고치고, 비교할 수 없는 것은 사용자에게 알린다. review를 통과했다고 말하지 않는다.
notes는 이유가 있어 비교하지 않은 값이다. 이미지와 그라데이션은 비교하지 않으므로 직접 확인해야 한다고 알린다.
hover나 focus를 넣어 검사했으면 :hover, :focus-visible 스타일을 고친다. border로 표시된 값은 outline으로 그린 선일 수 있다.
css가 "그림"이면 아이콘이 시안 그림과 다르다는 뜻이다. SVG의 모양과 색을 확인한다.
실패를 없애려고 연결을 빼거나 skip, fonts를 쓰지 않는다. 시안과 일부러 다르게 만든 값이면 사용자에게 먼저 묻는다.`;

const figmaUrl = z.url().describe('비교할 프레임을 선택하고 복사한 피그마 링크. node-id가 있어야 한다');

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

export function serveMcp() {
  serveStdio(createServer);
}

function createServer(): McpServer {
  const server = new McpServer({ name: 'pxlint', version }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'pull',
    {
      title: '피그마에서 시안 받기',
      description: `피그마 링크의 시안을 받아 ${DIR} 폴더에 저장하고 파일 경로를 돌려준다. 같은 시안이 있으면 덮어쓴다. .env나 환경 변수의 FIGMA_TOKEN을 쓴다.`,
      inputSchema: z.object({ url: figmaUrl }),
    },
    async ({ url }) => {
      const token = await readToken();
      if (!token) throw new Error(NO_TOKEN);
      return text(await pull(url, token, DIR));
    },
  );

  server.registerTool(
    'design_script',
    {
      title: '시안을 읽을 코드 받기',
      description:
        '피그마 MCP의 use_figma로 실행할 코드를 돌려준다. 시안을 읽기만 하고 고치지 않는다. ' +
        '피그마 토큰 없이 시안을 저장할 때 save_design보다 먼저 쓴다.',
      inputSchema: z.object({ url: figmaUrl }),
      annotations: { readOnlyHint: true },
    },
    async ({ url }) => {
      const { fileKey, nodeId } = parseFigmaUrl(url);
      return text(`1. 피그마 MCP의 use_figma에 fileKey ${fileKey}와 맨 아래 코드를 고치지 말고 넣어 실행한다.
2. 피그마 MCP의 download_assets에 fileKey ${fileKey}, nodeId ${nodeId}, defaultFormat png, defaultScale 1을 넣어 export 주소를 받는다.
3. save_design을 부른다. use_figma의 결과가 파일로 저장됐으면 그 경로를 file에, 아니면 결과 전체를 그대로 design에 넣는다. export 주소는 image_url에 넣는다.

${readScript(nodeId)}`);
    },
  );

  server.registerTool(
    'save_design',
    {
      title: '읽은 시안 저장하기',
      description: `design_script의 코드를 실행한 결과를 ${DIR} 폴더에 저장하고 파일 경로를 돌려준다. 같은 시안이 있으면 덮어쓴다.`,
      inputSchema: z.object({
        url: figmaUrl,
        file: z.string().optional().describe('use_figma의 결과가 저장된 파일의 경로'),
        design: z.string().optional().describe('use_figma의 결과 전체. 파일로 저장되지 않았을 때만 넣는다'),
        image_url: z.url().optional().describe('download_assets가 준 export 주소. 아이콘이나 이미지가 있는 시안에 필요하다'),
      }),
    },
    async ({ url, file, design, image_url }) => {
      const output = file ? await readFile(file, 'utf8') : design;
      if (!output) throw new Error('file이나 design 중 하나를 넣으세요');
      return text(await saveDesign(url, output, image_url, DIR));
    },
  );

  server.registerTool(
    'spec',
    {
      title: '시안 수치 읽기',
      description: '저장된 피그마 시안의 크기, 간격, 글자, 색과 레이어 ID를 마크다운으로 돌려준다. 화면을 만들거나 요소를 연결하기 전에 쓴다.',
      inputSchema: z.object({ snapshot: snapshotInput }),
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
      inputSchema: checkInput,
      annotations: { readOnlyHint: true },
    },
    async (input) => text(JSON.stringify(summarize(await checkFiles(input)), null, 2)),
  );
  return server;
}

function summarize(result: CheckResult) {
  const { counts, layers, unmapped } = result;
  const list = (wanted: Status) =>
    layers.flatMap(({ id, name, findings }) =>
      findings.filter(({ status }) => status === wanted).map(({ path, reason }) => ({ layer: `${name} (${id})`, path, reason })),
    );
  return {
    status: verdictOf(result),
    counts,
    fixes: listFixes(result),
    unchecked: list('unchecked'),
    notes: list('note'),
    unmapped: unmapped.map(({ id, name }) => `${name} (${id})`),
  };
}

function text(value: string) {
  return { content: [{ type: 'text' as const, text: value }] };
}
